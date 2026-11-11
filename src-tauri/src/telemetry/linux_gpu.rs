//! GPU telemetry on Linux: the drivers' sysfs files (i915, xe, amdgpu), the DRM client usage that
//! every program's open GPU files report (/proc/<pid>/fdinfo), and NVML for NVIDIA's driver.
//!
//! For each GPU hardware discovery lists by PCI address, the provider offers what its driver does:
//! - gpu.<key>.util, a device-wide busy share for every program: i915's RC6 and xe's gt idle
//!   residency, amdgpu's gpu_busy_percent, NVML's utilisation; for other drivers the busiest engine of
//!   the user's programs;
//! - gpu.<key>.<engine>, per-engine utilisation of the user's programs from DRM client usage stats
//!   (kernel Documentation/gpu/drm-usage-stats.rst);
//! - memory in use: amdgpu's VRAM and GTT counters, NVML's, or the resident buffers of the user's
//!   programs on an Intel GPU;
//! - clock, temperature, power and fan from the driver's sysfs files, its hwmon folder or NVML.
//!
//! Linux shows a process's open files, and so its GPU usage, only to its owner: the client figures
//! cover the user's own programs. A GPU that is runtime-suspended (power/runtime_status) runs nothing
//! and is not read, so observing it does not wake it.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::{GpuAdapter, HardwareInfo};
use crate::linux::{self, nvml};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How often the process table is searched for open GPU files of processes that started since the
/// last search (a new Ollama runner, for example). In between only the fdinfo files already found are
/// read again, one per client.
const RESCAN: Duration = Duration::from_secs(2);

/// How often every process's open files are searched again, for a process that opened a GPU file
/// after it was first searched. Searching all of them takes tens of milliseconds on a desktop with a
/// few hundred processes, so it is kept rare; searching only new ones takes about a millisecond.
const FULL_RESCAN: Duration = Duration::from_secs(30);

const ENGINE_NOTE: &str = "Busy time of the programs MachLume Studio can see, which are the user's own; programs of other users, such as an Ollama system service running as user ollama, are invisible to it (Linux shows a process's GPU files only to its owner). Summed over programs, at most 100%.";

/// Intel's engine classes as i915's sysfs and xe name them, and the names i915's fdinfo uses, which
/// the metric ids use for both drivers. In display order.
const INTEL_ENGINES: [(&str, &str); 5] = [("rcs", "render"), ("bcs", "copy"), ("vcs", "video"), ("vecs", "video-enhance"), ("ccs", "compute")];
/// The engines amdgpu reports for most GPUs. It writes an engine into fdinfo only once a program used it.
const AMDGPU_ENGINES: [&str; 6] = ["gfx", "compute", "dma", "dec", "enc", "jpeg"];
/// Id endings the other metrics of a GPU use: an engine with one of these names gets a prefix.
const RESERVED: [&str; 6] = ["util", "mem", "clock", "temp", "power", "fan"];

pub struct GpuProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
    gpus: Vec<Gpu>,
    /// One per metric, in metric order.
    slots: Vec<Slot>,
    /// The DRM client figures, when a metric uses them.
    clients: Option<Clients>,
}

struct Gpu {
    /// The PCI address, as drm-pdev writes it.
    address: String,
    /// <device>/power/runtime_status: "suspended" while the GPU is powered down.
    runtime_status: PathBuf,
    /// The engines with a metric, in metric order.
    engines: Vec<Engine>,
}

#[derive(Debug, Clone, PartialEq)]
struct Engine {
    /// The name in fdinfo keys (drm-engine-<key>, drm-cycles-<key>).
    key: String,
    /// The name in metric ids and labels.
    name: String,
}

/// How one metric is read.
enum Slot {
    /// 100 x (1 - idle / elapsed) from idle-residency counters in ms (i915 RC6, xe gt idle), averaged
    /// over the GPU's gts; time the device spent runtime-suspended counts as idle.
    Residency { gpu: usize, files: Vec<PathBuf>, suspended_ms: PathBuf, last: Option<(Instant, u64, Option<u64>)> },
    /// A percentage the driver computes (amdgpu gpu_busy_percent).
    Percent { gpu: usize, path: PathBuf },
    /// The busiest engine in the DRM client figures.
    Busiest { gpu: usize },
    /// One engine's utilisation in the DRM client figures.
    Engine { gpu: usize, engine: usize },
    /// Resident buffers of the visible clients in device-local or in system memory, GB.
    ClientMemory { gpu: usize, local: bool },
    /// A file's number times `scale`.
    File { gpu: usize, path: PathBuf, scale: f64 },
    /// An energy counter in µJ, as power in W.
    Energy { gpu: usize, path: PathBuf, last: Option<(Instant, u64)> },
    Nvml { gpu: usize, device: nvml::Device, reading: NvmlReading },
}

impl Slot {
    fn uses_clients(&self) -> bool {
        matches!(self, Slot::Busiest { .. } | Slot::Engine { .. } | Slot::ClientMemory { .. })
    }
}

#[derive(Clone, Copy)]
enum NvmlReading {
    Busy,
    MemoryUsed,
    Clock,
    Temperature,
    Power,
}

impl NvmlReading {
    fn read(self, d: &nvml::Device) -> Result<f64, nvml::Error> {
        Ok(match self {
            NvmlReading::Busy => f64::from(d.utilization()?),
            NvmlReading::MemoryUsed => d.memory()?.1 as f64 / 1e9,
            NvmlReading::Clock => f64::from(d.graphics_clock()?),
            NvmlReading::Temperature => f64::from(d.temperature()?),
            NvmlReading::Power => f64::from(d.power_usage()?) / 1e3,
        })
    }
}

/// What the construction knows about one GPU.
struct Target<'a> {
    gpu: usize,
    key: &'a str,
    name: &'a str,
    address: &'a str,
    /// The kernel driver ("i915", "xe", "amdgpu", "nvidia", "nouveau"); empty when unknown.
    driver: String,
    integrated: bool,
    /// Runtime-suspended now: its files are not read to probe them.
    suspended: bool,
    /// /sys/bus/pci/devices/<address> (under the sysfs root), and the path to show.
    dev: PathBuf,
    dev_shown: String,
    /// Its DRM card folder and /sys/class/drm/card<N>.
    card: Option<(PathBuf, String)>,
    /// Its hwmon folder and /sys/class/hwmon/hwmon<N>.
    hwmon: Option<(PathBuf, String)>,
}

impl GpuProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        Self::with_roots(hw, Path::new("/sys"), Path::new("/proc"))
    }

    fn with_roots(hw: &HardwareInfo, sys: &Path, proc: &Path) -> Self {
        let mut p = GpuProvider { metrics: Vec::new(), unavailable: Vec::new(), gpus: Vec::new(), slots: Vec::new(), clients: None };
        let gpus: Vec<(&GpuAdapter, String)> = hw.gpus.iter().filter(|g| !g.software).filter_map(|g| Some((g, linux::pci_address_of_key(&g.luid)?))).collect();
        if gpus.is_empty() {
            return p;
        }
        // One search of the open GPU files: which engines and memory figures each GPU's clients report
        // now. It is also the clients' first reading.
        let mut clients = Clients::new(proc, gpus.iter().map(|(_, a)| a.to_ascii_lowercase()).collect());
        clients.sample(Instant::now());
        for (g, address) in &gpus {
            p.add(g, address, sys, &clients);
        }
        if p.slots.iter().any(Slot::uses_clients) {
            p.clients = Some(clients);
        }
        p
    }

    fn push(&mut self, slot: Slot, info: MetricInfo) {
        self.slots.push(slot);
        self.metrics.push(info);
    }

    fn missing(&mut self, label: String, group: &str, source: &str, reason: String) {
        self.unavailable.push(UnavailableMetric { label, group: group.into(), source: source.into(), reason });
    }

    fn add(&mut self, g: &GpuAdapter, address: &str, sys: &Path, clients: &Clients) {
        let dev = sys.join("bus/pci/devices").join(address);
        let drm = dev.join("drm");
        let card = numbered(&drm, "card").into_iter().next().map(|c| (drm.join(&c), format!("/sys/class/drm/{c}")));
        let hwmon_dir = dev.join("hwmon");
        let hwmon = numbered(&hwmon_dir, "hwmon").into_iter().next().map(|h| (hwmon_dir.join(&h), format!("/sys/class/hwmon/{h}")));
        let t = Target {
            gpu: self.gpus.len(),
            key: &g.luid,
            name: &g.name,
            address,
            driver: g.driver.clone().or_else(|| linux::link_name(dev.join("driver"))).unwrap_or_default(),
            integrated: g.integrated,
            suspended: linux::read(dev.join("power/runtime_status")).is_some_and(|s| s == "suspended"),
            dev_shown: format!("/sys/bus/pci/devices/{address}"),
            card,
            hwmon,
            dev,
        };
        let intel = matches!(t.driver.as_str(), "i915" | "xe");
        let seen = clients.engine_keys(&address.to_ascii_lowercase());
        let (engines, why_none) = if intel && seen.as_ref().is_some_and(Vec::is_empty) {
            // i915 and xe write every engine class they have into each client's fdinfo once they report any.
            (Vec::new(), format!("this kernel's {} driver reports no engine time per program (no drm-engine- or drm-cycles- keys in /proc/<pid>/fdinfo)", t.driver))
        } else {
            let why = match t.driver.as_str() {
                "nvidia" => "NVIDIA's driver reports no engine time per program to Linux (DRM client usage stats)".to_string(),
                d => format!("its driver, {}, reported no engine time in the open GPU files of your programs (DRM client usage stats) when the app started", driver_name(d)),
            };
            (engine_set(&t, seen.as_deref()), why)
        };
        self.gpus.push(Gpu { address: address.to_ascii_lowercase(), runtime_status: t.dev.join("power/runtime_status"), engines: engines.clone() });
        if t.driver == "nvidia" {
            self.nvidia(&t);
        } else {
            self.busy(&t, &engines);
        }
        self.engine_metrics(&t, &engines, why_none);
        if t.driver != "nvidia" {
            self.memory(&t, clients);
            self.sensors(&t, sys);
        }
    }

    /// gpu.<key>.util: the device-wide busy share the driver offers, or else the busiest engine.
    fn busy(&mut self, t: &Target, engines: &[Engine]) {
        let id = format!("gpu.{}.util", t.key);
        let label = format!("{} busy", t.name);
        let files = residency_files(t);
        if !files.is_empty() {
            let shown = files.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>().join(", ");
            let sleep = if t.driver == "i915" { "RC6" } else { "C6" };
            let averaged = if files.len() > 1 { format!(", averaged over its {} gts", files.len()) } else { String::new() };
            let source = format!("{shown} (ms in {sleep} sleep, from the {} driver) as 100 x (1 - sleep / elapsed){averaged}; time runtime-suspended ({}/power/runtime_suspended_time) counts as sleep", t.driver, t.dev_shown);
            let note = format!("Share of time the GPU was awake (out of its {sleep} sleep state), for every program: an upper bound on how busy its engines were.");
            let slot = Slot::Residency { gpu: t.gpu, files: files.into_iter().map(|(p, _)| p).collect(), suspended_ms: t.dev.join("power/runtime_suspended_time"), last: None };
            return self.push(slot, info(id, label, "gpu", "%", source, &note));
        }
        let percent = t.dev.join("gpu_busy_percent");
        if t.driver == "amdgpu" && percent.exists() {
            let source = format!("{}/gpu_busy_percent (amdgpu)", t.dev_shown);
            return self.push(Slot::Percent { gpu: t.gpu, path: percent }, info(id, label, "gpu", "%", source, "How busy the GPU is, as its power-management firmware (SMU) computes it from the activity of its engines, for every program."));
        }
        let driver = driver_name(&t.driver);
        if engines.is_empty() {
            let reason = format!("its driver, {driver}, offers no device-wide busy figure and reports no engine time of your programs (DRM client usage stats)");
            return self.missing(label, "gpu", "The driver's sysfs files and /proc/<pid>/fdinfo", reason);
        }
        let note = format!("The busiest engine of the programs MachLume Studio can see, which are the user's own; programs of other users are invisible to it. The {driver} driver offers no device-wide busy figure.");
        self.push(Slot::Busiest { gpu: t.gpu }, info(id, format!("{} busiest engine", t.name), "gpu", "%", "The highest engine utilisation of this GPU in DRM client usage stats (/proc/<pid>/fdinfo)".into(), &note));
    }

    /// NVIDIA's proprietary driver: utilisation, memory, clock, temperature and power from NVML.
    fn nvidia(&mut self, t: &Target) {
        let device = match nvml::device(t.address) {
            Ok(d) => d,
            Err(e) => return self.missing(format!("{} busy, memory in use, clock, temperature and power", t.name), "gpu", "NVML (libnvidia-ml.so.1)", e),
        };
        let readings = [
            (NvmlReading::Busy, "util", "busy", "gpu", "%", "nvmlDeviceGetUtilizationRates (gpu)", "Share of the last sample period (1/6 s to 1 s, by product) in which one or more kernels ran on the GPU, for every program."),
            (NvmlReading::MemoryUsed, "mem.dedicated", "dedicated memory in use", "gpu-memory", "GB", "nvmlDeviceGetMemoryInfo (used)", "Video memory in use on the card, by every program; NVML counts what the driver reserves as used."),
            (NvmlReading::Clock, "clock", "clock", "gpu-sensor", "MHz", "nvmlDeviceGetClockInfo (NVML_CLOCK_GRAPHICS)", "The graphics clock now."),
            (NvmlReading::Temperature, "temp", "temperature", "gpu-sensor", "°C", "nvmlDeviceGetTemperature (NVML_TEMPERATURE_GPU)", "The GPU die's temperature."),
            (NvmlReading::Power, "power", "power", "gpu-sensor", "W", "nvmlDeviceGetPowerUsage (mW)", "The whole board's power draw; on Ampere and newer GPUs NVML averages it over the last second."),
        ];
        for (reading, suffix, what, group, unit, call, note) in readings {
            let label = format!("{} {what}", t.name);
            let source = format!("NVML {call}");
            match reading.read(&device) {
                Ok(_) => self.push(Slot::Nvml { gpu: t.gpu, device, reading }, info(format!("gpu.{}.{suffix}", t.key), label, group, unit, source, note)),
                Err(e) => self.missing(label, group, &source, format!("NVML gives no reading for this GPU: {e}")),
            }
        }
        self.missing(format!("{} shared memory in use", t.name), "gpu-memory", "NVML", "NVML reports no system memory use for a GPU".into());
    }

    /// gpu.<key>.<engine>: each engine's utilisation by the user's programs.
    fn engine_metrics(&mut self, t: &Target, engines: &[Engine], why_none: String) {
        if engines.is_empty() {
            return self.missing(format!("{} engines (your programs)", t.name), "gpu", "DRM client usage stats in /proc/<pid>/fdinfo", why_none);
        }
        for (i, e) in engines.iter().enumerate() {
            let k = &e.key;
            let source = if t.driver == "xe" {
                format!("drm-cycles-{k} and drm-total-cycles-{k} in /proc/<pid>/fdinfo/<fd> of each open GPU file of your programs (DRM client usage stats): busy cycles / (elapsed cycles x drm-engine-capacity-{k}), summed over clients")
            } else {
                format!("drm-engine-{k} in /proc/<pid>/fdinfo/<fd> of each open GPU file of your programs (DRM client usage stats): busy ns / (elapsed ns x drm-engine-capacity-{k}), summed over clients")
            };
            self.push(Slot::Engine { gpu: t.gpu, engine: i }, info(format!("gpu.{}.{}", t.key, e.name), format!("{} {} (your programs)", t.name, e.name), "gpu", "%", source, ENGINE_NOTE));
        }
    }

    /// gpu.<key>.mem.dedicated and .mem.shared.
    fn memory(&mut self, t: &Target, clients: &Clients) {
        match t.driver.as_str() {
            "amdgpu" => {
                let vram_note = if t.integrated { "The part of system RAM the firmware set aside for the GPU (its VRAM carve-out) in use, by every program." } else { "Video memory in use on the card, by every program." };
                for (file, suffix, what, note) in [("mem_info_vram_used", "dedicated", "dedicated memory in use", vram_note), ("mem_info_gtt_used", "shared", "shared memory in use", "System RAM mapped for the GPU (GTT), by every program.")] {
                    let label = format!("{} {what}", t.name);
                    let source = format!("{}/{file} (bytes)", t.dev_shown);
                    let path = t.dev.join(file);
                    if path.exists() {
                        self.push(Slot::File { gpu: t.gpu, path, scale: 1e-9 }, info(format!("gpu.{}.mem.{suffix}", t.key), label, "gpu-memory", "GB", source, note));
                    } else {
                        self.missing(label, "gpu-memory", &source, "the amdgpu driver offers no such file for this GPU".into());
                    }
                }
            }
            "i915" | "xe" => {
                let i915 = t.driver == "i915";
                let (local, system) = if i915 { ("local0", "system0") } else { ("vram0", "system and drm-resident-gtt") };
                let source = |regions: &str| format!("drm-resident-{regions} in /proc/<pid>/fdinfo/<fd> of each open GPU file of your programs (DRM client usage stats), once per client");
                let note = |what: &str| format!("{what} held by the GPU buffers of the programs MachLume Studio can see, which are the user's own; other users' programs, such as an Ollama system service, are invisible to it. A buffer shared between programs counts once per program.");
                let label = if t.integrated { format!("{} memory in use (your programs)", t.name) } else { format!("{} dedicated memory in use (your programs)", t.name) };
                if clients.reports(&t.address.to_ascii_lowercase(), |r| r.memory) == Some(false) {
                    let reason = format!("this kernel's {} driver reports no memory use per program (no drm-resident- keys in /proc/<pid>/fdinfo)", t.driver);
                    return self.missing(label, "gpu-memory", &source(system), reason);
                }
                if !t.integrated {
                    self.push(Slot::ClientMemory { gpu: t.gpu, local: true }, info(format!("gpu.{}.mem.dedicated", t.key), label.clone(), "gpu-memory", "GB", source(local), &note("Video memory")));
                }
                let label = if t.integrated { label } else { format!("{} shared memory in use (your programs)", t.name) };
                self.push(Slot::ClientMemory { gpu: t.gpu, local: false }, info(format!("gpu.{}.mem.shared", t.key), label, "gpu-memory", "GB", source(system), &note("System RAM")));
            }
            d => self.missing(format!("{} memory in use", t.name), "gpu-memory", "The driver's sysfs files and /proc/<pid>/fdinfo", format!("its driver, {}, reports no memory use the app can read", driver_name(d))),
        }
    }

    /// gpu.<key>.clock, .temp, .temp.junction, .power and .fan.
    fn sensors(&mut self, t: &Target, sys: &Path) {
        let driver = driver_name(&t.driver);
        let integrated_intel = t.integrated && matches!(t.driver.as_str(), "i915" | "xe");
        // A file the driver offers and that reads as a number (a runtime-suspended GPU is not read).
        let usable = |p: &Path| p.exists() && (t.suspended || linux::read(p).is_some_and(|s| s.parse::<f64>().is_ok()));
        let hwmon_file = |name: &str| t.hwmon.as_ref().map(|(p, s)| (p.join(name), format!("{s}/{name}"))).filter(|(p, _)| usable(p));
        let no_hwmon = || match &t.hwmon {
            Some((_, s)) => format!("its driver, {driver}, offers none in its hwmon folder ({s})"),
            None => format!("its driver, {driver}, offers no hwmon folder for it"),
        };

        let label = format!("{} clock", t.name);
        let clock = match t.driver.as_str() {
            "i915" => t.card.as_ref().map(|(p, s)| (p.join("gt_act_freq_mhz"), format!("{s}/gt_act_freq_mhz"), 1.0, "The frequency the GPU runs at now, as the i915 driver reads it from the hardware; it can read 0 or the lowest frequency while the GPU sleeps.")),
            "xe" => xe_gts(&t.dev).into_iter().next().map(|(p, rel)| (p.join("freq0/act_freq"), format!("{}/{rel}/freq0/act_freq", t.dev_shown), 1.0, "The frequency the GPU's first gt runs at now, as the xe driver reads it from the hardware; it can read 0 while the GPU sleeps.")),
            _ => hwmon_file("freq1_input")
                .filter(|_| t.hwmon.as_ref().and_then(|(p, _)| linux::read(p.join("freq1_label"))).is_none_or(|l| l == "sclk"))
                .map(|(p, s)| (p, format!("{s} (Hz)"), 1e-6, "The graphics clock (sclk) the driver reports.")),
        };
        match clock.filter(|(p, ..)| usable(p)) {
            Some((path, source, scale, note)) => self.push(Slot::File { gpu: t.gpu, path, scale }, info(format!("gpu.{}.clock", t.key), label, "gpu-sensor", "MHz", source, note)),
            None => self.missing(label, "gpu-sensor", "The driver's sysfs files", format!("its driver, {driver}, reports no clock frequency for this GPU")),
        }

        let label = format!("{} temperature", t.name);
        if integrated_intel {
            self.missing(label, "gpu-sensor", "-", format!("the {} driver reports no temperature for an integrated GPU: it shares the processor package; see CPU package temperature", t.driver));
        } else {
            let temps: Vec<(u32, Option<String>)> = t.hwmon.as_ref().map(|(p, _)| hwmon_temps(p)).unwrap_or_default().into_iter().filter(|(i, _)| hwmon_file(&format!("temp{i}_input")).is_some()).collect();
            let main = temps.iter().find(|(_, l)| l.as_deref().is_some_and(|l| ["edge", "pkg", "gpu"].contains(&l.to_ascii_lowercase().as_str()))).or(temps.first()).cloned();
            match main {
                Some((i, l)) => {
                    let (path, source) = hwmon_file(&format!("temp{i}_input")).expect("filtered above");
                    let note = match l.as_deref() {
                        Some("edge") => "The edge sensor of the GPU die; the junction (hot spot) sensor reads higher.".to_string(),
                        Some(l) => format!("The GPU's \"{l}\" sensor, as its driver reports it."),
                        None => "The GPU's temperature sensor, as its driver reports it.".to_string(),
                    };
                    self.push(Slot::File { gpu: t.gpu, path, scale: 1e-3 }, info(format!("gpu.{}.temp", t.key), label, "gpu-sensor", "°C", format!("{source} (m°C)"), &note));
                    if let Some((j, _)) = temps.iter().find(|(j, l)| *j != i && l.as_deref() == Some("junction")) {
                        let (path, source) = hwmon_file(&format!("temp{j}_input")).expect("filtered above");
                        self.push(Slot::File { gpu: t.gpu, path, scale: 1e-3 }, info(format!("gpu.{}.temp.junction", t.key), format!("{} junction temperature", t.name), "gpu-sensor", "°C", format!("{source} (m°C)"), "The hottest point of the GPU die (hot spot), as its driver reports it."));
                    }
                }
                None => self.missing(label, "gpu-sensor", "hwmon temp*_input", no_hwmon()),
            }
        }

        let label = format!("{} power", t.name);
        if integrated_intel {
            self.missing(label, "gpu-sensor", "RAPL uncore domain (/sys/class/powercap)", igpu_power_reason(sys));
        } else if let Some((path, source)) = hwmon_file("power1_average").or_else(|| hwmon_file("power1_input")) {
            let note = if t.driver == "amdgpu" && t.integrated { "The power the firmware reports for this APU's whole processor package (CPU and GPU), not for the GPU alone." } else { "The power the driver reports for the GPU." };
            self.push(Slot::File { gpu: t.gpu, path, scale: 1e-6 }, info(format!("gpu.{}.power", t.key), label, "gpu-sensor", "W", format!("{source} (µW)"), note));
        } else if let Some((path, source)) = hwmon_file("energy1_input") {
            self.push(Slot::Energy { gpu: t.gpu, path, last: None }, info(format!("gpu.{}.power", t.key), label, "gpu-sensor", "W", format!("{source} (µJ): change over elapsed time"), "Average power since the previous sample, from the GPU's energy counter."));
        } else {
            self.missing(label, "gpu-sensor", "hwmon power1_average, power1_input or energy1_input", no_hwmon());
        }

        if let Some((path, source)) = hwmon_file("fan1_input") {
            self.push(Slot::File { gpu: t.gpu, path, scale: 1.0 }, info(format!("gpu.{}.fan", t.key), format!("{} fan", t.name), "gpu-sensor", "RPM", source, "Fan speed; many cards stop the fan at low load."));
        }
    }
}

impl Provider for GpuProvider {
    fn name(&self) -> &'static str {
        "The GPU drivers' counters"
    }
    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }
    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }
    fn sample(&mut self, out: &mut Vec<Option<f64>>) {
        let now = Instant::now();
        let suspended: Vec<bool> = self.gpus.iter().map(|g| linux::read(&g.runtime_status).is_some_and(|s| s == "suspended")).collect();
        let figures = self.clients.as_mut().map(|c| c.sample(now)).unwrap_or_default();
        for slot in &mut self.slots {
            let v = match slot {
                Slot::Residency { gpu, files, suspended_ms, last } => {
                    if suspended[*gpu] {
                        Some(0.0)
                    } else {
                        residency(now, files, suspended_ms, last)
                    }
                }
                Slot::Percent { gpu, path } => {
                    if suspended[*gpu] {
                        Some(0.0)
                    } else {
                        linux::read_u64(&*path).filter(|v| *v <= 100).map(|v| v as f64)
                    }
                }
                Slot::Busiest { gpu } => figures.primed.then(|| figures.engines.get(&self.gpus[*gpu].address).map_or(0.0, |m| m.values().copied().fold(0.0, f64::max))),
                Slot::Engine { gpu, engine } => {
                    let g = &self.gpus[*gpu];
                    figures.primed.then(|| figures.engines.get(&g.address).and_then(|m| m.get(&g.engines[*engine].key)).copied().unwrap_or(0.0))
                }
                Slot::ClientMemory { gpu, local } => {
                    let (l, s) = figures.memory.get(&self.gpus[*gpu].address).copied().unwrap_or_default();
                    Some((if *local { l } else { s }) as f64 / 1e9)
                }
                Slot::File { gpu, path, scale } => {
                    if suspended[*gpu] {
                        None
                    } else {
                        linux::read(&*path).and_then(|s| s.parse::<f64>().ok()).map(|v| v * *scale)
                    }
                }
                Slot::Energy { gpu, path, last } => {
                    if suspended[*gpu] {
                        None
                    } else {
                        energy(now, path, last)
                    }
                }
                Slot::Nvml { gpu, device, reading } => {
                    if suspended[*gpu] {
                        matches!(reading, NvmlReading::Busy).then_some(0.0)
                    } else {
                        reading.read(device).ok()
                    }
                }
            };
            out.push(v.filter(|x| x.is_finite()));
        }
    }
}

fn info(id: String, label: String, group: &str, unit: &str, source: String, note: &str) -> MetricInfo {
    MetricInfo { id, label, group: group.into(), unit: unit.into(), source, note: Some(note.into()) }
}

fn driver_name(driver: &str) -> &str {
    if driver.is_empty() { "unknown" } else { driver }
}

/* ------------------------------------------------------------------ device-wide readings */

/// The busy share from idle-residency counters: reads them, updates `last`, and gives the share since
/// the previous reading. `None` on the first reading, and when a counter could not be read or went
/// backwards.
fn residency(now: Instant, files: &[PathBuf], suspended_ms: &Path, last: &mut Option<(Instant, u64, Option<u64>)>) -> Option<f64> {
    let Some(idle) = files.iter().map(linux::read_u64).sum::<Option<u64>>() else {
        *last = None;
        return None;
    };
    let suspended = linux::read_u64(suspended_ms);
    let (t, idle0, suspended0) = last.replace((now, idle, suspended))?;
    let d_suspended = match (suspended0, suspended) {
        (Some(a), Some(b)) => b.checked_sub(a)?,
        _ => 0,
    };
    residency_busy(now.saturating_duration_since(t), idle.checked_sub(idle0)?, files.len(), d_suspended)
}

/// 100 x (1 - idle / elapsed), where idle is the counters' sum averaged over `gts` plus the time the
/// device was runtime-suspended; clamped to 0..100.
fn residency_busy(elapsed: Duration, idle_ms: u64, gts: usize, suspended_ms: u64) -> Option<f64> {
    let wall_ms = elapsed.as_secs_f64() * 1e3;
    if wall_ms <= 0.0 || gts == 0 {
        return None;
    }
    let idle = idle_ms as f64 / gts as f64 + suspended_ms as f64;
    Some((100.0 * (1.0 - idle / wall_ms)).clamp(0.0, 100.0))
}

/// Power from an energy counter in µJ: the change since the previous reading over the elapsed time.
fn energy(now: Instant, path: &Path, last: &mut Option<(Instant, u64)>) -> Option<f64> {
    let Some(uj) = linux::read_u64(path) else {
        *last = None;
        return None;
    };
    let (t, uj0) = last.replace((now, uj))?;
    let secs = now.saturating_duration_since(t).as_secs_f64();
    (secs > 0.0).then(|| uj.checked_sub(uj0).map(|d| d as f64 / 1e6 / secs)).flatten()
}

/// The idle-residency files of an Intel GPU, with the paths to show: i915's RC6 residency per gt (or
/// the card's, on kernels without per-gt files), xe's gt idle residency per gt.
fn residency_files(t: &Target) -> Vec<(PathBuf, String)> {
    match (t.driver.as_str(), &t.card) {
        ("i915", Some((card, shown))) => {
            let gts = card.join("gt");
            let per_gt: Vec<(PathBuf, String)> = numbered(&gts, "gt").into_iter().map(|gt| (gts.join(&gt).join("rc6_residency_ms"), format!("{shown}/gt/{gt}/rc6_residency_ms"))).filter(|(p, _)| p.exists()).collect();
            if !per_gt.is_empty() {
                return per_gt;
            }
            let p = card.join("power/rc6_residency_ms");
            if p.exists() { vec![(p, format!("{shown}/power/rc6_residency_ms"))] } else { Vec::new() }
        }
        // The xe driver's gt idle residency (Documentation/gpu/xe: tile<T>/gt<G>/gtidle/idle_residency_ms).
        ("xe", _) => xe_gts(&t.dev).into_iter().map(|(dir, rel)| (dir.join("gtidle/idle_residency_ms"), format!("{}/{rel}/gtidle/idle_residency_ms", t.dev_shown))).filter(|(p, _)| p.exists()).collect(),
        _ => Vec::new(),
    }
}

/// xe's gt folders, <device>/tile<T>/gt<G>, with their path below the device folder.
fn xe_gts(dev: &Path) -> Vec<(PathBuf, String)> {
    numbered(dev, "tile").into_iter().flat_map(|tile| numbered(&dev.join(&tile), "gt").into_iter().map(move |gt| (dev.join(&tile).join(&gt), format!("{tile}/{gt}")))).collect()
}

/// The entries of `dir` named <prefix><number> ("card1", "hwmon3", "gt0"), in numeric order.
fn numbered(dir: &Path, prefix: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut v: Vec<(u32, String)> = entries
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().into_string().ok()?;
            let i = n.strip_prefix(prefix)?.parse().ok()?;
            Some((i, n))
        })
        .collect();
    v.sort();
    v.into_iter().map(|(_, n)| n).collect()
}

/// A hwmon folder's temperature inputs: the N of each temp<N>_input with its label, in order.
fn hwmon_temps(hwmon: &Path) -> Vec<(u32, Option<String>)> {
    let Ok(entries) = std::fs::read_dir(hwmon) else { return Vec::new() };
    let mut v: Vec<(u32, Option<String>)> = entries
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().into_string().ok()?;
            let i: u32 = n.strip_prefix("temp")?.strip_suffix("_input")?.parse().ok()?;
            Some((i, linux::read(hwmon.join(format!("temp{i}_label")))))
        })
        .collect();
    v.sort();
    v
}

/// Why an integrated Intel GPU has no power metric of its own, from what RAPL offers here.
fn igpu_power_reason(sys: &Path) -> String {
    let uncore = std::fs::read_dir(sys.join("class/powercap"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("intel-rapl:")) && linux::read(p.join("name")).as_deref() == Some("uncore"));
    match uncore {
        Some(d) if linux::readable(d.join("energy_uj")) => "an integrated GPU has no power sensor of its own: its power is the RAPL uncore domain, power.igpu".into(),
        Some(_) => "an integrated GPU's power is the RAPL uncore domain, power.igpu, which only root can read on this PC".into(),
        None => "an integrated GPU has no power sensor of its own, and this processor's RAPL interface has no uncore domain for it".into(),
    }
}

/* ------------------------------------------------------------------ engines */

/// The engines a GPU's metrics cover, fixed at the start: the engine classes its driver lists (i915,
/// xe), amdgpu's usual engines, and any other engine its clients name now (`seen`; `None` when no
/// client of it is visible).
fn engine_set(t: &Target, seen: Option<&[String]>) -> Vec<Engine> {
    let classes = |dirs: &[PathBuf]| -> Vec<String> {
        dirs.iter().flat_map(|d| std::fs::read_dir(d).into_iter().flatten().flatten()).filter_map(|e| e.file_name().into_string().ok()).map(|n| n.trim_end_matches(|c: char| c.is_ascii_digit()).to_string()).collect()
    };
    let present = |classes: &[String], class: &str| classes.is_empty() || classes.iter().any(|c| c == class);
    let mut keys: Vec<String> = match t.driver.as_str() {
        // i915: <card>/engine/rcs0, bcs0, vcs0...; its fdinfo names them render, copy, video...
        "i915" => {
            let found = classes(&t.card.iter().map(|(p, _)| p.join("engine")).collect::<Vec<_>>());
            INTEL_ENGINES.iter().filter(|(class, _)| present(&found, class)).map(|(_, name)| name.to_string()).collect()
        }
        // xe: <device>/tile<T>/gt<G>/engines/rcs, bcs...; its fdinfo uses the class names.
        "xe" => {
            let found = classes(&xe_gts(&t.dev).into_iter().map(|(p, _)| p.join("engines")).collect::<Vec<_>>());
            INTEL_ENGINES.iter().filter(|(class, _)| present(&found, class)).map(|(class, _)| class.to_string()).collect()
        }
        "amdgpu" => AMDGPU_ENGINES.iter().map(|e| e.to_string()).collect(),
        _ => Vec::new(),
    };
    if let Some(seen) = seen {
        let mut extra: Vec<&String> = seen.iter().filter(|k| !keys.contains(k)).collect();
        extra.sort();
        extra.dedup();
        keys.extend(extra.into_iter().cloned());
    }
    let mut out: Vec<Engine> = Vec::new();
    for key in keys {
        let name = engine_name(&t.driver, &key);
        if !out.iter().any(|e| e.name == name) {
            out.push(Engine { key, name });
        }
    }
    out
}

/// An engine's name in metric ids: xe's class names as i915 writes them ("ccs" is "compute"), other
/// names lower-case with only letters, digits, "-" and "_".
fn engine_name(driver: &str, key: &str) -> String {
    if driver == "xe"
        && let Some((_, name)) = INTEL_ENGINES.iter().find(|(class, _)| *class == key)
    {
        return name.to_string();
    }
    let s: String = key.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c.to_ascii_lowercase() } else { '_' }).collect();
    if RESERVED.contains(&s.as_str()) { format!("engine-{s}") } else { s }
}

/* ------------------------------------------------------------------ DRM clients */

/// One engine's counters in a client's fdinfo.
#[derive(Debug, Clone, PartialEq)]
struct Counter {
    key: String,
    /// Busy time in ns (drm-engine-<key>), or busy cycles (drm-cycles-<key>) when `total` is given.
    busy: u64,
    /// drm-total-cycles-<key>: the GPU timestamp the cycles are counted against (xe).
    total: Option<u64>,
    /// drm-engine-capacity-<key>: how many engines of this kind the figure covers (1 when absent).
    capacity: u32,
}

/// What a DRM file's fdinfo says.
#[derive(Debug, Default, PartialEq)]
struct Fdinfo {
    driver: Option<String>,
    /// The GPU's PCI address, lower-case.
    pdev: Option<String>,
    client_id: Option<u64>,
    engines: Vec<Counter>,
    /// drm-resident-<region> in bytes, by region.
    resident: Vec<(String, u64)>,
}

impl Fdinfo {
    /// Parses "key:\tvalue" lines (Documentation/gpu/drm-usage-stats.rst). Malformed lines are skipped.
    fn parse(text: &str) -> Fdinfo {
        #[derive(Default)]
        struct Parts {
            ns: Option<u64>,
            cycles: Option<u64>,
            total: Option<u64>,
            capacity: Option<u32>,
        }
        fn part<'a>(parts: &'a mut Vec<(String, Parts)>, key: &str) -> Option<&'a mut Parts> {
            let valid = !key.is_empty() && key.len() <= 32 && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            if !valid {
                return None;
            }
            let i = match parts.iter().position(|(k, _)| k == key) {
                Some(i) => i,
                None => {
                    parts.push((key.to_string(), Parts::default()));
                    parts.len() - 1
                }
            };
            Some(&mut parts[i].1)
        }
        let mut f = Fdinfo::default();
        let mut parts: Vec<(String, Parts)> = Vec::new();
        for line in text.lines() {
            let Some((key, value)) = line.split_once(':') else { continue };
            let Some(key) = key.trim().strip_prefix("drm-") else { continue };
            let value = value.trim();
            let number = value.split_whitespace().next().and_then(|n| n.parse::<u64>().ok());
            match key {
                "driver" => f.driver = Some(value.to_string()),
                "pdev" => f.pdev = Some(value.to_ascii_lowercase()),
                "client-id" => f.client_id = number,
                _ => {
                    if let Some(e) = key.strip_prefix("engine-capacity-") {
                        if let Some(p) = part(&mut parts, e) {
                            p.capacity = number.and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0);
                        }
                    } else if let Some(e) = key.strip_prefix("engine-") {
                        if let Some(p) = part(&mut parts, e) {
                            p.ns = value.strip_suffix("ns").unwrap_or(value).trim().parse().ok();
                        }
                    } else if let Some(e) = key.strip_prefix("total-cycles-") {
                        if let Some(p) = part(&mut parts, e) {
                            p.total = number;
                        }
                    } else if let Some(e) = key.strip_prefix("cycles-") {
                        if let Some(p) = part(&mut parts, e) {
                            p.cycles = number;
                        }
                    } else if let Some(region) = key.strip_prefix("resident-")
                        && let Some(b) = bytes(value)
                    {
                        f.resident.push((region.to_string(), b));
                    }
                }
            }
        }
        for (key, p) in parts {
            let capacity = p.capacity.unwrap_or(1);
            match (p.cycles, p.total, p.ns) {
                (Some(busy), Some(total), _) => f.engines.push(Counter { key, busy, total: Some(total), capacity }),
                (_, _, Some(busy)) => f.engines.push(Counter { key, busy, total: None, capacity }),
                _ => {}
            }
        }
        f
    }
}

/// A memory size as fdinfo writes it: "58992 KiB", "4 MiB", "0" (bytes).
fn bytes(value: &str) -> Option<u64> {
    let mut it = value.split_whitespace();
    let n: u64 = it.next()?.parse().ok()?;
    let unit: u64 = match it.next() {
        None => 1,
        Some("KiB") => 1 << 10,
        Some("MiB") => 1 << 20,
        Some("GiB") => 1 << 30,
        Some(_) => return None,
    };
    n.checked_mul(unit)
}

/// Device-local memory regions (i915 "local0", xe and amdgpu "vram0"/"vram").
fn is_local(region: &str) -> bool {
    region.starts_with("local") || region.starts_with("vram")
}

/// System-memory regions (i915 "system0", xe "system" and "gtt"); stolen memory is neither.
fn is_system(region: &str) -> bool {
    region.starts_with("system") || region == "gtt"
}

/// The share of the interval in which one client kept an engine kind busy, from 0 to 1: busy time over
/// elapsed time (or busy cycles over elapsed GPU cycles) and the engine count. A counter lower than
/// before counts as no progress.
fn share(prev: &Counter, now: &Counter, elapsed: Duration) -> f64 {
    let busy = now.busy.saturating_sub(prev.busy) as f64;
    let span = match (prev.total, now.total) {
        (Some(a), Some(b)) => b.saturating_sub(a) as f64,
        (None, None) => elapsed.as_nanos() as f64,
        _ => return 0.0,
    };
    if span <= 0.0 { 0.0 } else { busy / (span * f64::from(now.capacity.max(1))) }
}

/// A client's last reading.
struct Reading {
    at: Instant,
    engines: Vec<Counter>,
    /// Whether it reported any drm-resident- key.
    memory: bool,
}

/// One sample of the DRM client figures.
#[derive(Default)]
struct Figures {
    /// Whether an earlier sample gives the rates a previous reading.
    primed: bool,
    /// Utilisation (%) by fdinfo engine key, by GPU address.
    engines: HashMap<String, HashMap<String, f64>>,
    /// Resident bytes in device-local and in system memory, by GPU address.
    memory: HashMap<String, (u64, u64)>,
}

/// The DRM clients (open GPU files) of the processes this user can inspect.
struct Clients {
    proc: PathBuf,
    /// The GPUs counted, by PCI address.
    pdevs: Vec<String>,
    /// One fdinfo file per client, from the searches so far.
    files: Vec<PathBuf>,
    /// When processes were last searched, and when all of them were.
    searched: Option<Instant>,
    searched_all: Option<Instant>,
    /// The processes that existed at the last search: already searched, so the next search looks only
    /// at the others, until the next full one.
    seen: HashSet<u32>,
    /// Each client's last reading, by (drm-pdev, drm-client-id).
    last: HashMap<(String, u64), Reading>,
    primed: bool,
}

impl Clients {
    fn new(proc: &Path, pdevs: Vec<String>) -> Clients {
        Clients { proc: proc.to_path_buf(), pdevs, files: Vec::new(), searched: None, searched_all: None, seen: HashSet::new(), last: HashMap::new(), primed: false }
    }

    /// The engine keys the visible clients of a GPU report; `None` when none is visible.
    fn engine_keys(&self, pdev: &str) -> Option<Vec<String>> {
        let mut any = false;
        let mut keys: Vec<String> = Vec::new();
        for ((p, _), r) in &self.last {
            if p == pdev {
                any = true;
                keys.extend(r.engines.iter().map(|c| c.key.clone()));
            }
        }
        keys.sort();
        keys.dedup();
        any.then_some(keys)
    }

    /// Whether any visible client of a GPU satisfies `f`; `None` when none is visible.
    fn reports(&self, pdev: &str, f: impl Fn(&Reading) -> bool) -> Option<bool> {
        let mut clients = self.last.iter().filter(|((p, _), _)| p == pdev).map(|(_, r)| r).peekable();
        clients.peek()?;
        Some(clients.any(f))
    }

    /// Reads every known client once (searching the process table first when RESCAN has passed) and
    /// gives each GPU's engine utilisation since the previous sample and its clients' resident memory.
    /// A client counts once however many files and processes share it; a client seen for the first
    /// time counts from its second reading.
    fn sample(&mut self, now: Instant) -> Figures {
        if self.searched_all.is_none_or(|t| now.saturating_duration_since(t) >= FULL_RESCAN) {
            let (files, pids) = drm_files(&self.proc, &HashSet::new());
            (self.files, self.seen) = (files, pids);
            self.searched = Some(now);
            self.searched_all = Some(now);
        } else if self.searched.is_none_or(|t| now.saturating_duration_since(t) >= RESCAN) {
            let (files, pids) = drm_files(&self.proc, &self.seen);
            for f in files {
                if !self.files.contains(&f) {
                    self.files.push(f);
                }
            }
            self.seen = pids;
            self.searched = Some(now);
        }
        let mut figures = Figures { primed: self.primed, ..Default::default() };
        let mut current: HashMap<(String, u64), Reading> = HashMap::new();
        let mut kept = Vec::with_capacity(self.files.len());
        for path in std::mem::take(&mut self.files) {
            // A file that closed, or a number reused for something else, drops out until the next search.
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let info = Fdinfo::parse(&text);
            let (Some(pdev), Some(id)) = (info.pdev, info.client_id) else { continue };
            if !self.pdevs.contains(&pdev) || current.contains_key(&(pdev.clone(), id)) {
                continue;
            }
            let mem = figures.memory.entry(pdev.clone()).or_default();
            for (region, b) in &info.resident {
                if is_local(region) {
                    mem.0 = mem.0.saturating_add(*b);
                } else if is_system(region) {
                    mem.1 = mem.1.saturating_add(*b);
                }
            }
            kept.push(path);
            current.insert((pdev, id), Reading { at: now, engines: info.engines, memory: !info.resident.is_empty() });
        }
        self.files = kept;
        for (key, reading) in &mut current {
            let util = figures.engines.entry(key.0.clone()).or_default();
            let Some(prev) = self.last.get(key) else { continue };
            let elapsed = now.saturating_duration_since(prev.at);
            for c in &mut reading.engines {
                let Some(p) = prev.engines.iter().find(|p| p.key == c.key) else { continue };
                *util.entry(c.key.clone()).or_default() += share(p, c, elapsed);
                // drm-usage-stats.rst: on a value lower than before, stay with the larger previous one
                // until the counter catches up.
                c.busy = c.busy.max(p.busy);
                if let (Some(a), Some(b)) = (p.total, c.total) {
                    c.total = Some(a.max(b));
                }
            }
        }
        for util in figures.engines.values_mut() {
            for v in util.values_mut() {
                *v = (*v * 100.0).min(100.0);
            }
        }
        // A client missing from one sample keeps its reading for a while, so it goes on from there.
        self.last.retain(|_, r| now.saturating_duration_since(r.at) < RESCAN * 2);
        self.last.extend(current);
        self.primed = true;
        figures
    }
}

/// The fdinfo files of every open DRM file (a link into /dev/dri/) of the processes this user may
/// inspect, except those in `skip`, and every process now. Other users' processes are skipped: Linux
/// does not show their open files.
fn drm_files(proc: &Path, skip: &HashSet<u32>) -> (Vec<PathBuf>, HashSet<u32>) {
    let mut out = Vec::new();
    let mut pids = HashSet::new();
    let Ok(dir) = std::fs::read_dir(proc) else { return (out, pids) };
    for entry in dir.flatten() {
        let name = entry.file_name();
        let Some(n) = name.to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        pids.insert(n);
        if skip.contains(&n) {
            continue;
        }
        let pid = proc.join(&name);
        let Ok(fds) = std::fs::read_dir(pid.join("fd")) else { continue };
        for fd in fds.flatten() {
            if std::fs::read_link(fd.path()).is_ok_and(|t| t.as_os_str().as_encoded_bytes().starts_with(b"/dev/dri/")) {
                out.push(pid.join("fdinfo").join(fd.file_name()));
            }
        }
    }
    (out, pids)
}

#[cfg(test)]
mod tests {
    use super::*;

    const I915: &str = "pos:\t0\nflags:\t02100002\nmnt_id:\t43\nino:\t864\ndrm-driver:\ti915\ndrm-client-id:\t69\ndrm-pdev:\t0000:00:02.0\ndrm-total-system0:\t58992 KiB\ndrm-shared-system0:\t17792 KiB\ndrm-active-system0:\t0\ndrm-resident-system0:\t58992 KiB\ndrm-purgeable-system0:\t200 KiB\ndrm-total-stolen-system0:\t0\ndrm-resident-stolen-system0:\t0\ndrm-engine-render:\t448316615 ns\ndrm-engine-copy:\t0 ns\ndrm-engine-video:\t0 ns\ndrm-engine-video-enhance:\t0 ns\n";
    const AMDGPU: &str = "pos:\t0\nflags:\t02100002\nmnt_id:\t24\nino:\t1104\ndrm-driver:\tamdgpu\ndrm-client-id:\t12\ndrm-pdev:\t0000:03:00.0\npasid:\t32771\ndrm-memory-vram:\t1048576 KiB\ndrm-memory-gtt:\t2048 KiB\ndrm-memory-cpu:\t0 KiB\namd-memory-visible-vram:\t0 KiB\ndrm-engine-gfx:\t1500000000 ns\ndrm-engine-compute:\t250000000 ns\ndrm-engine-dma:\t1000 ns\ndrm-engine-dec:\t20 ns\ndrm-engine-enc:\t10 ns\n";
    const XE: &str = "drm-driver:\txe\ndrm-client-id:\t7\ndrm-pdev:\t0000:00:02.0\ndrm-total-system:\t4 MiB\ndrm-resident-system:\t4 MiB\ndrm-resident-gtt:\t8192 KiB\ndrm-resident-vram0:\t0\ndrm-resident-stolen:\t0\ndrm-cycles-rcs:\t1000\ndrm-total-cycles-rcs:\t50000\ndrm-cycles-ccs:\t30000\ndrm-total-cycles-ccs:\t50000\ndrm-engine-capacity-ccs:\t4\n";

    fn counter(key: &str, busy: u64, total: Option<u64>, capacity: u32) -> Counter {
        Counter { key: key.into(), busy, total, capacity }
    }

    #[test]
    fn parses_fdinfo() {
        let f = Fdinfo::parse(I915);
        assert_eq!((f.driver.as_deref(), f.pdev.as_deref(), f.client_id), (Some("i915"), Some("0000:00:02.0"), Some(69)));
        assert_eq!(f.engines, vec![counter("render", 448316615, None, 1), counter("copy", 0, None, 1), counter("video", 0, None, 1), counter("video-enhance", 0, None, 1)]);
        assert_eq!(f.resident, vec![("system0".to_string(), 58992 * 1024), ("stolen-system0".to_string(), 0)]);

        let f = Fdinfo::parse(AMDGPU);
        assert_eq!((f.driver.as_deref(), f.pdev.as_deref(), f.client_id), (Some("amdgpu"), Some("0000:03:00.0"), Some(12)));
        let keys: Vec<&str> = f.engines.iter().map(|c| c.key.as_str()).collect();
        assert_eq!(keys, ["gfx", "compute", "dma", "dec", "enc"]);
        assert_eq!(f.engines[0], counter("gfx", 1_500_000_000, None, 1));
        assert!(f.resident.is_empty(), "drm-memory-<region> is not drm-resident-<region>");

        let f = Fdinfo::parse(XE);
        assert_eq!(f.engines, vec![counter("rcs", 1000, Some(50000), 1), counter("ccs", 30000, Some(50000), 4)]);
        assert_eq!(f.resident, vec![("system".to_string(), 4 << 20), ("gtt".to_string(), 8 << 20), ("vram0".to_string(), 0), ("stolen".to_string(), 0)]);

        // Junk does not panic and gives nothing.
        let f = Fdinfo::parse("drm-client-id:\tx\ndrm-engine-render:\tbusy\ndrm-engine-:\t5 ns\ndrm-engine-a.b:\t5 ns\ndrm-resident-system0:\t5 PiB\n:\n\n");
        assert_eq!(f, Fdinfo::default());
        assert_eq!((bytes("0"), bytes("3 KiB"), bytes("2 MiB"), bytes("1 GiB"), bytes("1 kB")), (Some(0), Some(3072), Some(2 << 20), Some(1 << 30), None));
    }

    #[test]
    fn utilisation_with_capacity() {
        let half_second = Duration::from_millis(500);
        // 250 ms busy in 500 ms on one engine: half.
        assert_eq!(share(&counter("render", 1_000, None, 1), &counter("render", 250_001_000, None, 1), half_second), 0.5);
        // 500 ms busy over two video engines in 500 ms: one of the two was busy.
        assert_eq!(share(&counter("video", 0, None, 2), &counter("video", 500_000_000, None, 2), half_second), 0.5);
        // xe: cycles against the GPU's own timestamp, over four compute engines.
        assert_eq!(share(&counter("ccs", 0, Some(0), 4), &counter("ccs", 30000, Some(50000), 4), half_second), 0.15);
        // A counter that went backwards, a timestamp that did not move, or mixed kinds: no progress.
        assert_eq!(share(&counter("render", 9, None, 1), &counter("render", 5, None, 1), half_second), 0.0);
        assert_eq!(share(&counter("rcs", 0, Some(7), 1), &counter("rcs", 10, Some(7), 1), half_second), 0.0);
        assert_eq!(share(&counter("rcs", 0, None, 1), &counter("rcs", 10, Some(7), 1), half_second), 0.0);
    }

    #[test]
    fn rc6_busy_share() {
        let wall = Duration::from_millis(500);
        let near = |got: Option<f64>, want: f64| got.is_some_and(|g| (g - want).abs() < 1e-9);
        assert!(near(residency_busy(wall, 400, 1, 0), 20.0));
        assert!(near(residency_busy(wall, 900, 2, 0), 10.0), "two gts, averaged");
        assert!(near(residency_busy(wall, 400, 1, 100), 0.0), "runtime-suspended time is idle");
        assert_eq!(residency_busy(wall, 0, 1, 0), Some(100.0));
        assert_eq!(residency_busy(wall, 510, 1, 0), Some(0.0), "clamped: the ms counter and the clock disagree a little");
        assert_eq!(residency_busy(Duration::ZERO, 0, 1, 0), None);
        assert_eq!(residency_busy(wall, 0, 0, 0), None);
    }

    /// A folder of fake files under the temp folder, removed when dropped.
    struct Tree(PathBuf);

    impl Tree {
        fn new(name: &str) -> Tree {
            let p = std::env::temp_dir().join(format!("machlume-gpu-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&p);
            std::fs::create_dir_all(&p).unwrap();
            Tree(p)
        }
        fn file(&self, rel: &str, text: &str) -> &Self {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
            self
        }
        fn link(&self, rel: &str, target: &str) -> &Self {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            let _ = std::fs::remove_file(&p);
            std::os::unix::fs::symlink(target, p).unwrap();
            self
        }
        fn dir(&self, rel: &str) -> &Self {
            std::fs::create_dir_all(self.0.join(rel)).unwrap();
            self
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn i915_client(id: u64, render_ns: u64, resident_kib: u64) -> String {
        format!("pos:\t0\ndrm-driver:\ti915\ndrm-client-id:\t{id}\ndrm-pdev:\t0000:00:02.0\ndrm-resident-system0:\t{resident_kib} KiB\ndrm-resident-stolen-system0:\t0\ndrm-engine-render:\t{render_ns} ns\ndrm-engine-copy:\t0 ns\n")
    }

    #[test]
    fn clients_count_once_and_give_rates() {
        let t = Tree::new("clients");
        // Client 69 is open three times: twice in process 100 (a dup) and once in 200 (passed over a socket).
        t.link("proc/100/fd/5", "/dev/dri/renderD128").file("proc/100/fdinfo/5", &i915_client(69, 1_000_000, 1000));
        t.link("proc/100/fd/6", "/dev/dri/renderD128").file("proc/100/fdinfo/6", &i915_client(69, 1_000_000, 1000));
        t.link("proc/200/fd/3", "/dev/dri/card1").file("proc/200/fdinfo/3", &i915_client(69, 1_000_000, 1000));
        t.link("proc/200/fd/4", "/tmp/not-a-gpu").file("proc/200/fdinfo/4", &i915_client(99, 0, 0));
        t.link("proc/300/fd/7", "/dev/dri/renderD128").file("proc/300/fdinfo/7", &i915_client(70, 0, 500));
        // Another GPU's client is not counted for this one; a process whose files cannot be listed is skipped.
        t.link("proc/400/fd/1", "/dev/dri/renderD129").file("proc/400/fdinfo/1", &i915_client(5, 0, 7).replace("0000:00:02.0", "0000:03:00.0"));
        t.dir("proc/500").file("proc/self", "");

        let mut c = Clients::new(&t.0.join("proc"), vec!["0000:00:02.0".into()]);
        let t0 = Instant::now();
        let f = c.sample(t0);
        assert!(!f.primed, "no rates from the first reading");
        assert_eq!(f.memory.get("0000:00:02.0"), Some(&(0, 1500 * 1024)), "client 69 counts once");
        assert_eq!(c.files.len(), 2, "one fdinfo file per client is read again");
        assert_eq!(c.engine_keys("0000:00:02.0"), Some(vec!["copy".to_string(), "render".to_string()]));
        assert_eq!(c.engine_keys("0000:03:00.0"), None);
        assert_eq!(c.reports("0000:00:02.0", |r| r.memory), Some(true));

        // 500 ms later: client 69 ran 250 ms and client 70 100 ms on the render engine.
        for (rel, id, ns, kib) in [("proc/100/fdinfo/5", 69, 251_000_000, 1000), ("proc/100/fdinfo/6", 69, 251_000_000, 1000), ("proc/200/fdinfo/3", 69, 251_000_000, 1000), ("proc/300/fdinfo/7", 70, 100_000_000, 500)] {
            t.file(rel, &i915_client(id, ns, kib));
        }
        let f = c.sample(t0 + Duration::from_millis(500));
        assert!(f.primed);
        let render = f.engines["0000:00:02.0"]["render"];
        assert!((render - 70.0).abs() < 1e-9, "(250 + 100) ms of 500 ms, each client once: {render}");
        assert_eq!(f.engines["0000:00:02.0"]["copy"], 0.0);

        // A new client is found by the next search, and counts from its second reading.
        t.link("proc/600/fd/3", "/dev/dri/renderD128").file("proc/600/fdinfo/3", &i915_client(71, 0, 0));
        let f = c.sample(t0 + Duration::from_millis(1000));
        assert_eq!(f.engines["0000:00:02.0"]["render"], 0.0, "not searched yet, and the others did not run");
        assert_eq!(c.files.len(), 2);
        let f = c.sample(t0 + Duration::from_millis(2500));
        assert_eq!(c.files.len(), 3, "searched again after {RESCAN:?}");
        assert_eq!(f.engines["0000:00:02.0"]["render"], 0.0);
        t.file("proc/600/fdinfo/3", &i915_client(71, 2_000_000_000, 0));
        let f = c.sample(t0 + Duration::from_millis(3000));
        assert_eq!(f.engines["0000:00:02.0"]["render"], 100.0, "capped at 100");
    }

    fn gpu(name: &str, address: &str, driver: &str, integrated: bool) -> GpuAdapter {
        GpuAdapter { name: name.into(), luid: crate::hardware::pci_key(address), driver: Some(driver.into()), integrated, ..Default::default() }
    }

    #[test]
    fn amdgpu_and_xe_from_a_fake_sysfs() {
        let t = Tree::new("sysfs");
        let amd = "sys/bus/pci/devices/0000:03:00.0";
        for (f, v) in [("gpu_busy_percent", "37"), ("mem_info_vram_used", "2147483648"), ("mem_info_gtt_used", "1073741824"), ("power/runtime_status", "active")] {
            t.file(&format!("{amd}/{f}"), v);
        }
        for (f, v) in [("name", "amdgpu"), ("freq1_input", "1200000000"), ("freq1_label", "sclk"), ("temp1_input", "45000"), ("temp1_label", "edge"), ("temp2_input", "52000"), ("temp2_label", "junction"), ("power1_average", "35000000"), ("fan1_input", "1200")] {
            t.file(&format!("{amd}/hwmon/hwmon4/{f}"), v);
        }
        t.dir(&format!("{amd}/drm/card0"));
        let xe = "sys/bus/pci/devices/0000:00:02.0";
        t.file(&format!("{xe}/power/runtime_status"), "active").file(&format!("{xe}/power/runtime_suspended_time"), "0");
        t.file(&format!("{xe}/tile0/gt0/gtidle/idle_residency_ms"), "1000").file(&format!("{xe}/tile0/gt0/freq0/act_freq"), "1950");
        t.file(&format!("{xe}/tile0/gt1/gtidle/idle_residency_ms"), "3000");
        for e in ["rcs", "bcs", "ccs"] {
            t.dir(&format!("{xe}/tile0/gt0/engines/{e}"));
        }
        t.dir(&format!("{xe}/drm/card1"));
        t.link("proc/42/fd/3", "/dev/dri/renderD129").file("proc/42/fdinfo/3", AMDGPU);
        t.link("proc/42/fd/4", "/dev/dri/renderD128").file("proc/42/fdinfo/4", XE);

        let hw = HardwareInfo { gpus: vec![gpu("Radeon RX 7600", "0000:03:00.0", "amdgpu", false), gpu("Arc Graphics", "0000:00:02.0", "xe", true)], ..Default::default() };
        let mut p = GpuProvider::with_roots(&hw, &t.0.join("sys"), &t.0.join("proc"));
        let ids: Vec<&str> = p.metrics.iter().map(|m| m.id.as_str()).collect();
        let a = "gpu.pci_0000_03_00_0";
        let x = "gpu.pci_0000_00_02_0";
        let expected = [
            format!("{a}.util"),
            format!("{a}.gfx"),
            format!("{a}.compute"),
            format!("{a}.dma"),
            format!("{a}.dec"),
            format!("{a}.enc"),
            format!("{a}.jpeg"),
            format!("{a}.mem.dedicated"),
            format!("{a}.mem.shared"),
            format!("{a}.clock"),
            format!("{a}.temp"),
            format!("{a}.temp.junction"),
            format!("{a}.power"),
            format!("{a}.fan"),
            format!("{x}.util"),
            format!("{x}.render"),
            format!("{x}.copy"),
            format!("{x}.compute"),
            format!("{x}.mem.shared"),
            format!("{x}.clock"),
        ];
        assert_eq!(ids, expected);
        assert!(p.unavailable.iter().any(|u| u.label == "Arc Graphics temperature" && u.reason.contains("xe driver")), "{:?}", p.unavailable);
        assert!(p.unavailable.iter().any(|u| u.label == "Arc Graphics power"));

        let mut v = Vec::new();
        p.sample(&mut v);
        assert_eq!(v.len(), p.metrics.len());
        let ids: Vec<String> = p.metrics.iter().map(|m| m.id.clone()).collect();
        let value = |v: &[Option<f64>], id: &str| v[ids.iter().position(|m| m == id).unwrap()];
        assert_eq!(value(&v, &format!("{a}.util")), Some(37.0));
        assert_eq!(value(&v, &format!("{a}.mem.dedicated")), Some(2.147483648));
        assert_eq!(value(&v, &format!("{a}.clock")), Some(1200.0));
        assert_eq!(value(&v, &format!("{a}.temp")), Some(45.0));
        assert_eq!(value(&v, &format!("{a}.temp.junction")), Some(52.0));
        assert_eq!(value(&v, &format!("{a}.power")), Some(35.0));
        assert_eq!(value(&v, &format!("{a}.fan")), Some(1200.0));
        assert_eq!(value(&v, &format!("{a}.gfx")), Some(0.0), "no progress since the start");
        assert_eq!(value(&v, &format!("{x}.util")), None, "a rate's first reading");
        assert_eq!(value(&v, &format!("{x}.clock")), Some(1950.0));
        assert_eq!(value(&v, &format!("{x}.mem.shared")), Some(12.0 * (1 << 20) as f64 / 1e9), "xe system and gtt");

        // A runtime-suspended GPU is idle and its files are not read.
        t.file(&format!("{amd}/power/runtime_status"), "suspended");
        let mut v = Vec::new();
        p.sample(&mut v);
        assert_eq!(value(&v, &format!("{a}.util")), Some(0.0));
        assert_eq!(value(&v, &format!("{a}.temp")), None);
        let x_util = value(&v, &format!("{x}.util")).expect("a rate from the second reading");
        assert!((0.0..=100.0).contains(&x_util), "{x_util}");
    }

    #[test]
    fn reads_this_machine() {
        let hw = crate::hardware::discover();
        let started = Instant::now();
        let mut p = GpuProvider::new(&hw);
        let built = started.elapsed();
        let mut ids: Vec<&str> = p.metrics.iter().map(|m| m.id.as_str()).collect();
        ids.sort();
        let n = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), n, "metric ids are unique");
        for g in hw.gpus.iter().filter(|g| !g.software && g.luid.starts_with("pci_")) {
            let util = format!("gpu.{}.util", g.luid);
            assert!(p.metrics.iter().any(|m| m.id == util) || p.unavailable.iter().any(|u| u.label.starts_with(&g.name)), "{} has a busy metric or says why not", g.name);
            if g.driver.as_deref() == Some("i915") && g.integrated {
                assert!(p.metrics.iter().any(|m| m.id == util), "{util}");
                assert!(p.metrics.iter().any(|m| m.id == format!("gpu.{}.clock", g.luid)));
            }
        }
        let mut values = Vec::new();
        let mut slowest = Duration::ZERO;
        let mut total = Duration::ZERO;
        let rounds = 12;
        for _ in 0..rounds {
            values.clear();
            let t = Instant::now();
            p.sample(&mut values);
            let d = t.elapsed();
            slowest = slowest.max(d);
            total += d;
            assert_eq!(values.len(), p.metrics.len());
            std::thread::sleep(Duration::from_millis(250));
        }
        // The cost of a full search of the process table (every FULL_RESCAN), and of one that skips
        // the processes already searched (every RESCAN).
        let searched = p.clients.as_ref().map(|c| {
            let t = Instant::now();
            let (files, pids) = drm_files(&c.proc, &HashSet::new());
            let full = t.elapsed();
            let t = Instant::now();
            let _ = drm_files(&c.proc, &pids);
            (full, t.elapsed(), files.len(), c.files.len())
        });
        for (m, v) in p.metrics.iter().zip(&values) {
            eprintln!("{} = {:?} {} ({})", m.id, v, m.unit, m.label);
        }
        for u in &p.unavailable {
            eprintln!("unavailable: {}: {}", u.label, u.reason);
        }
        eprintln!("built in {built:?}; sample mean {:?}, slowest {slowest:?} (includes searches); search {searched:?} (full, new processes only, DRM files, clients)", total / rounds);
    }
}
