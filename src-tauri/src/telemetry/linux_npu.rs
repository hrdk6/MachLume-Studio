//! NPU telemetry on Linux, from the accelerator driver's sysfs files. Intel's intel_vpu driver
//! reports its NPU's busy time and, on newer kernels, its memory use and clock; AMD's amdxdna driver
//! reports none of them in sysfs. The kernel does not split NPU time by process.
//!
//! Verified with fake sysfs files in the tests below; not yet on a PC with an NPU.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;
use crate::hardware::npu::NpuInfo;
use crate::linux;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The driver's files are read at most this often. intel_vpu's documentation asks that
/// npu_busy_time_us be read no more than about once a second, because each read takes the lock that
/// submitting a job takes; samples in between repeat the last reading.
const READ_PERIOD: Duration = Duration::from_millis(950);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Kind {
    Busy,
    Memory,
    Clock,
}

/// One sysfs file behind one metric.
struct Counter {
    kind: Kind,
    path: PathBuf,
    /// The last busy-time reading (µs) and when it was taken.
    last: Option<(u64, Instant)>,
    value: Option<f64>,
}

impl Counter {
    fn read(&mut self, now: Instant) {
        let raw = linux::read_u64(&self.path);
        self.value = match self.kind {
            Kind::Busy => {
                let v = match (self.last, raw) {
                    (Some(prev), Some(b)) => busy_percent(prev, (b, now)),
                    _ => None,
                };
                self.last = raw.map(|b| (b, now));
                v
            }
            Kind::Memory => raw.map(|b| b as f64 / 1e9),
            Kind::Clock => raw.map(|mhz| mhz as f64),
        };
    }
}

/// The busy share (%) between two readings of a cumulative busy time in µs: the change in busy time
/// over the wall time between the readings, at most 100. `None` when the counter went backwards (the
/// driver was reloaded) or no time passed.
fn busy_percent((b0, t0): (u64, Instant), (b1, t1): (u64, Instant)) -> Option<f64> {
    let wall_us = t1.checked_duration_since(t0)?.as_secs_f64() * 1e6;
    if b1 < b0 || wall_us <= 0.0 {
        return None;
    }
    Some(((b1 - b0) as f64 / wall_us * 100.0).min(100.0))
}

pub struct NpuProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
    counters: Vec<Counter>,
    last_read: Option<Instant>,
}

impl NpuProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        Self::new_in(hw, Path::new("/sys"))
    }

    /// The provider for the NPUs in `hw`, reading under a sysfs root (a fake tree in the tests).
    fn new_in(hw: &HardwareInfo, sys: &Path) -> Self {
        let mut p = NpuProvider { metrics: Vec::new(), unavailable: Vec::new(), counters: Vec::new(), last_read: None };
        for n in hw.npus.iter().filter(|n| n.kind == "npu") {
            p.add(n, sys);
        }
        p
    }

    fn add(&mut self, n: &NpuInfo, sys: &Path) {
        let name = &n.name;
        let gone = |label: String, group: &str, source: String, reason: String| UnavailableMetric { label, group: group.into(), source, reason };
        let key = n.luid.as_deref().filter(|k| linux::pci_address_of_key(k).is_some());
        match (key, n.driver.service.as_deref()) {
            (None, _) => self.unavailable.push(gone(format!("{name} activity, memory and clock"), "npu", "the NPU's PCI device".into(), "Its PCI address is unknown, so its driver's files cannot be found.".into())),
            (Some(key), None) => {
                let address = linux::pci_address_of_key(key).unwrap_or_default();
                self.unavailable.push(gone(format!("{name} activity, memory and clock"), "npu", format!("/sys/bus/pci/devices/{address}"), "No driver runs it, so the kernel reports nothing about it.".into()));
            }
            (Some(key), Some(drv)) => {
                let address = linux::pci_address_of_key(key).unwrap_or_default();
                let dir = sys.join("bus/pci/devices").join(&address);
                let shown = format!("/sys/bus/pci/devices/{address}");
                let intel = drv == "intel_vpu";
                let max_mhz = linux::read_u64(dir.join("npu_max_frequency_mhz")).filter(|m| *m > 0).map(|m| format!(" Its highest clock is {m} MHz, as the driver reports it.")).unwrap_or_default();
                // (kind, file, id suffix, label, group, unit, source detail, note, what the driver would report)
                let files = [
                    (
                        Kind::Busy,
                        "npu_busy_time_us",
                        "util",
                        format!("{name} busy"),
                        "npu",
                        "%",
                        "change in the driver's cumulative busy time (µs) over wall time",
                        "The share of time the NPU had at least one job queued on its firmware, for all processes together: the driver does not split it by process. Busy is not the same as fully used; one small job keeps it busy too. Read at most once a second, as the driver asks, so the value changes at most once a second.".to_string(),
                        (format!("{name} utilisation"), "busy time"),
                    ),
                    (
                        Kind::Memory,
                        "npu_memory_utilization",
                        "mem.shared",
                        format!("{name} memory in use"),
                        "npu-memory",
                        "GB",
                        "bytes",
                        "The size of all buffers the driver has allocated for the NPU, for every process and for the driver itself. The NPU has no memory of its own: the buffers are in system memory, which counts them as in use too.".to_string(),
                        (format!("{name} memory in use"), "memory use"),
                    ),
                    (
                        Kind::Clock,
                        "npu_current_frequency_mhz",
                        "clock",
                        format!("{name} clock"),
                        "npu",
                        "MHz",
                        "MHz",
                        format!("The clock of the NPU's data processing unit. It reads 0 while the NPU is idle and powered down, as the driver does not wake it to read the clock.{max_mhz}"),
                        (format!("{name} clock"), "clock"),
                    ),
                ];
                for (kind, file, suffix, label, group, unit, detail, note, (missing, what)) in files {
                    let path = dir.join(file);
                    let source = format!("{shown}/{file} ({drv} driver)");
                    if linux::read_u64(&path).is_some() {
                        self.metrics.push(MetricInfo { id: format!("npu.{key}.{suffix}"), label, group: group.into(), unit: unit.into(), source: format!("{source}: {detail}"), note: Some(note) });
                        self.counters.push(Counter { kind, path, last: None, value: None });
                    } else {
                        let reason = if path.exists() {
                            format!("{file} could not be read as a number.")
                        } else if intel {
                            format!("This kernel's intel_vpu driver does not report the NPU's {what} ({file}); newer kernels do.")
                        } else {
                            format!("The {drv} driver reports no {what} in sysfs.")
                        };
                        self.unavailable.push(gone(missing, group, source, reason));
                    }
                }
            }
        }
        self.unavailable.push(gone(format!("{name} temperature"), "npu", "hwmon and thermal zones".into(), "The NPU is part of the processor, and Linux reports no temperature for it alone; the processor package temperature covers it.".into()));
        self.unavailable.push(gone(format!("{name} power"), "npu", "RAPL (powercap)".into(), "The NPU is part of the processor package, and Linux reports no power for it alone; its energy counts in the package power where that can be read.".into()));
    }
}

/// The NPU's cumulative busy time in microseconds, for every process (the kernel does not split it
/// by process), or `None` when its driver does not report it. `key` is the NPU's device key
/// ("pci_0000_00_0b_0").
pub fn busy_us(key: &str) -> Option<u64> {
    let address = linux::pci_address_of_key(key)?;
    linux::read_u64(Path::new("/sys/bus/pci/devices").join(address).join("npu_busy_time_us"))
}

impl Provider for NpuProvider {
    fn name(&self) -> &'static str {
        "The NPU driver's counters"
    }
    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }
    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }
    fn sample(&mut self, out: &mut Vec<Option<f64>>) {
        let now = Instant::now();
        if self.last_read.is_none_or(|t| now.saturating_duration_since(t) >= READ_PERIOD) {
            self.last_read = Some(now);
            for c in &mut self.counters {
                c.read(now);
            }
        }
        out.extend(self.counters.iter().map(|c| c.value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::npu::NpuDriver;

    #[test]
    fn busy_share_from_the_counter() {
        let t0 = Instant::now();
        let t1 = t0 + Duration::from_secs(1);
        assert_eq!(busy_percent((1_000, t0), (501_000, t1)), Some(50.0));
        assert_eq!(busy_percent((0, t0), (1_200_000, t1)), Some(100.0), "capped: the driver's clock and ours differ slightly");
        assert_eq!(busy_percent((0, t0), (0, t1)), Some(0.0));
        assert_eq!(busy_percent((5_000, t0), (10, t1)), None, "the counter went backwards");
        assert_eq!(busy_percent((0, t0), (10, t0)), None, "no time passed");
        assert_eq!(busy_percent((0, t1), (10, t0)), None);
    }

    fn npu(name: &str, key: &str, driver: Option<&str>) -> NpuInfo {
        NpuInfo { name: name.into(), kind: "npu".into(), luid: Some(key.into()), driver: NpuDriver { service: driver.map(str::to_string), ..Default::default() }, ..Default::default() }
    }

    #[test]
    fn counters_from_a_fake_sysfs() {
        let sys = std::env::temp_dir().join(format!("machlume-npu-telemetry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&sys);
        let dev = sys.join("bus/pci/devices/0000:00:0b.0");
        std::fs::create_dir_all(&dev).unwrap();
        std::fs::write(dev.join("npu_busy_time_us"), "1000\n").unwrap();
        std::fs::write(dev.join("npu_current_frequency_mhz"), "0\n").unwrap();
        std::fs::write(dev.join("npu_max_frequency_mhz"), "1850\n").unwrap();
        let mut accel = npu("Intel AI Boost", "pci_0000_00_0b_0", Some("intel_vpu"));
        accel.kind = "accelerator".into();
        let hw = HardwareInfo { npus: vec![npu("Intel AI Boost", "pci_0000_00_0b_0", Some("intel_vpu")), npu("AMD NPU", "pci_0000_c5_00_1", Some("amdxdna")), npu("Intel AI Boost 2", "pci_0000_00_0c_0", None), accel], ..Default::default() };
        let mut p = NpuProvider::new_in(&hw, &sys);

        let ids: Vec<&str> = p.metrics().iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["npu.pci_0000_00_0b_0.util", "npu.pci_0000_00_0b_0.clock"]);
        assert_eq!((p.metrics()[0].label.as_str(), p.metrics()[0].unit.as_str(), p.metrics()[0].group.as_str()), ("Intel AI Boost busy", "%", "npu"));
        assert!(p.metrics()[0].source.starts_with("/sys/bus/pci/devices/0000:00:0b.0/npu_busy_time_us (intel_vpu driver)"), "{}", p.metrics()[0].source);
        assert!(p.metrics()[1].note.as_deref().unwrap().contains("Its highest clock is 1850 MHz"));
        let gone = |label: &str| p.unavailable().iter().find(|u| u.label == label).map(|u| u.reason.clone());
        assert_eq!(gone("Intel AI Boost memory in use").as_deref(), Some("This kernel's intel_vpu driver does not report the NPU's memory use (npu_memory_utilization); newer kernels do."));
        assert_eq!(gone("AMD NPU utilisation").as_deref(), Some("The amdxdna driver reports no busy time in sysfs."));
        assert!(gone("AMD NPU memory in use").is_some() && gone("AMD NPU clock").is_some());
        assert_eq!(gone("Intel AI Boost 2 activity, memory and clock").as_deref(), Some("No driver runs it, so the kernel reports nothing about it."));
        for name in ["Intel AI Boost", "AMD NPU", "Intel AI Boost 2"] {
            assert!(gone(&format!("{name} temperature")).is_some() && gone(&format!("{name} power")).is_some(), "{name}");
        }
        // Every entry names its NPU first, which is how the UI matches entries to NPUs; the accelerator has none.
        assert_eq!(p.unavailable().len(), 1 + 2 + 3 + 2 + 1 + 2);
        assert!(p.unavailable().iter().all(|u| ["Intel AI Boost ", "AMD NPU ", "Intel AI Boost 2 "].iter().any(|n| u.label.starts_with(n))));

        // The first reading of a rate has no value; the clock has one at once.
        let mut out = Vec::new();
        p.sample(&mut out);
        assert_eq!(out, [None, Some(0.0)]);
        // Within the read period the last values are repeated, without reading the files.
        std::fs::write(dev.join("npu_current_frequency_mhz"), "1400\n").unwrap();
        out.clear();
        p.sample(&mut out);
        assert_eq!(out, [None, Some(0.0)]);
        // A second later: half a second of busy time.
        let now = Instant::now();
        p.last_read = now.checked_sub(Duration::from_secs(2));
        p.counters[0].last = now.checked_sub(Duration::from_secs(1)).map(|t| (1000, t));
        std::fs::write(dev.join("npu_busy_time_us"), "501000\n").unwrap();
        out.clear();
        p.sample(&mut out);
        let busy = out[0].expect("a busy share");
        assert!((45.0..=50.0).contains(&busy), "{busy}");
        assert_eq!(out[1], Some(1400.0));
        // A malformed file gives no value, and no panic.
        std::fs::write(dev.join("npu_busy_time_us"), "garbage\n").unwrap();
        p.last_read = None;
        out.clear();
        p.sample(&mut out);
        assert_eq!(out.len(), p.metrics().len());
        assert_eq!(out[0], None);
        let _ = std::fs::remove_dir_all(&sys);
    }

    #[test]
    fn busy_time_needs_a_pci_key() {
        assert_eq!(busy_us("luid_0x00000000_0x0000fd7a"), None);
        assert_eq!(busy_us("pci_0000_00_0b"), None);
        // This PC's real devices: none reports NPU busy time unless it has an Intel NPU.
        for d in linux::pci_devices() {
            if busy_us(&crate::hardware::pci_key(&d.address)).is_some() {
                assert_eq!(d.driver.as_deref(), Some("intel_vpu"), "{d:?}");
            }
        }
    }
}
