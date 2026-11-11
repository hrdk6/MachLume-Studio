//! Running work on the NPU, and finding out what can. Detection (hardware/npu.rs, npu_linux.rs), live
//! counters (telemetry/dxcore.rs, linux_npu.rs) and execution are kept apart: a runtime is "ready"
//! only when it opened the NPU, and a workload counts as having run on the NPU only when OpenVINO
//! names the NPU as its execution device and the NPU's own counters recorded engine time while it ran
//! (on Windows for this process; on Linux, where the kernel does not split it by process, in total).
//!
//! The runtimes: DirectML (through Direct3D 12, any vendor whose driver supports it; Windows only),
//! Intel's Level Zero NPU driver, and OpenVINO, which runs the benchmark. AMD's (VitisAI) and
//! Qualcomm's (QNN) NPU runtimes are named, not driven.

pub mod ir;

#[cfg(windows)]
pub mod d3d12;
#[cfg(any(windows, target_os = "linux"))]
pub mod level_zero;
#[cfg(any(windows, target_os = "linux"))]
pub mod openvino;

use crate::bench::Stat;
use crate::hardware::HardwareInfo;
use crate::hardware::npu::NpuInfo;
use serde::{Deserialize, Serialize};
#[cfg(any(windows, target_os = "linux"))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(windows, target_os = "linux"))]
use std::time::Instant;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Fact {
    pub label: String,
    pub value: String,
}

#[cfg(any(windows, target_os = "linux"))]
fn fact(label: &str, value: impl Into<String>) -> Fact {
    Fact { label: label.into(), value: value.into() }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCheck {
    pub id: String,
    pub label: String,
    /// "ready", "unavailable", "not-installed" or "not-supported" (exists, but not for this NPU).
    pub status: String,
    pub detail: String,
    pub facts: Vec<Fact>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NpuRuntimes {
    pub name: String,
    pub luid: Option<String>,
    pub checks: Vec<RuntimeCheck>,
    /// What OpenVINO's NPU plugin reports, when OpenVINO is installed.
    pub openvino: Option<OpenVinoNpu>,
    pub took_ms: f64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct OpenVinoNpu {
    pub version: String,
    pub dir: String,
    pub device_name: String,
    pub architecture: String,
    /// The plugin's theoretical peak per precision (GOPS), computed by OpenVINO from the NPU's
    /// clock and size: a vendor figure, not a measurement.
    pub gops: Vec<(String, f64)>,
    pub driver_version: String,
    pub luid: Option<String>,
    pub memory_bytes: Option<u64>,
}

/// The NPU a request is about: the one with this LUID, or the first NPU.
pub fn pick<'a>(hw: &'a HardwareInfo, luid: Option<&str>) -> Option<&'a NpuInfo> {
    let npus = hw.npus.iter().filter(|n| n.kind == "npu");
    match luid {
        Some(l) => hw.npus.iter().find(|n| n.luid.as_deref() == Some(l)),
        None => npus.clone().find(|n| n.luid.is_some()).or_else(|| npus.clone().next()),
    }
}

type Job = Box<dyn FnOnce() + Send>;

/// Runs `f` on the one thread that does all NPU runtime work, and waits for it. OpenVINO's NPU
/// plugin keeps per-thread state: on the development PC, reading a device property on one thread
/// and compiling on another after the first had ended crashed the process (an access violation
/// inside OpenVINO). A single thread that lives as long as the app rules that out.
pub fn on_npu_thread<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    static JOBS: std::sync::OnceLock<std::sync::Mutex<std::sync::mpsc::Sender<Job>>> = std::sync::OnceLock::new();
    let jobs = JOBS.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("machlume-npu".into())
            .spawn(move || {
                for job in rx {
                    job();
                }
            })
            .expect("NPU thread");
        std::sync::Mutex::new(tx)
    });
    let (tx, rx) = std::sync::mpsc::channel();
    // A panic in the job is caught there, so the thread survives it, and re-raised here.
    let job: Job = Box::new(move || {
        let _ = tx.send(std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)));
    });
    jobs.lock().unwrap().send(job).expect("the NPU thread is running");
    match rx.recv().expect("the NPU job finished") {
        Ok(v) => v,
        Err(p) => std::panic::resume_unwind(p),
    }
}

#[cfg(any(windows, target_os = "linux"))]
static OPENVINO: std::sync::OnceLock<openvino::OpenVino> = std::sync::OnceLock::new();

#[cfg(windows)]
const OPENVINO_HINT: &str = "Install it (for example `pip install openvino`) to run work on the NPU. MachLume Studio looks in the package folders of the Pythons and conda environments in your user folder or under Program Files, and in INTEL_OPENVINO_DIR. For a virtual environment elsewhere, set MACHLUME_OPENVINO to its `Lib\\site-packages\\openvino\\libs` folder and restart the app.";

#[cfg(target_os = "linux")]
const OPENVINO_HINT: &str = "Install it to run work on the NPU: `pip install openvino` in your user's Python or a virtual environment, or Intel's archive under /opt/intel. MachLume Studio looks in your user's Python, virtual environments, conda, pyenv, Poetry and pipx folders, the system's Python packages, /opt/intel/openvino* and INTEL_OPENVINO_DIR. For a virtual environment elsewhere, set MACHLUME_OPENVINO to its `lib/python3.X/site-packages/openvino/libs` folder and restart the app. The NPU also needs Intel's user-space NPU driver (github.com/intel/linux-npu-driver) and access to /dev/accel/accel0.";

/// Why a folder OpenVINO was found in is left alone, in words.
#[cfg(windows)]
fn skipped_reason(_dir: &std::path::Path) -> String {
    "other accounts on this PC can usually write to that folder, so a library placed there could run in your account".into()
}

#[cfg(target_os = "linux")]
fn skipped_reason(dir: &std::path::Path) -> String {
    let why = openvino::untrusted_reason(dir).unwrap_or_else(|| "another account could change it".into());
    format!("{why}, so a library placed there could run in your account")
}

/// The installed OpenVINO, loaded once per run of the app. A failed search is not kept, so
/// "Check again" finds an OpenVINO installed after the app started.
#[cfg(any(windows, target_os = "linux"))]
pub fn openvino() -> Result<&'static openvino::OpenVino, String> {
    if let Some(ov) = OPENVINO.get() {
        return Ok(ov);
    }
    let found = openvino::candidates();
    let mut why = Vec::new();
    for d in &found.dirs {
        match openvino::OpenVino::load(d) {
            Ok(ov) => return Ok(OPENVINO.get_or_init(|| ov)),
            Err(e) => why.push(format!("{e}.")),
        }
    }
    for d in &found.skipped {
        why.push(format!("OpenVINO in {} was not loaded: {}. To use it anyway, set MACHLUME_OPENVINO to that folder and restart MachLume Studio.", d.display(), skipped_reason(d)));
    }
    if why.is_empty() {
        why.push("OpenVINO is not installed.".into());
    }
    if found.skipped.is_empty() {
        why.push(OPENVINO_HINT.into());
    }
    Err(why.join(" "))
}

/// Everything that can (or cannot) run work on the NPU, tested now, on the NPU thread.
#[cfg(any(windows, target_os = "linux"))]
pub fn runtimes(hw: &HardwareInfo, luid: Option<&str>) -> NpuRuntimes {
    let (hw, luid) = (hw.clone(), luid.map(str::to_string));
    on_npu_thread(move || runtimes_here(&hw, luid.as_deref()))
}

#[cfg(any(windows, target_os = "linux"))]
fn runtimes_here(hw: &HardwareInfo, luid: Option<&str>) -> NpuRuntimes {
    let t0 = Instant::now();
    let Some(n) = pick(hw, luid) else {
        return NpuRuntimes { took_ms: 0.0, ..Default::default() };
    };
    let mut out = NpuRuntimes { name: n.name.clone(), luid: n.luid.clone(), ..Default::default() };
    // DirectML, through Direct3D 12: Windows only.
    #[cfg(windows)]
    out.checks.push(match &n.luid {
        Some(l) => match d3d12::check(l, n.driver.key.as_deref()) {
            Ok(level) => RuntimeCheck {
                id: "directml".into(),
                label: "DirectML (Direct3D 12)".into(),
                status: "ready".into(),
                detail: format!("Direct3D 12 can open the NPU at feature level {level}, which DirectML and Windows ML's DirectML provider need. MachLume Studio does not run DirectML work itself."),
                facts: vec![fact("Feature level", level)],
            },
            Err(why) => RuntimeCheck { id: "directml".into(), label: "DirectML (Direct3D 12)".into(), status: "unavailable".into(), detail: why, facts: vec![] },
        },
        None => RuntimeCheck { id: "directml".into(), label: "DirectML (Direct3D 12)".into(), status: "unavailable".into(), detail: "DXCore does not list this NPU, so Direct3D 12 cannot reach it.".into(), facts: vec![] },
    });
    if n.vendor == "Intel" {
        out.checks.push(match level_zero::npus() {
            Ok(list) => match list.iter().find(|z| z.luid.is_some() && z.luid == n.luid).or_else(|| list.iter().find(|z| z.device_id == n.device_id)) {
                Some(z) => {
                    let mut facts = vec![fact("API", &z.api_version), fact("Driver build", z.driver_version.to_string())];
                    if let Some(c) = z.clock_mhz {
                        facts.push(fact("Clock", format!("{c:.0} MHz, as the driver reports it")));
                    }
                    if z.slices > 0 {
                        facts.push(fact("Compute slices", z.slices.to_string()));
                    }
                    facts.push(fact("Largest allocation", format!("{:.1} GB", z.max_alloc_bytes as f64 / 1e9)));
                    RuntimeCheck {
                        id: "level-zero".into(),
                        label: "Intel Level Zero NPU driver".into(),
                        status: "ready".into(),
                        detail: "Intel's NPU driver answers through Level Zero, the interface OpenVINO and Windows ML's OpenVINO execution provider use.".into(),
                        facts,
                    }
                }
                None => RuntimeCheck { id: "level-zero".into(), label: "Intel Level Zero NPU driver".into(), status: "unavailable".into(), detail: "Level Zero is installed but lists no NPU matching this one.".into(), facts: vec![] },
            },
            Err(e) => RuntimeCheck { id: "level-zero".into(), label: "Intel Level Zero NPU driver".into(), status: "not-installed".into(), detail: e, facts: vec![] },
        });
        out.checks.push(match openvino() {
            Ok(ov) => openvino_check(ov, n, &mut out.openvino),
            Err(e) => RuntimeCheck {
                id: "openvino".into(),
                label: "OpenVINO".into(),
                status: "not-installed".into(),
                detail: e,
                facts: vec![],
            },
        });
    } else {
        let (label, detail) = match n.vendor.as_str() {
            "AMD" if cfg!(target_os = "linux") => ("AMD Ryzen AI Software", "AMD's NPUs run models through Ryzen AI Software (with the amdxdna driver and XRT) on Linux too. MachLume Studio does not drive it yet, so it cannot run work on this NPU."),
            "AMD" => ("AMD Ryzen AI Software", "AMD's NPUs run models through Ryzen AI Software (ONNX Runtime with the VitisAI execution provider). MachLume Studio does not drive it yet, so it cannot run work on this NPU."),
            "Qualcomm" => ("Qualcomm AI Engine Direct", "Qualcomm's Hexagon NPU runs models through Qualcomm AI Engine Direct (ONNX Runtime's QNN execution provider). MachLume Studio does not drive it yet, so it cannot run work on this NPU."),
            _ => ("Vendor runtime", "MachLume Studio knows no runtime for this vendor's NPU."),
        };
        out.checks.push(RuntimeCheck { id: "vendor".into(), label: label.into(), status: "not-supported".into(), detail: detail.into(), facts: vec![] });
    }
    out.took_ms = t0.elapsed().as_secs_f64() * 1e3;
    out
}

#[cfg(any(windows, target_os = "linux"))]
fn openvino_check(ov: &openvino::OpenVino, n: &NpuInfo, info: &mut Option<OpenVinoNpu>) -> RuntimeCheck {
    let base = |status: &str, detail: String, facts: Vec<Fact>| RuntimeCheck { id: "openvino".into(), label: "OpenVINO".into(), status: status.into(), detail, facts };
    let core = match ov.core() {
        Ok(c) => c,
        Err(e) => return base("unavailable", e, vec![]),
    };
    let devices = core.devices().unwrap_or_default();
    // "2026.4.1-22982-e213a147257-releases/2026/4" -> "2026.4.1".
    let version = ov.version.split('-').next().unwrap_or(&ov.version).to_string();
    let mut facts = vec![fact("Version", &version), fact("Devices", devices.join(", ")), fact("Folder", ov.dir.display().to_string())];
    if !devices.iter().any(|d| d == "NPU") {
        let more = if cfg!(target_os = "linux") { " Its NPU plugin needs Intel's user-space NPU driver (github.com/intel/linux-npu-driver) and access to /dev/accel/accel0." } else { "" };
        return base("unavailable", format!("OpenVINO {version} is installed but lists no NPU device.{more}"), facts);
    }
    let p = |k: &str| core.property("NPU", k).ok();
    let v = OpenVinoNpu {
        version: ov.version.clone(),
        dir: ov.dir.display().to_string(),
        device_name: p("FULL_DEVICE_NAME").unwrap_or_default(),
        architecture: p("DEVICE_ARCHITECTURE").unwrap_or_default(),
        gops: p("DEVICE_GOPS").map(|g| openvino::parse_gops(&g)).unwrap_or_default(),
        driver_version: p("NPU_DRIVER_VERSION").unwrap_or_default(),
        luid: p("DEVICE_LUID").and_then(|h| openvino::luid_key_from_hex(&h)),
        memory_bytes: p("NPU_DEVICE_TOTAL_MEM_SIZE").and_then(|s| s.parse().ok()),
    };
    // LUIDs identify adapters on Windows only; on Linux the NPU's key is its PCI address.
    let windows_luid = n.luid.as_deref().is_some_and(|l| l.starts_with("luid_"));
    if windows_luid && v.luid.is_some() && v.luid != n.luid {
        return base("unavailable", format!("OpenVINO's NPU ({}) is a different device from this one.", v.device_name), facts);
    }
    facts.insert(1, fact("NPU architecture", &v.architecture));
    if windows_luid && v.luid.is_some() {
        facts.insert(2, fact("Same device as Windows lists", "yes, by LUID"));
    }
    *info = Some(v);
    base("ready", format!("OpenVINO {version} sees this NPU through its NPU plugin, and can run the NPU benchmark."), facts)
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NpuBenchRequest {
    /// Workload ids to run; all of them when absent.
    pub only: Option<Vec<String>>,
    /// Time spent timing each workload, after its warm-up (default 1.5 s).
    pub seconds: Option<f64>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NpuResult {
    pub id: String,
    pub label: String,
    pub kind: String,
    /// "ok" or "failed".
    pub status: String,
    pub error: Option<String>,
    /// OpenVINO's EXECUTION_DEVICES for the compiled model.
    pub executed_on: Option<String>,
    /// "driver" (the NPU driver's compiler) or "plugin" (OpenVINO's own NPU compiler).
    pub compiler: Option<String>,
    pub compile_ms: Option<f64>,
    pub first_ms: Option<f64>,
    /// Wall time per inference, ms.
    pub latency: Option<Stat>,
    pub inferences: usize,
    pub ops: f64,
    pub weight_bytes: f64,
    /// Operations per second at the median latency (GOPS).
    pub gops: Option<f64>,
    /// Weight bytes read per second at the median latency (GB/s).
    pub weight_gbs: Option<f64>,
    /// NPU engine time per inference, all processes (ms).
    pub npu_busy_ms: Option<f64>,
    /// NPU engine time per inference that the OS attributes to this app (ms). Windows only: Linux
    /// does not split NPU time by process.
    pub own_busy_ms: Option<f64>,
    /// Share of the timed wall time the NPU's engine was busy.
    pub busy_share: Option<f64>,
    /// Operations per second of NPU engine time (GOPS): the device's rate without host overhead.
    pub device_gops: Option<f64>,
    pub max_rel_err: Option<f64>,
    pub check_ok: bool,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NpuBenchOutput {
    pub results: Vec<NpuResult>,
    pub npu: NpuRuntimes,
    pub compiler_note: Option<String>,
    /// Every workload that finished ran on the NPU, confirmed by OpenVINO and by the NPU's own counters.
    pub verified: bool,
    pub started_wall_ms: f64,
    pub total_ms: f64,
    pub cancelled: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum NpuBenchEvent {
    Progress { fraction: f64, label: String },
    Result { result: Box<NpuResult> },
}

/// The driver compiler's own words from an OpenVINO compile error: the first "[NPU_VCL]" message
/// ("The API version found in the serialized model is not supported. Found: 8.4. Expected: 8.1"),
/// or the error's last line.
pub fn compiler_reason(e: &str) -> String {
    let reason = match e.split_once("[NPU_VCL]") {
        Some((_, rest)) => rest.split("[NPU_VCL]").next().unwrap_or(rest),
        None => e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or(e),
    };
    reason.trim().trim_end_matches('.').to_string()
}

/// Rows of the output to check against the CPU reference.
#[cfg(any(test, all(any(windows, target_os = "linux"), target_arch = "x86_64")))]
fn check_rows(m: usize) -> Vec<usize> {
    let mut r = vec![0, m / 3, (2 * m) / 3, m - 1];
    r.dedup();
    r
}

/// The NPU's cumulative engine time in µs, for every process.
#[cfg(windows)]
fn npu_busy_us(key: &str) -> Option<u64> {
    crate::telemetry::dxcore::busy_us(key)
}

#[cfg(target_os = "linux")]
fn npu_busy_us(key: &str) -> Option<u64> {
    crate::telemetry::linux_npu::busy_us(key)
}

/// The NPU's cumulative engine time in µs for one process. Linux does not split it by process.
#[cfg(windows)]
fn npu_own_busy_us(key: &str, pid: u32) -> Option<u64> {
    crate::telemetry::dxcore::busy_us_for_process(key, pid)
}

#[cfg(target_os = "linux")]
fn npu_own_busy_us(_key: &str, _pid: u32) -> Option<u64> {
    None
}

/// Runs the workloads on the NPU through OpenVINO, timing each and checking its output.
#[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
pub fn bench(hw: &HardwareInfo, req: &NpuBenchRequest, cancel: std::sync::Arc<AtomicBool>, emit: impl Fn(NpuBenchEvent) + Send + 'static) -> Result<NpuBenchOutput, String> {
    let (hw, req) = (hw.clone(), req.clone());
    on_npu_thread(move || bench_here(&hw, &req, &cancel, emit))
}

#[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
fn bench_here(hw: &HardwareInfo, req: &NpuBenchRequest, cancel: &AtomicBool, emit: impl Fn(NpuBenchEvent)) -> Result<NpuBenchOutput, String> {
    use crate::bench::kernels::{f16_to_f32, f32_to_f16};
    let t0 = Instant::now();
    let started_wall_ms = crate::telemetry::wall_ms();
    let npu = runtimes_here(hw, None);
    let luid = npu.luid.clone();
    let ov = openvino()?;
    if npu.openvino.is_none() {
        let why = npu.checks.iter().find(|c| c.id == "openvino").map(|c| c.detail.clone()).unwrap_or_else(|| "OpenVINO cannot run work on this NPU.".into());
        return Err(why);
    }
    let core = ov.core()?;
    let workloads: Vec<ir::Workload> = ir::standard().into_iter().filter(|w| req.only.as_ref().is_none_or(|o| o.iter().any(|x| x == w.id))).collect();
    let seconds = req.seconds.unwrap_or(1.5).clamp(0.2, 30.0);
    let pid = std::process::id();
    let mut out = NpuBenchOutput { npu, started_wall_ms, ..Default::default() };
    // The driver's compiler first; OpenVINO's own NPU compiler if the driver rejects the model.
    let mut use_plugin = false;
    for (i, w) in workloads.iter().enumerate() {
        if cancel.load(Ordering::SeqCst) {
            out.cancelled = true;
            break;
        }
        emit(NpuBenchEvent::Progress { fraction: i as f64 / workloads.len() as f64, label: format!("Compiling: {}", w.label) });
        let mut r = NpuResult { id: w.id.into(), label: w.label.clone(), kind: w.kind.into(), ops: w.ops, weight_bytes: w.weight_bytes, status: "failed".into(), ..Default::default() };
        // Weights: f16 values from a fixed seed, one matrix after another.
        let mut blob: Vec<u8> = Vec::with_capacity(w.weight_bytes as usize);
        let mut weights16: Vec<Vec<u16>> = Vec::new();
        for (k, (rows, cols)) in w.weights.iter().enumerate() {
            let vals: Vec<u16> = ir::fill(rows * cols, 11 + k as u32, 2.0 / (*rows as f32).sqrt()).into_iter().map(f32_to_f16).collect();
            blob.extend(vals.iter().flat_map(|v| v.to_le_bytes()));
            weights16.push(vals);
        }
        let result = (|| -> Result<(), String> {
            let model = core.read_model(&w.xml, &mut blob)?;
            let tc = Instant::now();
            let compiled = if use_plugin {
                core.compile(&model, "NPU", &[("NPU_COMPILER_TYPE", "PLUGIN")])?
            } else {
                match core.compile(&model, "NPU", &[]) {
                    Ok(c) => c,
                    Err(e) => {
                        let c = core.compile(&model, "NPU", &[("NPU_COMPILER_TYPE", "PLUGIN")]).map_err(|e2| format!("{e}\nWith OpenVINO's own compiler: {e2}"))?;
                        use_plugin = true;
                        out.compiler_note = Some(format!("The NPU driver's compiler rejected the model: {}. OpenVINO's own NPU compiler was used instead.", compiler_reason(&e)));
                        c
                    }
                }
            };
            r.compile_ms = Some(tc.elapsed().as_secs_f64() * 1e3);
            r.compiler = Some(if use_plugin { "plugin" } else { "driver" }.into());
            let exec = compiled.property("EXECUTION_DEVICES").unwrap_or_default();
            r.executed_on = Some(exec.clone());
            let req = compiled.request()?;
            let x32 = ir::fill(w.input_len(), 3, 1.0);
            let x16: Vec<u16> = x32.iter().map(|v| f32_to_f16(*v)).collect();
            {
                let mut input = req.input(0)?;
                input.f16_mut(w.input_len())?.copy_from_slice(&x16);
            }
            emit(NpuBenchEvent::Progress { fraction: (i as f64 + 0.3) / workloads.len() as f64, label: format!("Running: {}", w.label) });
            let tf = Instant::now();
            req.infer()?;
            r.first_ms = Some(tf.elapsed().as_secs_f64() * 1e3);
            req.infer()?;
            // Timed loop, with the NPU's own counters read around it.
            let busy0 = luid.as_deref().and_then(npu_busy_us);
            let own0 = luid.as_deref().and_then(|l| npu_own_busy_us(l, pid));
            let tl = Instant::now();
            let mut lat = Vec::new();
            while (tl.elapsed().as_secs_f64() < seconds || lat.len() < 5) && lat.len() < 2000 && !cancel.load(Ordering::SeqCst) {
                let t = Instant::now();
                req.infer()?;
                lat.push(t.elapsed().as_secs_f64() * 1e3);
            }
            let wall_ms = tl.elapsed().as_secs_f64() * 1e3;
            let busy1 = luid.as_deref().and_then(npu_busy_us);
            let own1 = luid.as_deref().and_then(|l| npu_own_busy_us(l, pid));
            let n = lat.len().max(1) as f64;
            if lat.is_empty() {
                return Err("Stopped before it was timed.".into());
            }
            let stat = crate::bench::summarize(&lat);
            r.inferences = lat.len();
            r.gops = Some(w.ops / (stat.median / 1e3) / 1e9);
            r.weight_gbs = Some(w.weight_bytes / (stat.median / 1e3) / 1e9);
            r.latency = Some(stat);
            if let (Some(a), Some(b)) = (busy0, busy1) {
                let busy = b.saturating_sub(a) as f64 / 1e3;
                r.npu_busy_ms = Some(busy / n);
                r.busy_share = Some((busy / wall_ms).min(1.0));
                // Without a per-process counter (Linux), the device's rate comes from all of its
                // engine time, which this benchmark dominates while it runs.
                if cfg!(target_os = "linux") && busy > 0.0 {
                    r.device_gops = Some(w.ops / (busy / n / 1e3) / 1e9);
                }
            }
            if let (Some(a), Some(b)) = (own0, own1) {
                let own = b.saturating_sub(a) as f64 / 1e3 / n;
                r.own_busy_ms = Some(own);
                if own > 0.0 {
                    r.device_gops = Some(w.ops / (own / 1e3) / 1e9);
                }
            }
            // Output against the CPU, from the same f16 values.
            let mut output = req.output(0)?;
            let got16 = output.f16_mut(w.output_len())?;
            let rows = check_rows(w.m);
            let cols = w.output_len() / w.m;
            let got: Vec<Vec<f32>> = rows.iter().map(|&row| got16[row * cols..(row + 1) * cols].iter().map(|v| f16_to_f32(*v)).collect()).collect();
            let xr: Vec<f32> = x16.iter().map(|v| f16_to_f32(*v)).collect();
            let want = ir::reference(w, &xr, &weights16, &rows, f16_to_f32);
            let err = ir::max_rel_err(&got, &want);
            r.max_rel_err = Some(err);
            // f16 accumulation over K terms: a relative error of a few 1e-3 is the expected rounding.
            r.check_ok = err < 2e-2;
            r.status = if exec.split(',').any(|d| d.trim() == "NPU") { "ok" } else { "failed" }.into();
            if r.status != "ok" {
                r.error = Some(format!("OpenVINO ran the model on {exec}, not on the NPU."));
            } else if !r.check_ok {
                r.status = "failed".into();
                r.error = Some(format!("The NPU's output differs from the CPU reference by {:.1}% of its range.", err * 100.0));
            }
            drop(req);
            drop(compiled);
            drop(model);
            Ok(())
        })();
        if let Err(e) = result {
            r.status = "failed".into();
            r.error = Some(e);
        }
        emit(NpuBenchEvent::Result { result: Box::new(r.clone()) });
        out.results.push(r);
    }
    let done: Vec<&NpuResult> = out.results.iter().filter(|r| r.status == "ok").collect();
    out.verified = !done.is_empty() && done.iter().all(|r| r.own_busy_ms.is_some_and(|b| b > 0.0) || r.npu_busy_ms.is_some_and(|b| b > 0.0));
    out.total_ms = t0.elapsed().as_secs_f64() * 1e3;
    emit(NpuBenchEvent::Progress { fraction: 1.0, label: "Done".into() });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiler_reason_quotes_the_driver() {
        // The error OpenVINO 2026.4 gave with NPU driver 32.0.100.4778.
        let e = "Exception from src\\inference\\src\\cpp\\core.cpp:120:\nException from src\\plugins\\intel_npu\\src\\compiler_adapter\\src\\ze_graph_ext_wrappers.cpp:433:\nCompilation failed. Level0 pfnCreate2 result: ZE_RESULT_ERROR_INVALID_NULL_POINTER, code 0x78000007 - pointer argument may not be nullptr . [NPU_VCL] The API version found in the serialized model is not supported. Found: 8.4. Expected: 8.1\n[NPU_VCL] Failed to parse model info! Incorrect format!\n";
        assert_eq!(compiler_reason(e), "The API version found in the serialized model is not supported. Found: 8.4. Expected: 8.1");
        assert_eq!(compiler_reason("first\nsomething else went wrong.\n"), "something else went wrong");
    }

    #[test]
    fn checked_rows_cover_the_output() {
        assert_eq!(check_rows(1), vec![0]);
        assert_eq!(check_rows(128), vec![0, 42, 85, 127]);
    }

    /// The NPU benchmark on this PC; needs an NPU and OpenVINO, so it is opt-in:
    /// `cargo test --lib npu_bench_on_this_machine -- --ignored --nocapture`.
    #[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
    #[test]
    #[ignore]
    fn npu_bench_on_this_machine() {
        let hw = crate::hardware::discover();
        let out = bench(&hw, &NpuBenchRequest::default(), Default::default(), |_| {}).expect("NPU benchmark");
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        assert!(out.verified, "every workload ran on the NPU");
        assert!(out.results.iter().all(|r| r.status == "ok"), "{:?}", out.results.iter().map(|r| &r.error).collect::<Vec<_>>());
    }

    /// As the app does it: the runtime check from one worker thread, which then ends, and the
    /// benchmark from another. Before the NPU thread this crashed the process.
    #[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
    #[test]
    #[ignore]
    fn npu_bench_after_check_on_another_thread() {
        let hw = std::sync::Arc::new(crate::hardware::discover());
        let h = hw.clone();
        std::thread::spawn(move || runtimes(&h, None)).join().unwrap();
        let out = std::thread::spawn(move || bench(&hw, &NpuBenchRequest { only: Some(vec!["npu-gemm-2048".into()]), seconds: Some(0.3) }, Default::default(), |_| {}))
            .join()
            .unwrap()
            .expect("NPU benchmark");
        assert!(out.verified);
    }

    #[test]
    fn npu_thread_returns_values_and_survives_a_panic() {
        assert_eq!(on_npu_thread(|| 6 * 7), 42);
        let a = on_npu_thread(|| std::thread::current().id());
        assert!(std::panic::catch_unwind(|| on_npu_thread(|| panic!("job failed"))).is_err());
        // The same thread, still running.
        assert_eq!(on_npu_thread(|| std::thread::current().id()), a);
    }

    #[cfg(all(any(windows, target_os = "linux"), target_arch = "x86_64"))]
    #[test]
    fn runtimes_describe_this_machine() {
        let hw = crate::hardware::discover();
        let t = std::time::Instant::now();
        let r = runtimes(&hw, None);
        if pick(&hw, None).is_none() {
            assert!(r.checks.is_empty());
            assert!(t.elapsed().as_secs_f64() < 5.0, "with no NPU there is nothing to load");
            return;
        }
        assert_eq!(r.checks.iter().any(|c| c.id == "directml"), cfg!(windows), "DirectML is Windows only");
        for c in &r.checks {
            assert!(["ready", "unavailable", "not-installed", "not-supported"].contains(&c.status.as_str()), "{c:?}");
            assert!(!c.detail.is_empty());
        }
    }
}
