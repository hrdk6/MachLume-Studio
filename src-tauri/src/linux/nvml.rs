//! NVIDIA's management library, NVML (`libnvidia-ml.so.1`, installed with NVIDIA's proprietary
//! driver): GPU names and memory sizes for discovery, and utilisation, memory, clock, temperature and
//! power for telemetry. Loaded only when present; on a PC without NVIDIA's driver nothing is loaded.
//!
//! SCAFFOLD: the interface other modules use. The implementation fills it in.

/// One NVIDIA GPU as NVML lists it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NvmlGpu {
    /// The PCI address in sysfs form, "0000:01:00.0" (lower-case, four-digit domain).
    pub pci_address: String,
    pub name: String,
    /// Video memory on the card, bytes.
    pub memory_total: u64,
}

/// Every GPU NVML lists, or none when NVML is not installed or cannot start.
pub fn inventory() -> Vec<NvmlGpu> {
    Vec::new()
}
