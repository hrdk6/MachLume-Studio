//! Intel's Level Zero interface to the NPU (ze_api.h): the driver OpenVINO and Windows ML's
//! OpenVINO execution provider run models through. On Windows the loader, ze_loader.dll, is loaded
//! from System32 only (Intel's graphics and NPU drivers install it there). On Linux the loader,
//! libze_loader.so.1, is found by the dynamic linker in the system library folders, where Intel's
//! linux-npu-driver packages install it. It is initialised for NPUs (Level Zero calls them VPUs)
//! only, so the GPU's Level Zero driver is not started.
//!
//! On Linux this is verified only on a PC without the loader (the "not installed" answer); not yet
//! with Intel's NPU driver installed.

use std::ffi::c_void;
#[cfg(windows)]
use windows::Win32::Foundation::HMODULE;
#[cfg(windows)]
use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
#[cfg(windows)]
use windows::core::{PCSTR, w};

const ZE_INIT_FLAG_VPU_ONLY: u32 = 1 << 1;
const ZE_DEVICE_TYPE_VPU: u32 = 5;
const ZE_STRUCTURE_TYPE_DRIVER_PROPERTIES: u32 = 0x2;
const ZE_STRUCTURE_TYPE_DEVICE_PROPERTIES: u32 = 0x3;
const ZE_STRUCTURE_TYPE_DEVICE_LUID_EXT_PROPERTIES: u32 = 0x1000d;

/// ze_device_properties_t.
#[repr(C)]
struct DeviceProperties {
    stype: u32,
    next: *mut c_void,
    kind: u32,
    vendor_id: u32,
    device_id: u32,
    flags: u32,
    subdevice_id: u32,
    core_clock_rate: u32,
    max_mem_alloc_size: u64,
    max_hardware_contexts: u32,
    max_command_queue_priority: u32,
    threads_per_eu: u32,
    eu_simd_width: u32,
    eus_per_subslice: u32,
    subslices_per_slice: u32,
    slices: u32,
    timer_resolution: u64,
    timestamp_bits: u32,
    kernel_timestamp_bits: u32,
    uuid: [u8; 16],
    name: [u8; 256],
}

/// ze_device_luid_ext_properties_t.
#[repr(C)]
struct LuidProperties {
    stype: u32,
    next: *mut c_void,
    luid: [u8; 8],
    node_mask: u32,
}

/// ze_driver_properties_t.
#[repr(C)]
struct DriverProperties {
    stype: u32,
    next: *mut c_void,
    uuid: [u8; 16],
    version: u32,
}

#[derive(serde::Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LevelZeroNpu {
    pub name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    pub luid: Option<String>,
    /// The NPU's clock as the driver reports it, in MHz.
    pub clock_mhz: Option<f64>,
    /// The raw coreClockRate value, which the specification gives no unit for.
    pub clock_raw: u32,
    pub slices: u32,
    pub max_alloc_bytes: u64,
    pub driver_version: u32,
    pub api_version: String,
}

/// Every NPU the Level Zero loader finds. Err when the loader or an NPU driver is not installed.
pub fn npus() -> Result<Vec<LevelZeroNpu>, String> {
    type Init = unsafe extern "system" fn(u32) -> u32;
    type DriverGet = unsafe extern "system" fn(*mut u32, *mut *mut c_void) -> u32;
    type DeviceGet = unsafe extern "system" fn(*mut c_void, *mut u32, *mut *mut c_void) -> u32;
    type DeviceProps = unsafe extern "system" fn(*mut c_void, *mut DeviceProperties) -> u32;
    type DriverProps = unsafe extern "system" fn(*mut c_void, *mut DriverProperties) -> u32;
    type ApiVersion = unsafe extern "system" fn(*mut c_void, *mut u32) -> u32;
    let lib = loader()?;
    let init: Init = entry(&lib, "zeInit")?;
    let driver_get: DriverGet = entry(&lib, "zeDriverGet")?;
    let device_get: DeviceGet = entry(&lib, "zeDeviceGet")?;
    let device_props: DeviceProps = entry(&lib, "zeDeviceGetProperties")?;
    let driver_props: DriverProps = entry(&lib, "zeDriverGetProperties")?;
    let api_version: ApiVersion = entry(&lib, "zeDriverGetApiVersion")?;
    let r = unsafe { init(ZE_INIT_FLAG_VPU_ONLY) };
    if r != 0 {
        return Err(no_driver(r));
    }
    let mut n = 0u32;
    unsafe { driver_get(&mut n, std::ptr::null_mut()) };
    let mut drivers = vec![std::ptr::null_mut(); n as usize];
    unsafe { driver_get(&mut n, drivers.as_mut_ptr()) };
    let mut out = Vec::new();
    for d in drivers {
        let mut dp = DriverProperties { stype: ZE_STRUCTURE_TYPE_DRIVER_PROPERTIES, next: std::ptr::null_mut(), uuid: [0; 16], version: 0 };
        unsafe { driver_props(d, &mut dp) };
        let mut av = 0u32;
        unsafe { api_version(d, &mut av) };
        let mut nd = 0u32;
        unsafe { device_get(d, &mut nd, std::ptr::null_mut()) };
        let mut devices = vec![std::ptr::null_mut(); nd as usize];
        unsafe { device_get(d, &mut nd, devices.as_mut_ptr()) };
        for dev in devices {
            let mut luid = LuidProperties { stype: ZE_STRUCTURE_TYPE_DEVICE_LUID_EXT_PROPERTIES, next: std::ptr::null_mut(), luid: [0; 8], node_mask: 0 };
            // SAFETY: zeroed is a valid bit pattern for this plain C struct.
            let mut p: DeviceProperties = unsafe { std::mem::zeroed() };
            p.stype = ZE_STRUCTURE_TYPE_DEVICE_PROPERTIES;
            // LUIDs are Windows' adapter ids. On Linux the extension is not asked for, so a driver
            // that does not know it cannot fail the call; the NPU is matched by its device ID.
            if cfg!(windows) {
                p.next = &mut luid as *mut LuidProperties as *mut c_void;
            }
            if unsafe { device_props(dev, &mut p) } != 0 || p.kind != ZE_DEVICE_TYPE_VPU {
                continue;
            }
            let end = p.name.iter().position(|&c| c == 0).unwrap_or(p.name.len());
            out.push(LevelZeroNpu {
                name: String::from_utf8_lossy(&p.name[..end]).into_owned(),
                vendor_id: p.vendor_id,
                device_id: p.device_id,
                luid: (luid.luid != [0; 8]).then(|| crate::hardware::luid_key(i32::from_le_bytes(luid.luid[4..8].try_into().unwrap()), u32::from_le_bytes(luid.luid[0..4].try_into().unwrap()))),
                clock_mhz: clock_mhz(p.core_clock_rate),
                clock_raw: p.core_clock_rate,
                slices: p.slices,
                max_alloc_bytes: p.max_mem_alloc_size,
                driver_version: dp.version,
                api_version: format!("{}.{}", av >> 16, av & 0xffff),
            });
        }
    }
    Ok(out)
}

#[cfg(windows)]
type Lib = HMODULE;
#[cfg(target_os = "linux")]
type Lib = &'static crate::linux::Library;

#[cfg(windows)]
fn loader() -> Result<Lib, String> {
    unsafe { LoadLibraryExW(w!("ze_loader.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }.map_err(|_| "The Level Zero loader (ze_loader.dll) is not installed in System32.".to_string())
}

/// The Level Zero loader, opened once and then kept for as long as the app runs, as on Windows. A
/// failed attempt is not kept, so "Check again" finds a loader installed after the app started.
#[cfg(target_os = "linux")]
fn loader() -> Result<Lib, String> {
    static LOADER: std::sync::OnceLock<crate::linux::Library> = std::sync::OnceLock::new();
    if let Some(l) = LOADER.get() {
        return Ok(l);
    }
    match crate::linux::Library::open("libze_loader.so.1") {
        Ok(l) => Ok(LOADER.get_or_init(|| l)),
        Err(e) if e.contains("No such file") => Err("The Level Zero loader (libze_loader.so.1) is not installed. It and Intel's NPU user-space driver come with Intel's linux-npu-driver (github.com/intel/linux-npu-driver).".into()),
        Err(e) => Err(format!("The Level Zero loader (libze_loader.so.1) could not be loaded: {e}.")),
    }
}

#[cfg(windows)]
fn no_driver(r: u32) -> String {
    format!("No Level Zero NPU driver is installed (zeInit returned {r:#x}).")
}

#[cfg(target_os = "linux")]
fn no_driver(r: u32) -> String {
    format!("Level Zero found no NPU driver it could start (zeInit returned {r:#x}). Intel's NPU user-space driver (libze_intel_npu or libze_intel_vpu) comes with Intel's linux-npu-driver (github.com/intel/linux-npu-driver), and it needs access to the NPU's /dev/accel device.")
}

/// An entry point of ze_loader.dll, with the signature `T` from ze_api.h.
#[cfg(windows)]
fn entry<T>(lib: &Lib, name: &str) -> Result<T, String> {
    let missing = || "ze_loader.dll is missing a Level Zero entry point.".to_string();
    let c = std::ffi::CString::new(name).map_err(|_| missing())?;
    let p = unsafe { GetProcAddress(*lib, PCSTR(c.as_ptr() as *const u8)) }.ok_or_else(missing)?;
    // SAFETY: the caller names the function's signature from ze_api.h.
    Ok(unsafe { std::mem::transmute_copy::<unsafe extern "system" fn() -> isize, T>(&p) })
}

/// An entry point of libze_loader.so.1, with the signature `T` from ze_api.h.
#[cfg(target_os = "linux")]
fn entry<T: Copy>(lib: &Lib, name: &str) -> Result<T, String> {
    // SAFETY: the caller names the function's signature from ze_api.h.
    unsafe { lib.sym(name) }.map_err(|_| "libze_loader.so.1 is missing a Level Zero entry point.".to_string())
}

/// coreClockRate has no unit in the specification; Intel's NPU driver reports hertz (1,600,000,000)
/// where GPU drivers report megahertz. Values too large to be megahertz are taken as hertz.
pub fn clock_mhz(raw: u32) -> Option<f64> {
    match raw {
        0 => None,
        r if r >= 1_000_000 => Some(r as f64 / 1e6),
        r => Some(r as f64),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layouts_match_ze_api_h() {
        assert_eq!(std::mem::size_of::<DeviceProperties>(), 368);
        assert_eq!(std::mem::size_of::<LuidProperties>(), 32);
        assert_eq!(std::mem::size_of::<DriverProperties>(), 40);
    }

    /// Without Intel's NPU driver the answer says what to install; with it, every device listed has
    /// a vendor.
    #[cfg(target_os = "linux")]
    #[test]
    fn npus_on_this_machine() {
        match npus() {
            Ok(list) => assert!(list.iter().all(|n| n.vendor_id != 0), "{list:?}"),
            Err(e) => assert!(e.contains("libze_loader.so.1") || e.contains("zeInit"), "{e}"),
        }
    }

    #[test]
    fn clock_units() {
        assert_eq!(clock_mhz(1_600_000_000), Some(1600.0));
        assert_eq!(clock_mhz(2200), Some(2200.0));
        assert_eq!(clock_mhz(0), None);
    }
}
