//! GPU telemetry on Linux: the drivers' sysfs files (i915, xe, amdgpu), the DRM client usage that
//! every program's open GPU files report (/proc/<pid>/fdinfo), and NVML for NVIDIA's driver.
//!
//! SCAFFOLD: replaced by the implementation.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::HardwareInfo;

pub struct GpuProvider {
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

impl GpuProvider {
    pub fn new(_hw: &HardwareInfo) -> Self {
        GpuProvider { metrics: Vec::new(), unavailable: Vec::new() }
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
    fn sample(&mut self, _out: &mut Vec<Option<f64>>) {}
}
