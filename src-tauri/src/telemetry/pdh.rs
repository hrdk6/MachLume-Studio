//! Windows performance counters (PDH). Every counter here can be read by a normal user; the set was
//! checked on the development PC (DESKTOP_ARCHITECTURE.md §4). Counters are added by their English
//! names (PdhAddEnglishCounterW), so the app works on any Windows display language.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;
use std::collections::BTreeMap;
use windows::Win32::System::Performance::*;
use windows::core::HSTRING;

/// PDH_CSTATUS_VALID_DATA and PDH_CSTATUS_NEW_DATA: the value is usable.
fn status_ok(s: u32) -> bool {
    s == 0 || s == 1
}

/// How one PDH counter turns into catalogue metrics.
enum Map {
    /// A single instance: one metric, value × scale + offset.
    Single { metric: usize, scale: f64, offset: f64 },
    /// A wildcard counter: each instance name maps to a metric (or is ignored); several instances
    /// mapping to one metric are combined.
    Many { route: Vec<(String, usize)>, combine: Combine, scale: f64, offset: f64 },
}

#[derive(Clone, Copy)]
enum Combine {
    Sum,
    /// Sum, capped at a maximum (engine utilisation summed over processes cannot exceed 100%).
    SumCap(f64),
}

struct Counter {
    handle: PDH_HCOUNTER,
    map: Map,
}

pub struct PdhProvider {
    query: PDH_HQUERY,
    counters: Vec<Counter>,
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
    /// Derived metrics computed from others after each collection.
    derived: Vec<Derived>,
}

enum Derived {
    /// effective GHz = base MHz × % performance / 100 / 1000 (what Task Manager calls "Speed").
    EffectiveFreq { base: usize, perf: usize, out: usize },
    /// percent used = 100 × (1 − available / total).
    MemUsedPct { available_gb: usize, total_gb: f64, out: usize },
    /// The busiest engine of one GPU (Task Manager's "GPU" figure).
    MaxOf { inputs: Vec<usize>, out: usize },
    /// Utility counters are scaled by turbo frequency and can exceed 100%; Task Manager caps them.
    Cap { metric: usize, max: f64 },
}

unsafe impl Send for PdhProvider {}

impl Drop for PdhProvider {
    fn drop(&mut self) {
        unsafe {
            PdhCloseQuery(self.query);
        }
    }
}

fn add(query: PDH_HQUERY, path: &str) -> Option<PDH_HCOUNTER> {
    let mut h = PDH_HCOUNTER::default();
    let status = unsafe { PdhAddEnglishCounterW(query, &HSTRING::from(path), 0, &mut h) };
    if status == 0 { Some(h) } else { None }
}

/// Instance names of a wildcard counter, read with a temporary query. Two collections 100 ms apart, so
/// rate counters (whose first collection has no value) report their instances too.
pub fn instance_names(path: &str) -> Vec<String> {
    let mut q = PDH_HQUERY::default();
    if unsafe { PdhOpenQueryW(windows::core::PCWSTR::null(), 0, &mut q) } != 0 {
        return Vec::new();
    }
    let names = match add(q, path) {
        Some(h) => {
            unsafe {
                PdhCollectQueryData(q);
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
            unsafe {
                PdhCollectQueryData(q);
            }
            array(h).into_iter().map(|(n, _)| n).collect()
        }
        None => Vec::new(),
    };
    unsafe {
        PdhCloseQuery(q);
    }
    names
}

/// Instance names and values of a wildcard counter; empty when nothing is valid yet.
fn array(h: PDH_HCOUNTER) -> Vec<(String, f64)> {
    let mut size: u32 = 0;
    let mut count: u32 = 0;
    let status = unsafe { PdhGetFormattedCounterArrayW(h, PDH_FMT_DOUBLE, &mut size, &mut count, None) };
    if status != PDH_MORE_DATA || size == 0 {
        return Vec::new();
    }
    let mut buf = vec![0u64; (size as usize).div_ceil(8)];
    let items = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
    let status = unsafe { PdhGetFormattedCounterArrayW(h, PDH_FMT_DOUBLE, &mut size, &mut count, Some(items)) };
    if status != 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count as usize {
        let item = unsafe { &*items.add(i) };
        if !status_ok(item.FmtValue.CStatus) {
            continue;
        }
        let name = unsafe { item.szName.to_string() }.unwrap_or_default().to_lowercase();
        out.push((name, unsafe { item.FmtValue.Anonymous.doubleValue }));
    }
    out
}

fn single(h: PDH_HCOUNTER) -> Option<f64> {
    let mut v = PDH_FMT_COUNTERVALUE::default();
    let status = unsafe { PdhGetFormattedCounterValue(h, PDH_FMT_DOUBLE, None, &mut v) };
    if status == 0 && status_ok(v.CStatus) { Some(unsafe { v.Anonymous.doubleValue }) } else { None }
}

struct Builder {
    query: PDH_HQUERY,
    counters: Vec<Counter>,
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

impl Builder {
    fn metric(&mut self, id: &str, label: &str, group: &str, unit: &str, source: &str, note: Option<&str>) -> usize {
        self.metrics.push(MetricInfo {
            id: id.into(),
            label: label.into(),
            group: group.into(),
            unit: unit.into(),
            source: source.into(),
            note: note.map(Into::into),
        });
        self.metrics.len() - 1
    }

    fn missing(&mut self, label: &str, group: &str, source: &str, reason: &str) {
        self.unavailable.push(UnavailableMetric { label: label.into(), group: group.into(), source: source.into(), reason: reason.into() });
    }

    /// One counter, one metric.
    #[allow(clippy::too_many_arguments)]
    fn single(&mut self, path: &str, id: &str, label: &str, group: &str, unit: &str, scale: f64, note: Option<&str>) -> Option<usize> {
        match add(self.query, path) {
            Some(handle) => {
                let metric = self.metric(id, label, group, unit, &format!("PDH {path}"), note);
                self.counters.push(Counter { handle, map: Map::Single { metric, scale, offset: 0.0 } });
                Some(metric)
            }
            None => {
                self.missing(label, group, &format!("PDH {path}"), "The counter does not exist on this PC.");
                None
            }
        }
    }
}

impl PdhProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        let mut query = PDH_HQUERY::default();
        let status = unsafe { PdhOpenQueryW(windows::core::PCWSTR::null(), 0, &mut query) };
        let mut b = Builder { query, counters: Vec::new(), metrics: Vec::new(), unavailable: Vec::new() };
        let mut derived = Vec::new();
        if status != 0 {
            b.missing("All Windows performance counters", "cpu", "PdhOpenQueryW", &format!("PDH could not open a query (status 0x{status:08x})."));
            return PdhProvider { query, counters: b.counters, metrics: b.metrics, unavailable: b.unavailable, derived };
        }

        /* ---------- CPU ---------- */
        let util = b.single(
            r"\Processor Information(_Total)\% Processor Utility",
            "cpu.util",
            "CPU utilisation",
            "cpu",
            "%",
            1.0,
            Some("Frequency-aware utility, the figure Task Manager shows (capped at 100%)."),
        );
        if let Some(metric) = util {
            derived.push(Derived::Cap { metric, max: 100.0 });
        }
        let base = b.single(r"\Processor Information(_Total)\Processor Frequency", "cpu.base_freq", "CPU base frequency", "cpu", "MHz", 1.0, Some("Nominal frequency, not the current clock."));
        let perf = b.single(
            r"\Processor Information(_Total)\% Processor Performance",
            "cpu.perf",
            "CPU performance vs base",
            "cpu",
            "%",
            1.0,
            Some("Average clock relative to the base frequency; above 100% means turbo."),
        );
        if let (Some(base), Some(perf)) = (base, perf) {
            let out = b.metric(
                "cpu.freq",
                "CPU effective frequency",
                "cpu",
                "GHz",
                r"PDH Processor Frequency × % Processor Performance (_Total)",
                Some("Average over all cores and the interval, as Task Manager's Speed."),
            );
            derived.push(Derived::EffectiveFreq { base, perf, out });
        }
        // Per logical processor: instances "group,number", as discovery listed them (a CPU with more than
        // 64 logical processors spans several groups); "_Total" and "g,_Total" are skipped.
        let per_core = r"\Processor Information(*)\% Processor Utility";
        if let Some(handle) = add(query, per_core) {
            let ids = if hw.cpu.logical_ids.is_empty() { (0..hw.cpu.logical_processors.max(1)).map(|i| format!("0,{i}")).collect() } else { hw.cpu.logical_ids.clone() };
            let mut route = Vec::new();
            for (i, id) in ids.into_iter().enumerate() {
                let m = b.metric(&format!("core.{i}"), &format!("Logical processor {i}"), "core", "%", &format!("PDH {per_core}"), None);
                route.push((id, m));
            }
            b.counters.push(Counter { handle, map: Map::Many { route, combine: Combine::SumCap(100.0), scale: 1.0, offset: 0.0 } });
        }

        /* ---------- Memory ---------- */
        let total_gb = hw.memory.total_bytes as f64 / 1e9;
        let avail = b.single(r"\Memory\Available MBytes", "mem.available", "Memory available", "memory", "GB", 1.048576e-3, None);
        if let Some(available_gb) = avail {
            let out = b.metric("mem.used_pct", "Memory in use", "memory", "%", r"PDH \Memory\Available MBytes and total RAM", None);
            derived.push(Derived::MemUsedPct { available_gb, total_gb, out });
        }
        b.single(r"\Memory\Committed Bytes", "mem.committed", "Memory committed", "memory", "GB", 1e-9, Some("Virtual memory promised to programs, backed by RAM or the page file."));
        b.single(
            r"\Memory\Pages/sec",
            "mem.hard_faults",
            "Hard page faults",
            "memory",
            "pages/s",
            1.0,
            Some("Pages read from or written to disk to resolve faults: the memory-pressure signal."),
        );

        /* ---------- Power (Intel/AMD RAPL through Windows' Energy Meter, and the platform meter) ---------- */
        let energy = r"\Energy Meter(*)\Power";
        if let Some(handle) = add(query, energy) {
            let mut route = Vec::new();
            for (inst, id, label, note) in [
                ("rapl_package0_pkg", "power.package", "CPU package power", "Whole processor package: cores, integrated GPU, uncore."),
                ("rapl_package0_pp0", "power.cores", "CPU core power", "The CPU cores (RAPL power plane 0)."),
                ("rapl_package0_pp1", "power.igpu", "Integrated GPU power", "The integrated graphics (RAPL power plane 1)."),
                ("rapl_package0_dram", "power.dram", "DRAM power", "Reads 0 on processors that do not report this domain."),
            ] {
                let m = b.metric(id, label, "power", "W", &format!("PDH {energy} instance {inst}"), Some(note));
                route.push((inst.to_string(), m));
            }
            b.counters.push(Counter { handle, map: Map::Many { route, combine: Combine::Sum, scale: 1e-3, offset: 0.0 } });
        } else {
            b.missing("CPU package power", "power", &format!("PDH {energy}"), "This PC does not expose RAPL energy through Windows.");
        }
        b.single(
            r"\Power Meter(_Total)\Power",
            "power.platform",
            "Platform power meter",
            "power",
            "W",
            1e-3,
            Some("A firmware meter (often the battery's discharge rate); what it covers is not documented, and it reads 0 when it has no data."),
        );

        /* ---------- Thermal (ACPI thermal zones; names are firmware-defined, like "\_tz.tz00") ---------- */
        let zones = instance_names(r"\Thermal Zone Information(*)\High Precision Temperature");
        for (counter, suffix, label, unit, scale, offset, note) in [
            ("High Precision Temperature", "temp", "temperature", "°C", 0.1, -273.15, "ACPI thermal zone: a firmware-chosen sensor, not the CPU die temperature."),
            ("% Passive Limit", "passive", "passive cooling limit", "%", 1.0, 0.0, "100% = no limit; lower values mean the firmware is throttling to cool down."),
            ("Throttle Reasons", "throttle", "throttle reasons", "flags", 1.0, 0.0, "Non-zero means the zone is currently throttling."),
        ] {
            if zones.is_empty() {
                break;
            }
            let path = format!(r"\Thermal Zone Information(*)\{counter}");
            if let Some(handle) = add(query, &path) {
                let mut route = Vec::new();
                for z in &zones {
                    let short = z.rsplit('.').next().unwrap_or(z).to_string();
                    let m = b.metric(
                        &format!("thermal.{short}.{suffix}"),
                        &format!("Thermal zone {short} {label}"),
                        "thermal",
                        unit,
                        &format!("PDH {}", path.replace("(*)", &format!("({z})"))),
                        Some(note),
                    );
                    route.push((z.clone(), m));
                }
                b.counters.push(Counter { handle, map: Map::Many { route, combine: Combine::Sum, scale, offset } });
            }
        }
        if zones.is_empty() {
            b.missing("Temperature", "thermal", r"PDH \Thermal Zone Information", "This PC's firmware exposes no ACPI thermal zones.");
        }

        /* ---------- GPU (WDDM counters: every vendor, the source Task Manager uses) ---------- */
        let gpus: Vec<_> = hw.gpus.iter().filter(|g| !g.software).collect();
        let engine_path = r"\GPU Engine(*)\Utilization Percentage";
        // Engine types differ between GPUs (not every GPU has a video encoder), so read them from the
        // counter's instances. "gsc" (the graphics security controller) is not a workload engine.
        let present: std::collections::BTreeSet<String> = instance_names(engine_path).iter().filter_map(|n| gpu_engine_key(n)).collect();
        let order = ["3d", "compute", "copy", "videodecode", "videoencode", "videoprocessing"];
        let mut engine_route = Vec::new();
        for g in &gpus {
            let mut inputs = Vec::new();
            let prefix = format!("{}|", g.luid);
            let mut engines: Vec<String> = present.iter().filter_map(|k| k.strip_prefix(&prefix).map(str::to_string)).filter(|e| !e.is_empty() && e != "gsc").collect();
            engines.sort_by_key(|e| order.iter().position(|o| o == e).unwrap_or(order.len()));
            for e in &engines {
                let m = b.metric(
                    &format!("gpu.{}.{e}", g.luid),
                    &format!("{} {e}", g.name),
                    "gpu",
                    "%",
                    &format!("PDH {engine_path}, summed over processes"),
                    Some("Share of time the engine was busy, the figure Task Manager shows; not a measure of how much of the GPU's throughput is used."),
                );
                engine_route.push((format!("{}|{e}", g.luid), m));
                inputs.push(m);
            }
            let out = b.metric(&format!("gpu.{}.util", g.luid), &format!("{} busiest engine", g.name), "gpu", "%", "Maximum over this GPU's engines", None);
            derived.push(Derived::MaxOf { inputs, out });
        }
        if let Some(handle) = add(query, engine_path) {
            b.counters.push(Counter { handle, map: Map::Many { route: engine_route, combine: Combine::SumCap(100.0), scale: 1.0, offset: 0.0 } });
        }
        for (counter, id, label, note) in [
            ("Dedicated Usage", "dedicated", "dedicated memory in use", "Video memory on the card; integrated GPUs have almost none."),
            ("Shared Usage", "shared", "shared memory in use", "System RAM used by the GPU; integrated GPUs use this."),
        ] {
            let path = format!(r"\GPU Adapter Memory(*)\{counter}");
            if let Some(handle) = add(query, &path) {
                let mut route = Vec::new();
                for g in &gpus {
                    let m = b.metric(&format!("gpu.{}.mem.{id}", g.luid), &format!("{} {label}", g.name), "gpu-memory", "GB", &format!("PDH {path}"), Some(note));
                    route.push((g.luid.clone(), m));
                }
                b.counters.push(Counter { handle, map: Map::Many { route, combine: Combine::Sum, scale: 1e-9, offset: 0.0 } });
            }
        }
        // GPU clock, temperature and power come from the vendor library instead (igcl.rs).

        /* ---------- Disk and network ---------- */
        b.single(r"\PhysicalDisk(_Total)\Disk Read Bytes/sec", "disk.read", "Disk read", "disk", "MB/s", 1e-6, None);
        b.single(r"\PhysicalDisk(_Total)\Disk Write Bytes/sec", "disk.write", "Disk write", "disk", "MB/s", 1e-6, None);
        // Network: all interfaces summed.
        for (counter, id, label) in [("Bytes Received/sec", "net.rx", "Network received"), ("Bytes Sent/sec", "net.tx", "Network sent")] {
            let path = format!(r"\Network Interface(*)\{counter}");
            if let Some(handle) = add(query, &path) {
                let m = b.metric(id, label, "network", "MB/s", &format!("PDH {path}, all interfaces"), None);
                b.counters.push(Counter { handle, map: Map::Many { route: vec![("*".into(), m)], combine: Combine::Sum, scale: 1e-6, offset: 0.0 } });
            }
        }

        b.missing("DRAM bandwidth (live)", "memory", "Uncore performance counters", "Needs a kernel driver, which MachLume Studio does not install. Benchmarks measure it instead.");
        b.missing("CPU die temperature and fan speed", "thermal", "Embedded controller / MSRs", "Needs a kernel driver, which MachLume Studio does not install.");

        PdhProvider { query, counters: b.counters, metrics: b.metrics, unavailable: b.unavailable, derived }
    }

}

/// GPU engine instances look like "pid_1234_luid_0x00000000_0x0000f8ad_phys_0_eng_0_engtype_compute":
/// route them by "<luid>|<engine type>".
fn gpu_engine_key(instance: &str) -> Option<String> {
    let l = instance.find("luid_")?;
    let luid = instance.get(l..l + 26)?;
    let e = instance.rfind("engtype_")?;
    Some(format!("{luid}|{}", &instance[e + 8..]))
}

/// GPU adapter memory instances look like "luid_0x00000000_0x0000f8ad_phys_0".
fn gpu_memory_key(instance: &str) -> Option<String> {
    let l = instance.find("luid_")?;
    instance.get(l..l + 26).map(str::to_string)
}

impl Provider for PdhProvider {
    fn name(&self) -> &'static str {
        "Windows performance counters"
    }

    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }

    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }

    fn sample(&mut self, out: &mut Vec<Option<f64>>) {
        let base = out.len();
        out.resize(base + self.metrics.len(), None);
        if unsafe { PdhCollectQueryData(self.query) } != 0 {
            return;
        }
        let mut acc: BTreeMap<usize, f64> = BTreeMap::new();
        for c in &self.counters {
            match &c.map {
                Map::Single { metric, scale, offset } => {
                    if let Some(v) = single(c.handle) {
                        out[base + metric] = Some(v * scale + offset);
                    }
                }
                Map::Many { route, combine, scale, offset } => {
                    if route.is_empty() {
                        continue;
                    }
                    let items = array(c.handle);
                    if items.is_empty() {
                        continue;
                    }
                    let lookup: BTreeMap<&str, usize> = route.iter().map(|(k, m)| (k.as_str(), *m)).collect();
                    let wildcard = lookup.get("*").copied();
                    let mut seen: BTreeMap<usize, f64> = BTreeMap::new();
                    for (name, v) in items {
                        let key = gpu_engine_key(&name).or_else(|| gpu_memory_key(&name)).unwrap_or_else(|| name.clone());
                        let m = lookup.get(key.as_str()).or_else(|| lookup.get(name.as_str())).copied().or(wildcard);
                        // Network and per-core "_total" style instances are aggregates: skip them.
                        if name.contains("_total") {
                            continue;
                        }
                        if let Some(m) = m {
                            *seen.entry(m).or_insert(0.0) += v;
                        }
                    }
                    for (m, v) in seen {
                        let v = match combine {
                            Combine::Sum => v,
                            Combine::SumCap(cap) => v.min(*cap),
                        };
                        acc.insert(m, v * scale + offset);
                    }
                }
            }
        }
        for (m, v) in acc {
            out[base + m] = Some(v);
        }
        for d in &self.derived {
            match d {
                Derived::EffectiveFreq { base: b, perf, out: o } => {
                    if let (Some(bf), Some(p)) = (out[base + b], out[base + perf]) {
                        out[base + o] = Some(bf * p / 100.0 / 1000.0);
                    }
                }
                Derived::MemUsedPct { available_gb, total_gb, out: o } => {
                    if let Some(a) = out[base + available_gb]
                        && *total_gb > 0.0
                    {
                        out[base + o] = Some(100.0 * (1.0 - a / total_gb));
                    }
                }
                Derived::Cap { metric, max } => {
                    if let Some(v) = out[base + metric] {
                        out[base + metric] = Some(v.min(*max));
                    }
                }
                Derived::MaxOf { inputs, out: o } => {
                    let v = inputs.iter().filter_map(|i| out[base + i]).fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.max(x))));
                    out[base + o] = v;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gpu_engine_instances() {
        let k = gpu_engine_key("pid_1234_luid_0x00000000_0x0000f8ad_phys_0_eng_0_engtype_compute");
        assert_eq!(k.as_deref(), Some("luid_0x00000000_0x0000f8ad|compute"));
        let m = gpu_memory_key("luid_0x00000000_0x0000f8ad_phys_0");
        assert_eq!(m.as_deref(), Some("luid_0x00000000_0x0000f8ad"));
        assert_eq!(gpu_engine_key("_total"), None);
    }

    #[test]
    fn reads_counters_on_this_machine() {
        let hw = crate::hardware::discover();
        let mut p = PdhProvider::new(&hw);
        assert!(p.metrics().iter().any(|m| m.id == "cpu.util"));
        let mut v = Vec::new();
        p.sample(&mut v);
        std::thread::sleep(std::time::Duration::from_millis(300));
        v.clear();
        p.sample(&mut v);
        let get = |id: &str| p.metrics().iter().position(|m| m.id == id).and_then(|i| v[i]);
        let util = get("cpu.util").expect("cpu.util has a value after two collections");
        assert!((0.0..=100.0).contains(&util));
        let avail = get("mem.available").expect("memory available");
        assert!(avail > 0.0 && avail < hw.memory.total_bytes as f64 / 1e9 + 0.5);
    }
}
