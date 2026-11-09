//! NPU telemetry through DXCore's adapter state queries (dxcore_interface.h, Windows SDK 10.0.26100):
//! each engine's cumulative running time, from which utilisation follows, and the memory the NPU has
//! committed. The driver says which queries it supports; a clock or temperature the driver declines
//! is listed as unavailable with that answer, never filled in. Read only; no administrator rights.
//!
//! The same running-time counters, read per process, tell whether a given program (Ollama) used the
//! NPU during a recording, and how long the NPU worked during an NPU benchmark.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;
use std::time::Instant;
use windows::Win32::Foundation::LUID;
use windows::Win32::Graphics::DXCore::*;
use windows::core::{GUID, HRESULT, Interface};

/* ---------- dxcore_interface.h items newer than the windows crate's bindings ---------- */

const PROP_PHYSICAL_ADAPTER_COUNT: u32 = 15;
const PROP_ENGINE_COUNT: u32 = 16;
const PROP_ENGINE_NAME: u32 = 17;
const STATE_MEMORY_USAGE: u32 = 2;
const STATE_ENGINE_RUNNING_TIME: u32 = 4;
const STATE_ENGINE_RUNNING_TIME_BY_PROCESS: u32 = 5;
const STATE_TEMPERATURE: u32 = 6;
const STATE_ENGINE_FREQUENCY: u32 = 9;
const MEMORY_DEDICATED: u32 = 0;
const MEMORY_SHARED: u32 = 1;
const IID_ADAPTER1: GUID = GUID::from_u128(0xa0783366_cfa3_43be_9d79_55b2da97c63c);

/// DXCoreEngineQueryInput.
#[repr(C)]
struct EngineQuery {
    physical_adapter: u32,
    engine: u32,
    process_id: u32,
}

/// DXCoreEngineQueryOutput.
#[repr(C)]
#[derive(Default)]
struct EngineTime {
    running_us: u64,
    process_query_succeeded: bool,
}

/// DXCoreAdapterEngineIndex.
#[repr(C)]
struct EngineIndex {
    physical_adapter: u32,
    engine: u32,
}

/// DXCoreFrequencyQueryOutput.
#[repr(C)]
#[derive(Default)]
struct Frequency {
    hz: u64,
    max_hz: u64,
    max_overclocked_hz: u64,
}

/// DXCoreMemoryQueryInput and DXCoreMemoryUsage.
#[repr(C)]
struct MemoryQuery {
    physical_adapter: u32,
    memory_type: u32,
}

#[repr(C)]
#[derive(Default)]
struct MemoryUsage {
    committed: u64,
    resident: u64,
}

/// DXCoreEngineNamePropertyInput and its output.
#[repr(C)]
struct EngineNameInput {
    index: EngineIndex,
    length: u32,
    name: *mut u16,
}

#[repr(C)]
#[derive(Default)]
struct EngineNameOutput {
    length: u32,
}

/// IDXCoreAdapter1 adds one method after IDXCoreAdapter's.
#[repr(C)]
struct Adapter1Vtbl {
    base: IDXCoreAdapter_Vtbl,
    get_property_with_input: unsafe extern "system" fn(*mut core::ffi::c_void, u32, usize, *const core::ffi::c_void, usize, *mut core::ffi::c_void) -> HRESULT,
}

/// "luid_0x00000000_0x0000fd7a" -> the LUID.
pub fn parse_luid_key(key: &str) -> Option<LUID> {
    let rest = key.strip_prefix("luid_0x")?;
    let (high, low) = rest.split_once("_0x")?;
    Some(LUID { HighPart: u32::from_str_radix(high, 16).ok()? as i32, LowPart: u32::from_str_radix(low.get(..8)?, 16).ok()? })
}

pub fn adapter(luid_key: &str) -> Option<IDXCoreAdapter> {
    let luid = parse_luid_key(luid_key)?;
    let factory: IDXCoreAdapterFactory = unsafe { DXCoreCreateAdapterFactory() }.ok()?;
    unsafe { factory.GetAdapterByLuid(&luid) }.ok()
}

fn query<I, O: Default>(a: &IDXCoreAdapter, state: u32, input: &I) -> Option<O> {
    let mut out = O::default();
    unsafe { a.QueryState(DXCoreAdapterState(state), std::mem::size_of::<I>(), Some(input as *const I as *const _), std::mem::size_of::<O>(), &mut out as *mut O as *mut _) }.ok()?;
    Some(out)
}

/// An engine's name and index on a physical adapter.
#[derive(Clone, Debug)]
pub struct Engine {
    pub physical: u32,
    pub index: u32,
    pub name: String,
}

/// Every engine of the adapter, named by the driver ("Compute"). Empty if the OS lacks the query.
pub fn engines(a: &IDXCoreAdapter) -> Vec<Engine> {
    let mut raw: *mut core::ffi::c_void = std::ptr::null_mut();
    if unsafe { a.query(&IID_ADAPTER1, &mut raw) }.is_err() || raw.is_null() {
        return Vec::new();
    }
    // Owns the reference QueryInterface added.
    let a1 = unsafe { windows::core::IUnknown::from_raw(raw) };
    let vt = unsafe { &**(raw as *mut *const Adapter1Vtbl) };
    let physical = {
        let mut n = 0u32;
        let p = DXCoreAdapterProperty(PROP_PHYSICAL_ADAPTER_COUNT);
        if unsafe { a.IsPropertySupported(p) } && unsafe { a.GetProperty(p, 4, &mut n as *mut u32 as *mut _) }.is_ok() { n.max(1) } else { 1 }
    };
    let mut out = Vec::new();
    for phys in 0..physical {
        let mut count = 0u32;
        let hr = unsafe { (vt.get_property_with_input)(a1.as_raw(), PROP_ENGINE_COUNT, 4, &phys as *const u32 as *const _, 4, &mut count as *mut u32 as *mut _) };
        if hr.is_err() {
            continue;
        }
        for e in 0..count {
            let mut buf = [0u16; 128];
            let input = EngineNameInput { index: EngineIndex { physical_adapter: phys, engine: e }, length: buf.len() as u32, name: buf.as_mut_ptr() };
            let mut output = EngineNameOutput::default();
            let hr = unsafe {
                (vt.get_property_with_input)(
                    a1.as_raw(),
                    PROP_ENGINE_NAME,
                    std::mem::size_of::<EngineNameInput>(),
                    &input as *const _ as *const _,
                    std::mem::size_of::<EngineNameOutput>(),
                    &mut output as *mut _ as *mut _,
                )
            };
            let end = buf.iter().position(|&c| c == 0).unwrap_or(0);
            let name = if hr.is_ok() && end > 0 { String::from_utf16_lossy(&buf[..end]) } else { format!("engine {e}") };
            out.push(Engine { physical: phys, index: e, name });
        }
    }
    out
}

/// Cumulative running time of one engine, all processes (µs).
pub fn engine_running_us(a: &IDXCoreAdapter, e: &Engine) -> Option<u64> {
    let t: EngineTime = query(a, STATE_ENGINE_RUNNING_TIME, &EngineQuery { physical_adapter: e.physical, engine: e.index, process_id: 0 })?;
    Some(t.running_us)
}

/// Cumulative running time of all engines of the adapter (µs): how long the NPU has worked since
/// the driver started.
pub fn busy_us(luid_key: &str) -> Option<u64> {
    let a = adapter(luid_key)?;
    let es = engines(&a);
    if es.is_empty() {
        return None;
    }
    es.iter().map(|e| engine_running_us(&a, e)).sum()
}

/// Cumulative running time that one process's work took on the adapter's engines (µs). Zero for a
/// process that never submitted work; None when the query is unsupported.
pub fn busy_us_for_process(luid_key: &str, pid: u32) -> Option<u64> {
    let a = adapter(luid_key)?;
    let es = engines(&a);
    if es.is_empty() || !unsafe { a.IsQueryStateSupported(DXCoreAdapterState(STATE_ENGINE_RUNNING_TIME_BY_PROCESS)) } {
        return None;
    }
    let mut total = 0u64;
    for e in &es {
        let t: EngineTime = query(&a, STATE_ENGINE_RUNNING_TIME_BY_PROCESS, &EngineQuery { physical_adapter: e.physical, engine: e.index, process_id: pid })?;
        // "Not succeeded" means the process has no context on the adapter: it never used it.
        if t.process_query_succeeded {
            total += t.running_us;
        }
    }
    Some(total)
}

fn metric(metrics: &mut Vec<MetricInfo>, id: String, label: String, group: &str, unit: &str, source: String, note: Option<&str>) -> usize {
    metrics.push(MetricInfo { id, label, group: group.into(), unit: unit.into(), source, note: note.map(Into::into) });
    metrics.len() - 1
}

struct Npu {
    adapter: IDXCoreAdapter,
    engines: Vec<Engine>,
    /// Running time (µs) of each engine at the last sample, and when it was read.
    last: Vec<Option<u64>>,
    last_at: Option<Instant>,
    util: usize,
    per_engine: Vec<usize>,
    shared: Option<usize>,
    dedicated: Option<usize>,
    clock: Option<(usize, usize)>,
}

pub struct DxcoreNpuProvider {
    npus: Vec<Npu>,
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

// DXCore adapters are free-threaded COM objects; the provider is used by the sampler thread only.
unsafe impl Send for DxcoreNpuProvider {}

impl DxcoreNpuProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        let mut p = DxcoreNpuProvider { npus: Vec::new(), metrics: Vec::new(), unavailable: Vec::new() };
        let package_has_npu_domain = super::pdh::instance_names(r"\Energy Meter(*)\Power").iter().any(|n| n.contains("npu"));
        for n in hw.npus.iter().filter(|n| n.kind == "npu") {
            let Some(luid) = n.luid.clone() else {
                p.unavailable.push(UnavailableMetric {
                    label: format!("{} activity and memory", n.name),
                    group: "npu".into(),
                    source: "DXCore".into(),
                    reason: format!("Windows lists no DXCore adapter for this NPU, so it has no live counters: {}", n.status_detail),
                });
                continue;
            };
            let Some(a) = adapter(&luid) else { continue };
            let es = engines(&a);
            let running = unsafe { a.IsQueryStateSupported(DXCoreAdapterState(STATE_ENGINE_RUNNING_TIME)) };
            if es.is_empty() || !running {
                p.unavailable.push(UnavailableMetric {
                    label: format!("{} utilisation", n.name),
                    group: "npu".into(),
                    source: "DXCore QueryState AdapterEngineRunningTimeMicroseconds".into(),
                    reason: "This Windows build or driver does not report NPU engine running time.".into(),
                });
                continue;
            }
            let names: Vec<String> = es.iter().map(|e| format!("'{}'", e.name)).collect();
            let util = metric(
                &mut p.metrics,
                format!("npu.{luid}.util"),
                format!("{} busy", n.name),
                "npu",
                "%",
                format!("DXCore QueryState AdapterEngineRunningTimeMicroseconds, engine {}", names.join(", ")),
                Some("Share of time the NPU's busiest engine was running work, from the driver's running-time counter; not how much of its peak throughput is used."),
            );
            let per_engine = if es.len() > 1 {
                es.iter()
                    .map(|e| metric(&mut p.metrics, format!("npu.{luid}.{}", e.name.to_lowercase().replace(' ', "")), format!("{} {}", n.name, e.name), "npu", "%", "DXCore engine running time".into(), None))
                    .collect()
            } else {
                Vec::new()
            };
            let mem = |kind: u32| query::<MemoryQuery, MemoryUsage>(&a, STATE_MEMORY_USAGE, &MemoryQuery { physical_adapter: 0, memory_type: kind }).is_some();
            let shared = mem(MEMORY_SHARED).then(|| {
                metric(
                    &mut p.metrics,
                    format!("npu.{luid}.mem.shared"),
                    format!("{} shared memory in use", n.name),
                    "npu-memory",
                    "GB",
                    "DXCore QueryState AdapterMemoryUsageBytes, shared, committed".into(),
                    Some("System RAM the NPU's driver has committed for its work: models' weights and buffers."),
                )
            });
            let dedicated = (n.dedicated_memory_bytes.unwrap_or(0) > 0 && mem(MEMORY_DEDICATED)).then(|| {
                metric(&mut p.metrics, format!("npu.{luid}.mem.dedicated"), format!("{} dedicated memory in use", n.name), "npu-memory", "GB", "DXCore QueryState AdapterMemoryUsageBytes, dedicated, committed".into(), None)
            });
            let clock = if unsafe { a.IsQueryStateSupported(DXCoreAdapterState(STATE_ENGINE_FREQUENCY)) } {
                Some((metric(&mut p.metrics, format!("npu.{luid}.clock"), format!("{} clock", n.name), "npu", "MHz", format!("DXCore QueryState AdapterEngineFrequencyHertz, engine '{}'", es[0].name), None), 0))
            } else {
                p.unavailable.push(UnavailableMetric {
                    label: format!("{} clock", n.name),
                    group: "npu".into(),
                    source: "DXCore QueryState AdapterEngineFrequencyHertz".into(),
                    reason: "The NPU's driver does not support DXCore's engine frequency query.".into(),
                });
                None
            };
            p.unavailable.push(UnavailableMetric {
                label: format!("{} temperature", n.name),
                group: "npu".into(),
                source: "DXCore QueryState AdapterTemperatureCelsius".into(),
                reason: if unsafe { a.IsQueryStateSupported(DXCoreAdapterState(STATE_TEMPERATURE)) } {
                    "The driver supports DXCore's temperature query, but Microsoft does not document the value's format, so it is not read.".into()
                } else {
                    "The NPU's driver does not support DXCore's temperature query.".into()
                },
            });
            if !package_has_npu_domain {
                p.unavailable.push(UnavailableMetric {
                    label: format!("{} power", n.name),
                    group: "npu".into(),
                    source: r"DXCore; PDH \Energy Meter".into(),
                    reason: "DXCore has no power query and Windows' Energy Meter reports no NPU domain on this PC. An integrated NPU's power is part of the CPU package power.".into(),
                });
            }
            p.npus.push(Npu { last: vec![None; es.len()], adapter: a, engines: es, last_at: None, util, per_engine, shared, dedicated, clock });
        }
        p
    }
}

impl Provider for DxcoreNpuProvider {
    fn name(&self) -> &'static str {
        "The NPU counters (DXCore)"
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
        for n in &mut self.npus {
            let now = Instant::now();
            let dt_us = n.last_at.map(|t| now.duration_since(t).as_secs_f64() * 1e6);
            let mut busiest: Option<f64> = None;
            for (k, e) in n.engines.iter().enumerate() {
                let cur = engine_running_us(&n.adapter, e);
                if let (Some(c), Some(p), Some(dt)) = (cur, n.last[k], dt_us)
                    && dt > 0.0
                    && c >= p
                {
                    let pct = (100.0 * (c - p) as f64 / dt).min(100.0);
                    busiest = Some(busiest.map_or(pct, |b| b.max(pct)));
                    if let Some(m) = n.per_engine.get(k) {
                        out[base + m] = Some(pct);
                    }
                }
                n.last[k] = cur;
            }
            n.last_at = Some(now);
            out[base + n.util] = busiest;
            for (slot, kind) in [(n.shared, MEMORY_SHARED), (n.dedicated, MEMORY_DEDICATED)] {
                if let Some(m) = slot
                    && let Some(u) = query::<MemoryQuery, MemoryUsage>(&n.adapter, STATE_MEMORY_USAGE, &MemoryQuery { physical_adapter: 0, memory_type: kind })
                {
                    out[base + m] = Some(u.committed as f64 / 1e9);
                }
            }
            if let Some((m, e)) = n.clock
                && let Some(f) = query::<EngineIndex, Frequency>(&n.adapter, STATE_ENGINE_FREQUENCY, &EngineIndex { physical_adapter: n.engines[e].physical, engine: n.engines[e].index })
                && f.hz > 0
            {
                out[base + m] = Some(f.hz as f64 / 1e6);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn luid_keys_round_trip() {
        let l = parse_luid_key("luid_0x00000000_0x0000fd7a").unwrap();
        assert_eq!((l.HighPart, l.LowPart), (0, 0xfd7a));
        assert_eq!(crate::hardware::luid_key(l.HighPart, l.LowPart), "luid_0x00000000_0x0000fd7a");
        assert!(parse_luid_key("luid_0x0000").is_none());
    }

    #[test]
    fn layouts_match_dxcore_interface_h() {
        assert_eq!(std::mem::size_of::<EngineQuery>(), 12);
        assert_eq!(std::mem::size_of::<EngineTime>(), 16);
        assert_eq!(std::mem::size_of::<EngineIndex>(), 8);
        assert_eq!(std::mem::size_of::<Frequency>(), 24);
        assert_eq!(std::mem::size_of::<MemoryUsage>(), 16);
        assert_eq!(std::mem::size_of::<EngineNameInput>(), 24);
    }

    #[test]
    fn reads_npu_counters_on_this_machine() {
        let hw = crate::hardware::discover();
        let mut p = DxcoreNpuProvider::new(&hw);
        let mut v = Vec::new();
        p.sample(&mut v);
        std::thread::sleep(std::time::Duration::from_millis(200));
        v.clear();
        p.sample(&mut v);
        // Without an NPU there are no metrics; with one, utilisation has a value in [0, 100].
        for (m, x) in p.metrics().iter().zip(&v) {
            if m.id.ends_with(".util") {
                let x = x.expect("utilisation after two samples");
                assert!((0.0..=100.0).contains(&x), "{x}");
            }
        }
        for n in hw.npus.iter().filter(|n| n.luid.is_some() && n.kind == "npu") {
            assert!(busy_us(n.luid.as_ref().unwrap()).is_some());
            // This test process never used the NPU.
            assert_eq!(busy_us_for_process(n.luid.as_ref().unwrap(), std::process::id()), Some(0));
        }
    }
}
