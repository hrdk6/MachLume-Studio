//! Live telemetry: a catalogue of metrics this PC can supply, and a sampler thread that reads them
//! on one clock. Every metric names its source and unit; metrics this PC cannot supply are listed
//! with the reason instead of being filled in.

#[cfg(windows)]
pub mod dxcore;
#[cfg(windows)]
pub mod igcl;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
pub mod linux_gpu;
#[cfg(target_os = "linux")]
pub mod linux_npu;
#[cfg(windows)]
pub mod pdh;

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MetricInfo {
    /// Stable id, for example "cpu.util", "power.package", "gpu.luid_0x00000000_0x0000f8ad.compute".
    pub id: String,
    pub label: String,
    /// cpu, core, memory, power, thermal, gpu, gpu-memory, gpu-sensor, npu, npu-memory, disk, network, app.
    pub group: String,
    pub unit: String,
    /// Where the value comes from, specific enough to check by hand (for example the PDH counter path).
    pub source: String,
    /// What the value does and does not mean (for example "ACPI zone, not the CPU die").
    pub note: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableMetric {
    pub label: String,
    pub group: String,
    pub source: String,
    pub reason: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub metrics: Vec<MetricInfo>,
    pub unavailable: Vec<UnavailableMetric>,
    pub interval_ms: u64,
    /// Collection is paused (from the Live monitor): no samples are taken until it resumes.
    pub paused: bool,
    /// Sources that stopped after an internal error. Their metrics read as missing from then on,
    /// and the other sources go on.
    pub errors: Vec<String>,
}

/// One reading of every metric in the catalogue, in catalogue order. `None` means no valid value this
/// time (a rate counter's first collection, or the source returned an error).
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub seq: u64,
    /// Milliseconds since the collector started, on a monotonic clock shared with workload events.
    pub t_ms: f64,
    /// Wall-clock time, Unix milliseconds.
    pub wall_ms: f64,
    pub values: Vec<Option<f64>>,
    /// Time the collector spent producing this sample (µs, high-resolution clock): an upper bound on
    /// its CPU cost, so the overhead of observing is visible.
    pub collector_us: f64,
}

/// A source of metrics. Adding a vendor or OS means adding a provider.
pub trait Provider: Send {
    /// What the source is, in words a user can follow ("Windows performance counters").
    fn name(&self) -> &'static str;
    fn metrics(&self) -> &[MetricInfo];
    fn unavailable(&self) -> &[UnavailableMetric];
    /// Collect once and append one value per metric (in `metrics()` order) to `out`.
    fn sample(&mut self, out: &mut Vec<Option<f64>>);
}

pub type Subscriber = Box<dyn Fn(&Sample) -> bool + Send>;

pub struct Collector {
    pub catalog: Catalog,
    pub history: VecDeque<Sample>,
    pub subscribers: Vec<Subscriber>,
    pub interval: Duration,
    pub paused: bool,
    /// Samples taken while a workload is being recorded go here as well.
    pub recording: Option<Vec<Sample>>,
    pub started: Instant,
}

/// Up to an hour at the default 500 ms interval.
pub const HISTORY_LEN: usize = 7200;
pub const DEFAULT_INTERVAL_MS: u64 = 500;
pub const MIN_INTERVAL_MS: u64 = 100;

pub type Shared = Arc<Mutex<Collector>>;

pub fn wall_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1e3).unwrap_or(0.0)
}

impl Collector {
    pub fn now_ms(&self) -> f64 {
        self.started.elapsed().as_secs_f64() * 1e3
    }

    /// The catalogue with the collector's current interval and state.
    pub fn catalog_now(&self) -> Catalog {
        let mut cat = self.catalog.clone();
        cat.interval_ms = self.interval.as_millis() as u64;
        cat.paused = self.paused;
        cat
    }
}

/// Start the sampler thread with every provider this OS has. Returns the shared state.
pub fn start(providers: Vec<Box<dyn Provider>>) -> Shared {
    let mut catalog = Catalog { interval_ms: DEFAULT_INTERVAL_MS, ..Default::default() };
    for p in &providers {
        catalog.metrics.extend_from_slice(p.metrics());
        catalog.unavailable.extend_from_slice(p.unavailable());
    }
    catalog.metrics.push(MetricInfo {
        id: "app.collector".into(),
        label: "Collector time per sample".into(),
        group: "app".into(),
        unit: "ms".into(),
        source: "Wall time of one collection on the sampler thread (the OS's monotonic clock)".into(),
        note: Some("The cost of observing: an upper bound on MachLume Studio's own CPU time per sample.".into()),
    });
    let shared = Arc::new(Mutex::new(Collector {
        catalog,
        history: VecDeque::with_capacity(HISTORY_LEN),
        subscribers: Vec::new(),
        interval: Duration::from_millis(DEFAULT_INTERVAL_MS),
        paused: false,
        recording: None,
        started: Instant::now(),
    }));
    let state = shared.clone();
    std::thread::Builder::new()
        .name("machlume-telemetry".into())
        .spawn(move || sampler(state, providers))
        .expect("telemetry thread");
    shared
}

fn sampler(state: Shared, mut providers: Vec<Box<dyn Provider>>) {
    let mut seq = 0u64;
    let mut next = Instant::now();
    let mut failed = vec![false; providers.len()];
    loop {
        let (interval, paused, started) = {
            let c = crate::lock(&state);
            (c.interval, c.paused, c.started)
        };
        if !paused {
            let t0 = Instant::now();
            let t_ms = started.elapsed().as_secs_f64() * 1e3;
            let wall = wall_ms();
            let mut values = Vec::new();
            let mut errors = Vec::new();
            for (p, failed) in providers.iter_mut().zip(failed.iter_mut()) {
                errors.extend(sample_provider(p.as_mut(), failed, &mut values));
            }
            let cost = t0.elapsed().as_secs_f64() * 1e6;
            values.push(Some(cost / 1e3));
            let sample = Sample { seq, t_ms, wall_ms: wall, values, collector_us: cost };
            seq += 1;
            let mut c = crate::lock(&state);
            c.catalog.errors.extend(errors);
            if c.history.len() == HISTORY_LEN {
                c.history.pop_front();
            }
            c.history.push_back(sample.clone());
            if let Some(rec) = c.recording.as_mut() {
                rec.push(sample.clone());
            }
            // A subscriber returns false once its window is gone; drop it then.
            c.subscribers.retain(|s| s(&sample));
        }
        next += interval;
        let now = Instant::now();
        if next > now {
            std::thread::sleep(next - now);
        } else {
            // Fell behind (the machine is busy): skip ahead instead of bursting.
            next = now;
        }
    }
}

/// Appends one value per metric of `p` to `out`. A source that panics is not read again: its metrics
/// read as missing from then on, the others go on, and the first failure is returned to be shown.
/// A source that gives the wrong number of values has them dropped for that sample, since they
/// would shift every later metric.
fn sample_provider(p: &mut dyn Provider, failed: &mut bool, out: &mut Vec<Option<f64>>) -> Option<String> {
    let n = p.metrics().len();
    let start = out.len();
    if !*failed {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| p.sample(out)));
        if result.is_ok() && out.len() == start + n {
            return None;
        }
        out.truncate(start);
        if let Err(payload) = result {
            *failed = true;
            out.resize(start + n, None);
            return Some(format!(
                "{} stopped after an internal error and is no longer read: {}. Restart MachLume Studio to read it again.",
                p.name(),
                crate::crash::message(payload.as_ref())
            ));
        }
    }
    out.resize(start + n, None);
    None
}

/// The providers available on this OS.
pub fn providers(hw: &crate::hardware::HardwareInfo) -> Vec<Box<dyn Provider>> {
    #[cfg(windows)]
    {
        vec![Box::new(pdh::PdhProvider::new(hw)), Box::new(igcl::IgclProvider::new(hw)), Box::new(dxcore::DxcoreNpuProvider::new(hw))]
    }
    #[cfg(target_os = "linux")]
    {
        vec![Box::new(linux::SysProvider::new(hw)), Box::new(linux_gpu::GpuProvider::new(hw)), Box::new(linux_npu::NpuProvider::new(hw))]
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = hw;
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        metrics: Vec<MetricInfo>,
        panics: bool,
        values: usize,
    }

    impl Provider for Fake {
        fn name(&self) -> &'static str {
            "Fake sensors"
        }
        fn metrics(&self) -> &[MetricInfo] {
            &self.metrics
        }
        fn unavailable(&self) -> &[UnavailableMetric] {
            &[]
        }
        fn sample(&mut self, out: &mut Vec<Option<f64>>) {
            out.push(Some(1.0));
            assert!(!self.panics, "driver returned garbage");
            out.extend(std::iter::repeat_n(Some(2.0), self.values - 1));
        }
    }

    fn fake(panics: bool, values: usize) -> Fake {
        let m = MetricInfo { id: "x".into(), label: "x".into(), group: "cpu".into(), unit: "%".into(), source: "test".into(), note: None };
        Fake { metrics: vec![m.clone(), m], panics, values }
    }

    #[test]
    fn a_source_that_panics_is_dropped_and_the_rest_go_on() {
        let (mut good, mut bad) = (fake(false, 2), fake(true, 2));
        let (mut good_failed, mut bad_failed) = (false, false);
        let mut out = vec![Some(0.0)];
        assert_eq!(sample_provider(&mut good, &mut good_failed, &mut out), None);
        let err = sample_provider(&mut bad, &mut bad_failed, &mut out).unwrap();
        assert!(err.starts_with("Fake sensors stopped after an internal error and is no longer read: driver returned garbage."), "{err}");
        assert_eq!(out, vec![Some(0.0), Some(1.0), Some(2.0), None, None], "the half-written values are replaced by missing ones");
        // Not read again, and not reported again.
        let mut next = Vec::new();
        assert_eq!(sample_provider(&mut bad, &mut bad_failed, &mut next), None);
        assert_eq!(next, vec![None, None]);
    }

    #[test]
    fn a_source_with_the_wrong_count_cannot_shift_the_others() {
        let mut short = fake(false, 1);
        let mut failed = false;
        let mut out = Vec::new();
        assert_eq!(sample_provider(&mut short, &mut failed, &mut out), None);
        assert_eq!(out, vec![None, None]);
        assert!(!failed, "it is read again next time");
    }

    #[test]
    fn the_catalogue_reports_pause_and_interval() {
        let shared = start(Vec::new());
        {
            let mut c = crate::lock(&shared);
            c.paused = true;
            c.interval = Duration::from_millis(250);
        }
        let cat = crate::lock(&shared).catalog_now();
        assert!(cat.paused);
        assert_eq!(cat.interval_ms, 250);
    }
}
