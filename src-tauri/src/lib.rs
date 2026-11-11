//! MachLume Studio Desktop: the native side. The UI (the TypeScript app in `src/`) calls these
//! commands and two of the updater plugin's (check, download and install); every one is listed in
//! capabilities/default.json, and nothing else is reachable.
//! Commands that read or write files, or wait for Ollama, run off the window's thread, so a slow
//! disk or a stalled Ollama never freezes the window.

pub mod bench;
pub mod crash;
pub mod hardware;
#[cfg(target_os = "linux")]
pub mod linux;
pub mod npu;
pub mod session;
pub mod telemetry;
pub mod window;
pub mod workload;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{Manager, State};

pub struct AppState {
    pub hardware: hardware::HardwareInfo,
    pub telemetry: telemetry::Shared,
    pub sessions_dir: std::path::PathBuf,
    /// Set to stop the running benchmark or profiled run; cleared when the next one starts.
    pub cancel: Arc<AtomicBool>,
    /// What is running now. One benchmark or profiled run at a time: each loads the processor and
    /// would spoil the other's measurement.
    job: Mutex<Option<&'static str>>,
}

/// Locks `m` even if a thread panicked while holding it. What it guards stays usable, and one
/// failure must not turn every later command into another.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The app's one measurement slot, held until dropped (also when the work fails or panics).
struct Job(Arc<AppState>);

impl Drop for Job {
    fn drop(&mut self) {
        *lock(&self.0.job) = None;
    }
}

impl AppState {
    fn claim(self: &Arc<Self>, what: &'static str) -> Result<Job, String> {
        let mut slot = lock(&self.job);
        if let Some(running) = *slot {
            return Err(format!("{running} is already running. Wait for it to finish, or stop it, then try again."));
        }
        *slot = Some(what);
        self.cancel.store(false, Ordering::SeqCst);
        Ok(Job(self.clone()))
    }
}

/// Runs blocking work (files, HTTP to Ollama, benchmarks) on a worker thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("Internal error: {e}"))?
}

#[tauri::command]
fn hardware_info(state: State<'_, Arc<AppState>>) -> hardware::HardwareInfo {
    state.hardware.clone()
}

#[tauri::command]
fn telemetry_catalog(state: State<'_, Arc<AppState>>) -> telemetry::Catalog {
    lock(&state.telemetry).catalog_now()
}

/// Streams every new sample to the window until the channel closes. The app has one window, so a
/// new subscription (the page loaded again) replaces the previous one, whose page is gone.
#[tauri::command]
fn telemetry_subscribe(state: State<'_, Arc<AppState>>, on_sample: Channel<telemetry::Sample>) {
    let mut c = lock(&state.telemetry);
    c.subscribers.clear();
    c.subscribers.push(Box::new(move |s: &telemetry::Sample| on_sample.send(s.clone()).is_ok()));
}

/// Samples from the last `seconds` seconds (the in-memory history covers up to an hour).
#[tauri::command]
fn telemetry_history(state: State<'_, Arc<AppState>>, seconds: f64) -> Vec<telemetry::Sample> {
    let c = lock(&state.telemetry);
    let from = c.now_ms() - seconds.max(0.0) * 1e3;
    c.history.iter().filter(|s| s.t_ms >= from).cloned().collect()
}

#[tauri::command]
fn telemetry_set_interval(state: State<'_, Arc<AppState>>, ms: u64) -> u64 {
    let ms = ms.clamp(telemetry::MIN_INTERVAL_MS, 10_000);
    lock(&state.telemetry).interval = Duration::from_millis(ms);
    ms
}

#[tauri::command]
fn telemetry_pause(state: State<'_, Arc<AppState>>, paused: bool) {
    lock(&state.telemetry).paused = paused;
}

#[tauri::command]
async fn ollama_status() -> workload::OllamaStatus {
    tauri::async_runtime::spawn_blocking(workload::status)
        .await
        .unwrap_or_else(|e| workload::OllamaStatus { error: Some(format!("Checking Ollama failed: {e}")), ..Default::default() })
}

#[tauri::command]
async fn ollama_model(name: String) -> Result<workload::ModelFacts, String> {
    blocking(move || workload::model_facts(&name)).await
}

/// Runs one generation on Ollama while the collector records, and returns the workload with its
/// phases on the collector's clock plus every sample taken during it. Progress goes to `on_event`;
/// `bench_cancel` stops it.
#[tauri::command]
async fn profile_ollama(
    state: State<'_, Arc<AppState>>,
    request: workload::ProfileRequest,
    on_event: Channel<workload::ProfileEvent>,
) -> Result<workload::ProfileResult, String> {
    let st = state.inner().clone();
    let _job = st.claim("A profiled run")?;
    let npus: Vec<(String, String)> = st.hardware.npus.iter().filter(|n| n.kind == "npu").filter_map(|n| Some((n.name.clone(), n.luid.clone()?))).collect();
    let (shared, cancel) = (st.telemetry.clone(), st.cancel.clone());
    blocking(move || {
        workload::profile(&shared, request, &npus, &cancel, |e| {
            let _ = on_event.send(e);
        })
    })
    .await
}

/// Runs the native CPU benchmarks on a background thread, streaming progress and each result.
#[tauri::command]
async fn bench_cpu(state: State<'_, Arc<AppState>>, request: bench::BenchRequest, on_event: Channel<bench::BenchEvent>) -> Result<bench::BenchOutput, String> {
    let st = state.inner().clone();
    let _job = st.claim("A benchmark")?;
    let cancel = st.cancel.clone();
    blocking(move || {
        bench::run(&request, &cancel, |e| {
            let _ = on_event.send(e);
        })
    })
    .await
}

/// Stops the running benchmark or profiled run.
#[tauri::command]
fn bench_cancel(state: State<'_, Arc<AppState>>) {
    state.cancel.store(true, Ordering::SeqCst);
}

/// What can run work on the NPU (DirectML on Windows, Level Zero, OpenVINO), tested now. Loading
/// OpenVINO the first time takes a moment, so it runs off the UI thread.
#[tauri::command]
async fn npu_runtimes(state: State<'_, Arc<AppState>>, luid: Option<String>) -> Result<npu::NpuRuntimes, String> {
    let state = state.inner().clone();
    blocking(move || {
        #[cfg(any(windows, target_os = "linux"))]
        {
            Ok(npu::runtimes(&state.hardware, luid.as_deref()))
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = (state, luid);
            Ok(npu::NpuRuntimes::default())
        }
    })
    .await
}

/// Runs the NPU workloads through OpenVINO, streaming progress and each result. Shares the
/// measurement slot and the stop flag with the other benchmarks and profiled runs.
#[tauri::command]
async fn bench_npu(state: State<'_, Arc<AppState>>, request: npu::NpuBenchRequest, on_event: Channel<npu::NpuBenchEvent>) -> Result<npu::NpuBenchOutput, String> {
    let st = state.inner().clone();
    let _job = st.claim("A benchmark")?;
    let st = st.clone();
    blocking(move || {
        #[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
        {
            npu::bench(&st.hardware, &request, st.cancel.clone(), move |e| {
                let _ = on_event.send(e);
            })
        }
        #[cfg(not(all(any(windows, target_os = "linux"), target_arch = "x86_64")))]
        {
            let _ = (st, request, on_event);
            Err::<npu::NpuBenchOutput, String>("NPU benchmarks need Windows or Linux on x86-64.".into())
        }
    })
    .await
}

#[tauri::command]
async fn session_save(state: State<'_, Arc<AppState>>, session: serde_json::Value) -> Result<session::SessionMeta, String> {
    let dir = state.sessions_dir.clone();
    blocking(move || session::save(&dir, session)).await
}

#[tauri::command]
async fn sessions_list(state: State<'_, Arc<AppState>>) -> Result<Vec<session::SessionMeta>, String> {
    let dir = state.sessions_dir.clone();
    blocking(move || Ok(session::list(&dir))).await
}

#[tauri::command]
async fn session_load(state: State<'_, Arc<AppState>>, id: String) -> Result<serde_json::Value, String> {
    let dir = state.sessions_dir.clone();
    blocking(move || session::load(&dir, &id)).await
}

/// Saves an exported report (a self-contained HTML page made by the UI) under Downloads\MachLume Studio
/// and returns its path. Nothing else is written outside the app's own folders.
#[tauri::command]
async fn report_save(app: tauri::AppHandle, name: String, html: String) -> Result<String, String> {
    // On Linux, Tauri finds Downloads in the XDG user directories (~/.config/user-dirs.dirs); where
    // those are not set up it finds none, and ~/Downloads, where browsers then save, is the folder.
    let downloads = match app.path().download_dir() {
        Ok(dir) => dir,
        Err(e) if cfg!(target_os = "linux") => std::env::var_os("HOME").map(std::path::PathBuf::from).filter(|h| h.is_absolute()).map(|h| h.join("Downloads")).ok_or_else(|| e.to_string())?,
        Err(e) => return Err(e.to_string()),
    };
    let dir = downloads.join("MachLume Studio");
    blocking(move || session::save_report(&dir, &name, &html).map(|p| p.display().to_string())).await
}

#[tauri::command]
async fn session_delete(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    let dir = state.sessions_dir.clone();
    blocking(move || session::delete(&dir, &id)).await
}

/// Starts the app again. Used after an update was installed in place (the AppImage on Linux), so the
/// new version runs; on Windows the installer restarts the app itself.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    // First, so that a failure anywhere after this leaves a record (crash.rs).
    if let Some(path) = crash::log_path(&context.config().identifier) {
        crash::install(path);
    }
    let hw = hardware::discover();
    let providers = telemetry::providers(&hw);
    let shared = telemetry::start(providers);
    tauri::Builder::default()
        // Updates: reads latest.json from the endpoint in tauri.conf.json when the UI asks, and installs
        // only an installer whose signature matches the public key there (src/desktop/updates.ts).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            // Sessions live in the app's own data folder (%APPDATA%/app.machlumestudio.desktop/sessions on Windows).
            let data_dir = app.path().app_data_dir()?;
            let sessions_dir = data_dir.join("sessions");
            // Before 0.3.0 the app was Roofline Lab, with its own data folder: bring its runs across once.
            if let Some(parent) = data_dir.parent() {
                session::adopt(&parent.join("app.rooflinelab.desktop").join("sessions"), &sessions_dir);
            }
            app.manage(Arc::new(AppState { hardware: hw, telemetry: shared, sessions_dir, cancel: Arc::new(AtomicBool::new(false)), job: Mutex::new(None) }));
            // The window opens once the state its commands use is in place.
            window::open_main(app)?;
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
            restart_app,
        ])
        .run(context)
        .expect("error while running MachLume Studio");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Arc<AppState> {
        Arc::new(AppState {
            hardware: hardware::HardwareInfo::default(),
            telemetry: telemetry::start(Vec::new()),
            sessions_dir: std::env::temp_dir(),
            cancel: Arc::new(AtomicBool::new(true)),
            job: Mutex::new(None),
        })
    }

    #[test]
    fn one_measurement_at_a_time() {
        let st = state();
        let job = st.claim("A benchmark").unwrap();
        assert!(!st.cancel.load(Ordering::SeqCst), "a new job starts with the stop flag cleared");
        let refused = st.claim("A profiled run").err().unwrap();
        assert!(refused.starts_with("A benchmark is already running."), "{refused}");
        drop(job);
        assert!(st.claim("A profiled run").is_ok(), "the slot is free once the job ends");
    }

    #[test]
    fn a_job_that_panics_frees_the_slot() {
        let st = state();
        let s = st.clone();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _job = s.claim("A benchmark").unwrap();
            panic!("benchmark failed");
        }));
        assert!(r.is_err());
        assert!(st.claim("A benchmark").is_ok());
    }

    #[test]
    fn a_poisoned_lock_stays_usable() {
        let m = Arc::new(Mutex::new(1));
        let m2 = m.clone();
        let _ = std::thread::spawn(move || {
            let _g = m2.lock().unwrap();
            panic!("poison it");
        })
        .join();
        assert!(m.is_poisoned());
        *lock(&m) += 1;
        assert_eq!(*lock(&m), 2);
    }
}
