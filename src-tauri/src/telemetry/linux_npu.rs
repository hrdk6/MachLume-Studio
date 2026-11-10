//! NPU telemetry on Linux, from the accelerator driver's sysfs files (Intel's intel_vpu driver
//! reports its busy time).
//!
//! SCAFFOLD: replaced by the implementation.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;

pub struct NpuProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

impl NpuProvider {
    pub fn new(_hw: &HardwareInfo) -> Self {
        NpuProvider { metrics: Vec::new(), unavailable: Vec::new() }
    }
}

/// The NPU's cumulative busy time in microseconds, for every process (the kernel does not split it
/// by process), or `None` when its driver does not report it. `key` is the NPU's device key
/// ("pci_0000_00_0b_0").
pub fn busy_us(_key: &str) -> Option<u64> {
    None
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
    fn sample(&mut self, _out: &mut Vec<Option<f64>>) {}
}
