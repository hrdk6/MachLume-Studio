//! NVIDIA's management library, NVML (`libnvidia-ml.so.1`, installed with NVIDIA's proprietary
//! driver): GPU names and memory sizes for discovery, and utilisation, memory, clock, temperature and
//! power for telemetry. Loaded only when a caller asks, which discovery and telemetry do only for a GPU
//! that runs on NVIDIA's driver; on a PC without it nothing is loaded.
//!
//! The library is opened once by its bare name, so the dynamic linker finds the driver's copy in the
//! system library folders (never a path the user could write to), initialised once with nvmlInit_v2 and
//! never shut down: the device handles it gives stay valid for as long as the app runs, and each
//! reading is one NVML call on a cached handle.
//!
//! Unverified on real hardware: the development machine has no NVIDIA GPU. The signatures and struct
//! layouts follow nvml.h; the tests check the layouts, the bus id parsing and that a PC without NVML
//! gets an empty list.

use super::Library;
use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
use std::sync::OnceLock;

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
    let Ok(api) = api() else { return Vec::new() };
    api.devices
        .iter()
        .map(|(address, handle)| {
            let d = Device { api, handle: *handle };
            NvmlGpu { pci_address: address.clone(), name: d.name().unwrap_or_default(), memory_total: d.memory().map(|(total, _)| total).unwrap_or(0) }
        })
        .collect()
}

/// The GPU NVML lists at a PCI address in sysfs form ("0000:01:00.0"), or why there is none.
pub fn device(pci_address: &str) -> Result<Device, String> {
    let api = api().map_err(str::to_string)?;
    api.devices.iter().find(|(a, _)| a.eq_ignore_ascii_case(pci_address)).map(|(_, handle)| Device { api, handle: *handle }).ok_or_else(|| format!("NVML does not list the GPU at {pci_address}"))
}

/// One GPU's NVML handle. Every reading is one NVML call.
#[derive(Clone, Copy)]
pub struct Device {
    api: &'static Api,
    handle: Handle,
}

impl Device {
    /// The product name ("NVIDIA GeForce RTX 4070 Laptop GPU").
    pub fn name(&self) -> Result<String, Error> {
        let mut buf = [0 as c_char; NAME_LEN];
        // SAFETY: a valid handle and a buffer of the length passed.
        check(unsafe { (self.api.get_name)(self.handle.0, buf.as_mut_ptr(), NAME_LEN as c_uint) })?;
        Ok(c_text(&buf))
    }

    /// Video memory: (total, used) in bytes. NVML counts memory the driver reserves as used.
    pub fn memory(&self) -> Result<(u64, u64), Error> {
        let mut m = Memory::default();
        // SAFETY: a valid handle and an nvmlMemory_t to fill.
        check(unsafe { (self.api.get_memory)(self.handle.0, &mut m) })?;
        Ok((m.total, m.used))
    }

    /// Percent of the last sample period (between 1/6 s and 1 s, by product) during which one or more
    /// kernels ran on the GPU.
    pub fn utilization(&self) -> Result<u32, Error> {
        let mut u = Utilization::default();
        // SAFETY: a valid handle and an nvmlUtilization_t to fill.
        check(unsafe { (self.api.get_utilization)(self.handle.0, &mut u) })?;
        Ok(u.gpu)
    }

    /// The GPU die's temperature, °C.
    pub fn temperature(&self) -> Result<u32, Error> {
        let mut t: c_uint = 0;
        // SAFETY: a valid handle, a sensor NVML defines and an unsigned int to fill.
        check(unsafe { (self.api.get_temperature)(self.handle.0, TEMPERATURE_GPU, &mut t) })?;
        Ok(t)
    }

    /// The board's power draw, mW (averaged over the last second on Ampere and newer GPUs).
    pub fn power_usage(&self) -> Result<u32, Error> {
        let mut p: c_uint = 0;
        // SAFETY: a valid handle and an unsigned int to fill.
        check(unsafe { (self.api.get_power)(self.handle.0, &mut p) })?;
        Ok(p)
    }

    /// The graphics clock now, MHz.
    pub fn graphics_clock(&self) -> Result<u32, Error> {
        let mut c: c_uint = 0;
        // SAFETY: a valid handle, a clock type NVML defines and an unsigned int to fill.
        check(unsafe { (self.api.get_clock)(self.handle.0, CLOCK_GRAPHICS, &mut c) })?;
        Ok(c)
    }
}

/// An NVML error code (nvmlReturn_t). It shows as nvmlErrorString's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Error(pub i32);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match api() {
            Ok(api) => f.write_str(&api.error_text(self.0)),
            Err(_) => write!(f, "NVML error {}", self.0),
        }
    }
}

/// NVML's bus id, "00000000:01:00.0", in the form sysfs uses, "0000:01:00.0": lower-case, a domain of
/// at least four digits. `None` when it is not a PCI address.
pub fn sysfs_address(bus_id: &str) -> Option<String> {
    let (domain, rest) = bus_id.trim().split_once(':')?;
    let (bus, rest) = rest.split_once(':')?;
    let (device, function) = rest.split_once('.')?;
    let hex = |s: &str, max: u32| (1..=8).contains(&s.len()).then_some(s).filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit())).and_then(|s| u32::from_str_radix(s, 16).ok()).filter(|v| *v <= max);
    let (d, b, s, f) = (hex(domain, u32::MAX)?, hex(bus, 0xff)?, hex(device, 0x1f)?, hex(function, 7)?);
    let address = format!("{d:04x}:{b:02x}:{s:02x}.{f}");
    super::is_pci_address(&address).then_some(address)
}

/* ------------------------------------------------------------------ the library */

const LIBRARY: &str = "libnvidia-ml.so.1";

/// nvmlReturn_t: NVML_SUCCESS is 0.
type Return = c_int;
const SUCCESS: Return = 0;
/// nvmlTemperatureSensors_t NVML_TEMPERATURE_GPU.
const TEMPERATURE_GPU: c_uint = 0;
/// nvmlClockType_t NVML_CLOCK_GRAPHICS.
const CLOCK_GRAPHICS: c_uint = 0;
/// NVML_DEVICE_NAME_V2_BUFFER_SIZE.
const NAME_LEN: usize = 96;

/// nvmlDevice_t: opaque, valid while NVML is initialised, which is for the life of the process.
#[derive(Clone, Copy)]
struct Handle(*mut c_void);

// SAFETY: an NVML device handle is an opaque token, and NVML is thread-safe: its calls may come from
// any thread. NVML is never shut down, so the handle never dangles.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

/// nvmlPciInfo_t: 68 bytes in nvml.h, followed by spare room in case a later version writes more.
#[repr(C)]
struct PciInfo {
    _bus_id_legacy: [c_char; 16],
    domain: c_uint,
    bus: c_uint,
    device: c_uint,
    _pci_device_id: c_uint,
    _pci_subsystem_id: c_uint,
    bus_id: [c_char; 32],
    _spare: [u8; 60],
}

impl PciInfo {
    fn zeroed() -> PciInfo {
        PciInfo { _bus_id_legacy: [0; 16], domain: 0, bus: 0, device: 0, _pci_device_id: 0, _pci_subsystem_id: 0, bus_id: [0; 32], _spare: [0; 60] }
    }

    /// The address in sysfs form: from busId, or else from the domain, bus and device numbers (an
    /// NVIDIA GPU is function 0).
    fn address(&self) -> Option<String> {
        sysfs_address(&c_text(&self.bus_id)).or_else(|| (self.bus <= 0xff && self.device <= 0x1f).then(|| format!("{:04x}:{:02x}:{:02x}.0", self.domain, self.bus, self.device)).filter(|a| super::is_pci_address(a)))
    }
}

/// nvmlMemory_t.
#[repr(C)]
#[derive(Default)]
struct Memory {
    total: u64,
    _free: u64,
    used: u64,
}

/// nvmlUtilization_t.
#[repr(C)]
#[derive(Default)]
struct Utilization {
    gpu: c_uint,
    _memory: c_uint,
}

type DeviceHandle = *mut c_void;

struct Api {
    get_name: unsafe extern "C" fn(DeviceHandle, *mut c_char, c_uint) -> Return,
    get_memory: unsafe extern "C" fn(DeviceHandle, *mut Memory) -> Return,
    get_utilization: unsafe extern "C" fn(DeviceHandle, *mut Utilization) -> Return,
    get_temperature: unsafe extern "C" fn(DeviceHandle, c_uint, *mut c_uint) -> Return,
    get_power: unsafe extern "C" fn(DeviceHandle, *mut c_uint) -> Return,
    get_clock: unsafe extern "C" fn(DeviceHandle, c_uint, *mut c_uint) -> Return,
    error_string: unsafe extern "C" fn(Return) -> *const c_char,
    /// The GPUs NVML listed when it started, by PCI address in sysfs form.
    devices: Vec<(String, Handle)>,
    /// Kept open for as long as the app runs (the handles above live in it).
    _lib: Library,
}

impl Api {
    fn error_text(&self, rc: Return) -> String {
        // SAFETY: nvmlErrorString takes any code and returns a static string (or null).
        let p = unsafe { (self.error_string)(rc) };
        if p.is_null() {
            return format!("NVML error {rc}");
        }
        // SAFETY: a static NUL-terminated string, copied at once.
        format!("{} (NVML error {rc})", unsafe { CStr::from_ptr(p) }.to_string_lossy())
    }
}

static NVML: OnceLock<Result<Api, String>> = OnceLock::new();

fn api() -> Result<&'static Api, &'static str> {
    NVML.get_or_init(load).as_ref().map_err(String::as_str)
}

fn check(rc: Return) -> Result<(), Error> {
    if rc == SUCCESS { Ok(()) } else { Err(Error(rc)) }
}

fn load() -> Result<Api, String> {
    let lib = Library::open(LIBRARY).map_err(|e| format!("NVML ({LIBRARY}, installed with NVIDIA's driver) could not be loaded: {e}"))?;
    type InitFn = unsafe extern "C" fn() -> Return;
    type CountFn = unsafe extern "C" fn(*mut c_uint) -> Return;
    type HandleFn = unsafe extern "C" fn(c_uint, *mut DeviceHandle) -> Return;
    type PciFn = unsafe extern "C" fn(DeviceHandle, *mut PciInfo) -> Return;
    // SAFETY: each pointer type is the function's signature in nvml.h.
    let (init, count, by_index, pci_info) = unsafe {
        (
            lib.sym::<InitFn>("nvmlInit_v2")?,
            lib.sym::<CountFn>("nvmlDeviceGetCount_v2")?,
            lib.sym::<HandleFn>("nvmlDeviceGetHandleByIndex_v2")?,
            // Drivers older than v3 write the same nvmlPciInfo_t with v2.
            lib.sym::<PciFn>("nvmlDeviceGetPciInfo_v3").or_else(|_| lib.sym::<PciFn>("nvmlDeviceGetPciInfo_v2"))?,
        )
    };
    // SAFETY: as above.
    let mut api = unsafe {
        Api {
            get_name: lib.sym("nvmlDeviceGetName")?,
            get_memory: lib.sym("nvmlDeviceGetMemoryInfo")?,
            get_utilization: lib.sym("nvmlDeviceGetUtilizationRates")?,
            get_temperature: lib.sym("nvmlDeviceGetTemperature")?,
            get_power: lib.sym("nvmlDeviceGetPowerUsage")?,
            get_clock: lib.sym("nvmlDeviceGetClockInfo")?,
            error_string: lib.sym("nvmlErrorString")?,
            devices: Vec::new(),
            _lib: lib,
        }
    };
    // SAFETY: nvmlInit_v2 takes no arguments; the OnceLock calls it once.
    let rc = unsafe { init() };
    if rc != SUCCESS {
        return Err(format!("NVML could not start: nvmlInit_v2 returned {}", api.error_text(rc)));
    }
    // From here NVML runs: the library stays loaded whatever the device calls return.
    let mut n: c_uint = 0;
    // SAFETY: an unsigned int to fill.
    if unsafe { count(&mut n) } != SUCCESS {
        n = 0;
    }
    for i in 0..n.min(64) {
        let mut h: DeviceHandle = std::ptr::null_mut();
        // SAFETY: an index below the count, and a handle to fill. A GPU this user may not use (cgroups,
        // NVML_ERROR_NO_PERMISSION) fails here and is skipped.
        if unsafe { by_index(i, &mut h) } != SUCCESS || h.is_null() {
            continue;
        }
        let mut info = PciInfo::zeroed();
        // SAFETY: a valid handle and a zeroed buffer larger than nvmlPciInfo_t.
        if unsafe { pci_info(h, &mut info) } != SUCCESS {
            continue;
        }
        if let Some(address) = info.address() {
            api.devices.push((address, Handle(h)));
        }
    }
    Ok(api)
}

/// A NUL-terminated string in a fixed buffer, trimmed.
fn c_text(buf: &[c_char]) -> String {
    let bytes: Vec<u8> = buf.iter().take_while(|&&c| c != 0).map(|&c| c as u8).collect();
    String::from_utf8_lossy(&bytes).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn struct_layouts_match_nvml_h() {
        assert_eq!(std::mem::offset_of!(PciInfo, domain), 16);
        assert_eq!(std::mem::offset_of!(PciInfo, bus_id), 36);
        assert_eq!(std::mem::offset_of!(PciInfo, _spare), 68, "nvmlPciInfo_t is 68 bytes; the rest is spare room");
        assert_eq!(std::mem::size_of::<PciInfo>(), 128);
        assert_eq!(std::mem::size_of::<Memory>(), 24);
        assert_eq!(std::mem::size_of::<Utilization>(), 8);
    }

    #[test]
    fn bus_ids_in_sysfs_form() {
        assert_eq!(sysfs_address("00000000:01:00.0").as_deref(), Some("0000:01:00.0"));
        assert_eq!(sysfs_address("00000000:C1:00.0").as_deref(), Some("0000:c1:00.0"));
        assert_eq!(sysfs_address("0000:65:00.0").as_deref(), Some("0000:65:00.0"));
        assert_eq!(sysfs_address("00010000:01:00.0").as_deref(), Some("10000:01:00.0"), "an Intel VMD domain");
        assert_eq!(sysfs_address(" 00000000:01:00.1\n").as_deref(), Some("0000:01:00.1"));
        assert_eq!(sysfs_address("00000000:01:00"), None);
        assert_eq!(sysfs_address("00000000:100:00.0"), None, "a bus is one byte");
        assert_eq!(sysfs_address("00000000:01:20.0"), None, "a device number is below 32");
        assert_eq!(sysfs_address("00000000:01:00.8"), None);
        assert_eq!(sysfs_address("+0000000:01:00.0"), None);
        assert_eq!(sysfs_address(""), None);

        let mut info = PciInfo::zeroed();
        for (i, b) in b"00000000:2B:00.0".iter().enumerate() {
            info.bus_id[i] = *b as c_char;
        }
        assert_eq!(info.address().as_deref(), Some("0000:2b:00.0"));
        let info = PciInfo { domain: 0, bus: 0x2b, device: 0, ..PciInfo::zeroed() };
        assert_eq!(info.address().as_deref(), Some("0000:2b:00.0"), "from the numbers when busId is empty");
    }

    #[test]
    fn without_nvml_nothing_is_listed() {
        // Loads NVML only where it is installed; elsewhere the list is empty and nothing panics.
        let gpus = inventory();
        if Library::open(LIBRARY).is_err() {
            assert!(gpus.is_empty());
            let e = device("0000:01:00.0").err().expect("no NVML, no device");
            assert!(e.contains(LIBRARY), "{e}");
        }
        for g in &gpus {
            assert!(crate::linux::is_pci_address(&g.pci_address), "{g:?}");
        }
    }
}
