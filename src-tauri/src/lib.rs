//! MachLume Studio Desktop: the native side. The UI (the same TypeScript app as the website) calls these
//! commands; every command is listed in capabilities/default.json, and nothing else is reachable.

pub mod bench;
pub mod hardware;
pub mod npu;
pub mod session;
pub mod telemetry;
pub mod workload;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{Manager, State};

pub struct AppState {
    pub hardware: hardware::HardwareInfo,
    pub telemetry: telemetry::Shared,
    pub sessions_dir: std::path::PathBuf,
    /// Set to stop a running benchmark; cleared when the next one starts.
    pub bench_cancel: Arc<AtomicBool>,
    pub bench_busy: AtomicBool,
}

#[tauri::command]
fn hardware_info(state: State<'_, Arc<AppState>>) -> hardware::HardwareInfo {
    state.hardware.clone()
}

#[tauri::command]
fn telemetry_catalog(state: State<'_, Arc<AppState>>) -> telemetry::Catalog {
    let c = state.telemetry.lock().unwrap();
    let mut cat = c.catalog.clone();
    cat.interval_ms = c.interval.as_millis() as u64;
    cat
}

/// Streams every new sample to the window until the channel closes.
#[tauri::command]
fn telemetry_subscribe(state: State<'_, Arc<AppState>>, on_sample: Channel<telemetry::Sample>) {
    state.telemetry.lock().unwrap().subscribers.push(Box::new(move |s: &telemetry::Sample| on_sample.send(s.clone()).is_ok()));
}

/// Samples from the last `seconds` seconds (the in-memory history covers up to an hour).
#[tauri::command]
fn telemetry_history(state: State<'_, Arc<AppState>>, seconds: f64) -> Vec<telemetry::Sample> {
    let c = state.telemetry.lock().unwrap();
    let from = c.now_ms() - seconds.max(0.0) * 1e3;
    c.history.iter().filter(|s| s.t_ms >= from).cloned().collect()
}

#[tauri::command]
fn telemetry_set_interval(state: State<'_, Arc<AppState>>, ms: u64) -> u64 {
    let ms = ms.clamp(telemetry::MIN_INTERVAL_MS, 10_000);
    state.telemetry.lock().unwrap().interval = Duration::from_millis(ms);
    ms
}

#[tauri::command]
fn telemetry_pause(state: State<'_, Arc<AppState>>, paused: bool) {
    state.telemetry.lock().unwrap().paused = paused;
}

#[tauri::command]
fn ollama_status() -> workload::OllamaStatus {
    workload::status()
}

#[tauri::command]
fn ollama_model(name: String) -> Result<workload::ModelFacts, String> {
    workload::model_facts(&name)
}

/// Runs one generation on Ollama while the collector records, and returns the workload with its
/// phases on the collector's clock plus every sample taken during it. Progress goes to `on_event`.
#[tauri::command]
async fn profile_ollama(
    state: State<'_, Arc<AppState>>,
    request: workload::ProfileRequest,
    on_event: Channel<workload::ProfileEvent>,
) -> Result<workload::ProfileResult, String> {
    let shared = state.telemetry.clone();
    let npus: Vec<(String, String)> = state.hardware.npus.iter().filter(|n| n.kind == "npu").filter_map(|n| Some((n.name.clone(), n.luid.clone()?))).collect();
    tauri::async_runtime::spawn_blocking(move || workload::profile(&shared, request, &npus, |e| {
        let _ = on_event.send(e);
    }))
    .await
    .map_err(|e| e.to_string())?
}

/// Runs the native CPU benchmarks on a background thread, streaming progress and each result.
#[tauri::command]
async fn bench_cpu(state: State<'_, Arc<AppState>>, request: bench::BenchRequest, on_event: Channel<bench::BenchEvent>) -> Result<bench::BenchOutput, String> {
    if state.bench_busy.swap(true, Ordering::SeqCst) {
        return Err("A benchmark is already running.".into());
    }
    state.bench_cancel.store(false, Ordering::SeqCst);
    let cancel = state.bench_cancel.clone();
    let out = tauri::async_runtime::spawn_blocking(move || bench::run(&request, &cancel, |e| {
        let _ = on_event.send(e);
    }))
    .await
    .map_err(|e| e.to_string());
    state.bench_busy.store(false, Ordering::SeqCst);
    out?
}

#[tauri::command]
fn bench_cancel(state: State<'_, Arc<AppState>>) {
    state.bench_cancel.store(true, Ordering::SeqCst);
}

/// What can run work on the NPU (DirectML, Level Zero, OpenVINO), tested now. Loading OpenVINO
/// the first time takes a moment, so it runs off the UI thread.
#[tauri::command]
async fn npu_runtimes(state: State<'_, Arc<AppState>>, luid: Option<String>) -> Result<npu::NpuRuntimes, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(windows)]
        {
            npu::runtimes(&state.hardware, luid.as_deref())
        }
        #[cfg(not(windows))]
        {
            let _ = (state, luid);
            npu::NpuRuntimes::default()
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Runs the NPU workloads through OpenVINO, streaming progress and each result. Shares the CPU
/// benchmark's lock and stop flag, so only one benchmark runs at a time.
#[tauri::command]
async fn bench_npu(state: State<'_, Arc<AppState>>, request: npu::NpuBenchRequest, on_event: Channel<npu::NpuBenchEvent>) -> Result<npu::NpuBenchOutput, String> {
    if state.bench_busy.swap(true, Ordering::SeqCst) {
        return Err("A benchmark is already running.".into());
    }
    state.bench_cancel.store(false, Ordering::SeqCst);
    let st = state.inner().clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(all(windows, target_arch = "x86_64"))]
        {
            npu::bench(&st.hardware, &request, st.bench_cancel.clone(), move |e| {
                let _ = on_event.send(e);
            })
        }
        #[cfg(not(all(windows, target_arch = "x86_64")))]
        {
            let _ = (st, request, on_event);
            Err::<npu::NpuBenchOutput, String>("NPU benchmarks need Windows on x64.".into())
        }
    })
    .await
    .map_err(|e| e.to_string());
    state.bench_busy.store(false, Ordering::SeqCst);
    out?
}

#[tauri::command]
fn session_save(state: State<'_, Arc<AppState>>, session: serde_json::Value) -> Result<session::SessionMeta, String> {
    session::save(&state.sessions_dir, session)
}

#[tauri::command]
fn sessions_list(state: State<'_, Arc<AppState>>) -> Vec<session::SessionMeta> {
    session::list(&state.sessions_dir)
}

#[tauri::command]
fn session_load(state: State<'_, Arc<AppState>>, id: String) -> Result<serde_json::Value, String> {
    session::load(&state.sessions_dir, &id)
}

/// Saves an exported report (a self-contained HTML page made by the UI) under Downloads\MachLume Studio
/// and returns its path. Nothing else is written outside the app's own folder.
#[tauri::command]
fn report_save(app: tauri::AppHandle, name: String, html: String) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?.join("MachLume Studio");
    session::save_report(&dir, &name, &html).map(|p| p.display().to_string())
}

#[tauri::command]
fn session_delete(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    session::delete(&state.sessions_dir, &id)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hw = hardware::discover();
    let providers = telemetry::providers(&hw);
    let shared = telemetry::start(providers);
    tauri::Builder::default()
        .setup(move |app| {
            // Sessions live in the app's own data folder (%APPDATA%/app.machlumestudio.desktop/sessions on Windows).
            let data_dir = app.path().app_data_dir()?;
            let sessions_dir = data_dir.join("sessions");
            // Before 0.3.0 the app was Roofline Lab, with its own data folder: bring its runs across once.
            if let Some(parent) = data_dir.parent() {
                session::adopt(&parent.join("app.rooflinelab.desktop").join("sessions"), &sessions_dir);
            }
            app.manage(Arc::new(AppState { hardware: hw, telemetry: shared, sessions_dir, bench_cancel: Arc::new(AtomicBool::new(false)), bench_busy: AtomicBool::new(false) }));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            hardware_info,
            telemetry_catalog,
            telemetry_subscribe,
            telemetry_history,
            telemetry_set_interval,
            telemetry_pause,
            ollama_status,
            ollama_model,
            profile_ollama,
            bench_cpu,
            bench_cancel,
            npu_runtimes,
            bench_npu,
            session_save,
            sessions_list,
            session_load,
            session_delete,
            report_save,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MachLume Studio");
}
