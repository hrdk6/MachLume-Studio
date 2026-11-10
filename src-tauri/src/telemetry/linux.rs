//! Live telemetry on Linux from the kernel's own counters (/proc and /sys): CPU, memory, power,
//! temperature, disk and network.
//!
//! SCAFFOLD: replaced by the implementation.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;

pub struct SysProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

impl SysProvider {
    pub fn new(_hw: &HardwareInfo) -> Self {
        SysProvider { metrics: Vec::new(), unavailable: Vec::new() }
    }
}

impl Provider for SysProvider {
    fn name(&self) -> &'static str {
        "Linux kernel counters"
    }
    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }
    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }
    fn sample(&mut self, _out: &mut Vec<Option<f64>>) {}
}
