//! Hardware discovery on Linux, from /proc and /sys.
//!
//! SCAFFOLD: replaced by the implementation.

use super::{CpuInfo, HardwareInfo};

pub fn discover() -> HardwareInfo {
    let (vendor, brand, features) = super::cpuid_info();
    let (mut npus, notes) = super::npu_linux::discover();
    let default_threads = crate::bench::default_threads() as u32;
    let mut info = HardwareInfo { os: crate::linux::os_name(), platform: "linux".into(), cpu: CpuInfo { vendor, brand, features, default_threads, ..Default::default() }, notes, ..Default::default() };
    info.npu_expected = super::npu::attach_published_peaks(&mut npus, &info.cpu.vendor, &info.cpu.brand);
    info.npus = npus;
    info
}
