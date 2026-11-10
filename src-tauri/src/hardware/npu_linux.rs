//! NPU discovery on Linux: PCI devices whose IDs are NPUs according to the kernel's own drivers, and
//! the accelerator devices the kernel created for them (/sys/class/accel).
//!
//! SCAFFOLD: replaced by the implementation.

use super::npu::NpuInfo;

/// The NPUs and other compute accelerators on this PC, and notes on what could not be read.
pub fn discover() -> (Vec<NpuInfo>, Vec<String>) {
    (Vec::new(), Vec::new())
}
