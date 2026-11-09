//! Intel GPU sensors through the Intel Graphics Control Library (IGCL): ControlLib.dll, which the
//! Intel graphics driver installs in System32. `ctlPowerTelemetryGet` reports the GPU clock and
//! temperature, and monotonic energy counters; power is the energy delta over the driver's own
//! timestamp delta. The library is loaded at run time from System32 only (no search path, so no DLL
//! planting), read only, and needs no administrator rights. Struct layouts follow igcl_api.h for
//! IGCL 1.1; sizes are checked at compile time. Items the driver marks unsupported are listed as
//! unavailable, never filled in.

use super::{MetricInfo, Provider, UnavailableMetric};
use crate::hardware::{HardwareInfo, luid_key};
use std::ffi::c_void;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
use windows::core::{s, w};

/* ---------- C ABI, from igcl_api.h ---------- */

const CTL_RESULT_SUCCESS: u32 = 0;
const CTL_INIT_FLAG_USE_LEVEL_ZERO: u32 = 1;
/// CTL_MAKE_VERSION(1, 1): the header version these layouts come from.
const CTL_IMPL_VERSION: u32 = (1 << 16) | 1;

const UNITS_FREQUENCY_MHZ: i32 = 0;
const UNITS_TEMPERATURE_CELSIUS: i32 = 5;
const UNITS_ENERGY_JOULES: i32 = 6;
const UNITS_TIME_SECONDS: i32 = 7;

#[repr(C)]
#[derive(Default)]
struct AppId {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
#[derive(Default)]
struct InitArgs {
    size: u32,
    version: u8,
    app_version: u32,
    flags: u32,
    supported_version: u32,
    application_uid: AppId,
}

/// ctl_oc_telemetry_item_t: a value with its units and type; `value` is a C union read by `kind`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Item {
    supported: bool,
    units: i32,
    kind: i32,
    value: u64,
}

impl Item {
    fn get(&self) -> Option<f64> {
        if !self.supported {
            return None;
        }
        let b = self.value;
        Some(match self.kind {
            0 => b as u8 as i8 as f64,
            1 => b as u8 as f64,
            2 => b as u16 as i16 as f64,
            3 => b as u16 as f64,
            4 => b as u32 as i32 as f64,
            5 => b as u32 as f64,
            6 => b as i64 as f64,
            7 => b as f64,
            8 => f32::from_bits(b as u32) as f64,
            9 => f64::from_bits(b),
            _ => return None,
        })
        .filter(|v| v.is_finite())
    }

    /// The value, only when the driver reports it in the expected unit.
    fn in_units(&self, units: i32) -> Option<f64> {
        if self.units == units { self.get() } else { None }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PsuInfo {
    supported: bool,
    psu_type: i32,
    energy_counter: Item,
    voltage: Item,
}

/// ctl_power_telemetry_t.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct PowerTelemetry {
    size: u32,
    version: u8,
    time_stamp: Item,
    gpu_energy_counter: Item,
    gpu_voltage: Item,
    gpu_current_clock_frequency: Item,
    gpu_current_temperature: Item,
    global_activity_counter: Item,
    render_compute_activity_counter: Item,
    media_activity_counter: Item,
    gpu_power_limited: bool,
    gpu_temperature_limited: bool,
    gpu_current_limited: bool,
    gpu_voltage_limited: bool,
    gpu_utilization_limited: bool,
    vram: [Item; 7],
    vram_limited: [bool; 5],
    total_card_energy_counter: Item,
    psu: [PsuInfo; 5],
    fan_speed: [Item; 5],
    gpu_vr_temp: Item,
    vram_vr_temp: Item,
    sa_vr_temp: Item,
    gpu_effective_clock: Item,
    gpu_over_voltage_percent: Item,
    gpu_power_percent: Item,
    gpu_temperature_percent: Item,
    vram_read_bandwidth: Item,
    vram_write_bandwidth: Item,
}

#[repr(C)]
struct DeviceProperties {
    size: u32,
    version: u8,
    device_id: *mut c_void,
    device_id_size: u32,
    device_type: i32,
    supported_subfunction_flags: u32,
    driver_version: u64,
    firmware_version: [u64; 3],
    pci_vendor_id: u32,
    pci_device_id: u32,
    rev_id: u32,
    num_eus_per_sub_slice: u32,
    num_sub_slices_per_slice: u32,
    num_slices: u32,
    name: [u8; 100],
    graphics_adapter_properties: u32,
    frequency: u32,
    pci_subsys_id: u16,
    pci_subsys_vendor_id: u16,
    adapter_bdf: [u8; 3],
    num_xe_cores: u32,
    reserved: [u8; 108],
}

const _: () = assert!(size_of::<InitArgs>() == 36);
const _: () = assert!(size_of::<Item>() == 24);
const _: () = assert!(size_of::<PsuInfo>() == 56);
const _: () = assert!(size_of::<PowerTelemetry>() == 1024);
const _: () = assert!(size_of::<DeviceProperties>() == 320);

/// A struct the driver writes into, followed by slack: a driver that writes a newer, larger layout
/// overruns into the slack instead of the stack.
#[repr(C)]
struct Slack<T> {
    v: T,
    _slack: [u8; 1024],
}

type Handle = *mut c_void;
type InitFn = unsafe extern "C" fn(*mut InitArgs, *mut Handle) -> u32;
type CloseFn = unsafe extern "C" fn(Handle) -> u32;
type EnumerateFn = unsafe extern "C" fn(Handle, *mut u32, *mut Handle) -> u32;
type PropertiesFn = unsafe extern "C" fn(Handle, *mut DeviceProperties) -> u32;
type TelemetryFn = unsafe extern "C" fn(Handle, *mut PowerTelemetry) -> u32;

/// The loaded library and an initialised API handle. The DLL stays loaded for the life of the app.
struct Api {
    handle: Handle,
    close: CloseFn,
    telemetry: TelemetryFn,
}

impl Drop for Api {
    fn drop(&mut self) {
        unsafe {
            (self.close)(self.handle);
        }
    }
}

struct Device {
    handle: Handle,
    /// The DXGI LUID key, as in the other GPU metric ids.
    luid: String,
    name: String,
    version: u8,
}

fn open() -> Result<(Api, Vec<Device>), String> {
    let lib = unsafe { LoadLibraryExW(w!("ControlLib.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
        .map_err(|_| "No Intel graphics driver control library (ControlLib.dll) in System32.".to_string())?;
    type Proc = unsafe extern "system" fn() -> isize;
    let sym = |name| unsafe { GetProcAddress(lib, name) }.ok_or_else(|| "ControlLib.dll lacks an expected function.".to_string());
    // The signatures are igcl_api.h's; GetProcAddress returns an untyped pointer.
    let (init, close, enumerate, properties, telemetry) = unsafe {
        (
            std::mem::transmute::<Proc, InitFn>(sym(s!("ctlInit"))?),
            std::mem::transmute::<Proc, CloseFn>(sym(s!("ctlClose"))?),
            std::mem::transmute::<Proc, EnumerateFn>(sym(s!("ctlEnumerateDevices"))?),
            std::mem::transmute::<Proc, PropertiesFn>(sym(s!("ctlGetDeviceProperties"))?),
            std::mem::transmute::<Proc, TelemetryFn>(sym(s!("ctlPowerTelemetryGet"))?),
        )
    };
    let mut args = InitArgs { size: size_of::<InitArgs>() as u32, app_version: CTL_IMPL_VERSION, flags: CTL_INIT_FLAG_USE_LEVEL_ZERO, ..Default::default() };
    let mut handle: Handle = std::ptr::null_mut();
    let r = unsafe { init(&mut args, &mut handle) };
    if r != CTL_RESULT_SUCCESS || handle.is_null() {
        return Err(format!("ctlInit failed (0x{r:08x})."));
    }
    let api = Api { handle, close, telemetry };
    if args.supported_version >> 16 != CTL_IMPL_VERSION >> 16 {
        return Err(format!("The driver's IGCL is version {}.{}; MachLume Studio reads version 1.x layouts only.", args.supported_version >> 16, args.supported_version & 0xffff));
    }
    let mut count = 0u32;
    let r = unsafe { enumerate(handle, &mut count, std::ptr::null_mut()) };
    if r != CTL_RESULT_SUCCESS || count == 0 {
        return Err(format!("IGCL found no Intel GPU (ctlEnumerateDevices 0x{r:08x}, {count} devices)."));
    }
    let mut handles: Vec<Handle> = vec![std::ptr::null_mut(); count as usize];
    if unsafe { enumerate(handle, &mut count, handles.as_mut_ptr()) } != CTL_RESULT_SUCCESS {
        return Err("ctlEnumerateDevices failed.".into());
    }
    handles.truncate(count as usize);
    let mut devices = Vec::new();
    for h in handles.into_iter().filter(|h| !h.is_null()) {
        // On Windows the device id is the adapter LUID: LowPart then HighPart.
        let mut luid = [0u32; 2];
        let mut p: Box<Slack<DeviceProperties>> = Box::new(unsafe { std::mem::zeroed() });
        p.v.size = size_of::<DeviceProperties>() as u32;
        p.v.device_id = luid.as_mut_ptr().cast();
        p.v.device_id_size = 8;
        if unsafe { properties(h, &mut p.v) } != CTL_RESULT_SUCCESS || p.v.device_type != 1 {
            continue;
        }
        let end = p.v.name.iter().position(|&c| c == 0).unwrap_or(p.v.name.len());
        let name = String::from_utf8_lossy(&p.v.name[..end]).trim().to_string();
        // Ask for the newer layout first (it adds the effective clock), then fall back.
        let version = [1u8, 0].into_iter().find(|&v| read(&api, h, v).is_some());
        if let Some(version) = version {
            devices.push(Device { handle: h, luid: luid_key(luid[1] as i32, luid[0]), name, version });
        }
    }
    if devices.is_empty() {
        return Err("The Intel driver reports no power telemetry for this GPU (ctlPowerTelemetryGet failed).".into());
    }
    Ok((api, devices))
}

fn read(api: &Api, device: Handle, version: u8) -> Option<PowerTelemetry> {
    let mut t: Box<Slack<PowerTelemetry>> = Box::new(unsafe { std::mem::zeroed() });
    t.v.size = size_of::<PowerTelemetry>() as u32;
    t.v.version = version;
    let r = unsafe { (api.telemetry)(device, &mut t.v) };
    (r == CTL_RESULT_SUCCESS).then_some(t.v)
}

/* ---------- Provider ---------- */

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Clock,
    Temperature,
    Power,
}

struct Route {
    device: usize,
    kind: Kind,
}

pub struct IgclProvider {
    api: Option<Api>,
    devices: Vec<Device>,
    routes: Vec<Route>,
    /// Last (timestamp s, energy J) per device, for power.
    last_energy: Vec<Option<(f64, f64)>>,
    metrics: Vec<MetricInfo>,
    unavailable: Vec<UnavailableMetric>,
}

// The handles are only used from the sampler thread that owns the provider.
unsafe impl Send for IgclProvider {}

const SOURCE: &str = "Intel Graphics Control Library, ctlPowerTelemetryGet (ControlLib.dll from the Intel driver)";

impl IgclProvider {
    pub fn new(hw: &HardwareInfo) -> Self {
        let mut p = IgclProvider { api: None, devices: Vec::new(), routes: Vec::new(), last_energy: Vec::new(), metrics: Vec::new(), unavailable: Vec::new() };
        let intel = hw.gpus.iter().any(|g| !g.software && g.vendor_id == 0x8086);
        if !intel {
            p.missing("GPU clock, temperature and power", "No Intel GPU here; the NVIDIA (NVML) and AMD (SMI) adapters are not built yet.");
            return p;
        }
        let (api, devices) = match open() {
            Ok(x) => x,
            Err(e) => {
                p.missing("GPU clock, temperature and power", &e);
                return p;
            }
        };
        for (d, dev) in devices.iter().enumerate() {
            let label = hw.gpus.iter().find(|g| g.luid == dev.luid).map(|g| g.name.clone()).unwrap_or_else(|| dev.name.clone());
            let Some(t) = read(&api, dev.handle, dev.version) else { continue };
            let clock = t.gpu_current_clock_frequency.in_units(UNITS_FREQUENCY_MHZ).is_some();
            let temp = t.gpu_current_temperature.in_units(UNITS_TEMPERATURE_CELSIUS).is_some_and(|c| c > 0.0);
            let energy = t.gpu_energy_counter.in_units(UNITS_ENERGY_JOULES).is_some() && t.time_stamp.in_units(UNITS_TIME_SECONDS).is_some();
            if clock {
                p.add(d, Kind::Clock, &format!("gpu.{}.clock", dev.luid), &format!("{label} clock"), "MHz", "Instantaneous GPU frequency the driver reports.");
            } else {
                p.missing(&format!("{label} clock"), "The driver marks the GPU frequency unsupported.");
            }
            if temp {
                p.add(d, Kind::Temperature, &format!("gpu.{}.temp", dev.luid), &format!("{label} temperature"), "°C", "The GPU's hottest sensor, as the driver reports it.");
            } else {
                p.missing(&format!("{label} temperature"), "The driver marks the GPU temperature unsupported on this GPU.");
            }
            if energy {
                p.add(d, Kind::Power, &format!("gpu.{}.power", dev.luid), &format!("{label} power"), "W", "Energy-counter delta over the driver's timestamp delta. On an integrated GPU this is the graphics share of package power.");
            } else {
                p.missing(&format!("{label} power"), "The driver marks the GPU energy counter unsupported.");
            }
        }
        p.last_energy = vec![None; devices.len()];
        p.api = Some(api);
        p.devices = devices;
        p
    }

    fn add(&mut self, device: usize, kind: Kind, id: &str, label: &str, unit: &str, note: &str) {
        self.metrics.push(MetricInfo { id: id.into(), label: label.into(), group: "gpu-sensor".into(), unit: unit.into(), source: SOURCE.into(), note: Some(note.into()) });
        self.routes.push(Route { device, kind });
    }

    fn missing(&mut self, label: &str, reason: &str) {
        self.unavailable.push(UnavailableMetric { label: label.into(), group: "gpu-sensor".into(), source: SOURCE.into(), reason: reason.into() });
    }

    /// One reading per device, for the command-line probe: every item the driver reports, raw.
    pub fn describe(&self) -> Vec<String> {
        let Some(api) = &self.api else { return self.unavailable.iter().map(|u| format!("{}: {}", u.label, u.reason)).collect() };
        let mut out = Vec::new();
        for dev in &self.devices {
            out.push(format!("{} ({}), telemetry version {}", dev.name, dev.luid, dev.version));
            let Some(t) = read(api, dev.handle, dev.version) else { continue };
            for (name, it) in [
                ("timeStamp", t.time_stamp),
                ("gpuEnergyCounter", t.gpu_energy_counter),
                ("gpuVoltage", t.gpu_voltage),
                ("gpuCurrentClockFrequency", t.gpu_current_clock_frequency),
                ("gpuCurrentTemperature", t.gpu_current_temperature),
                ("globalActivityCounter", t.global_activity_counter),
                ("renderComputeActivityCounter", t.render_compute_activity_counter),
                ("mediaActivityCounter", t.media_activity_counter),
                ("totalCardEnergyCounter", t.total_card_energy_counter),
                ("gpuEffectiveClock", t.gpu_effective_clock),
                ("gpuPowerPercent", t.gpu_power_percent),
                ("gpuTemperaturePercent", t.gpu_temperature_percent),
            ] {
                out.push(format!("  {name:<30} supported={:<5} units={:<2} type={:<2} value={:?}", it.supported, it.units, it.kind, it.get()));
            }
            out.push(format!(
                "  limited: power={} temperature={} current={} voltage={} utilisation={}",
                t.gpu_power_limited, t.gpu_temperature_limited, t.gpu_current_limited, t.gpu_voltage_limited, t.gpu_utilization_limited
            ));
        }
        out
    }
}

impl Provider for IgclProvider {
    fn name(&self) -> &'static str {
        "The Intel GPU sensors (Intel GPU Control Library)"
    }

    fn metrics(&self) -> &[MetricInfo] {
        &self.metrics
    }

    fn unavailable(&self) -> &[UnavailableMetric] {
        &self.unavailable
    }

    fn sample(&mut self, out: &mut Vec<Option<f64>>) {
        let Some(api) = &self.api else { return };
        let readings: Vec<Option<PowerTelemetry>> = self.devices.iter().map(|d| read(api, d.handle, d.version)).collect();
        let mut power: Vec<Option<f64>> = vec![None; self.devices.len()];
        for (d, r) in readings.iter().enumerate() {
            let now = r.and_then(|t| Some((t.time_stamp.in_units(UNITS_TIME_SECONDS)?, t.gpu_energy_counter.in_units(UNITS_ENERGY_JOULES)?)));
            if let (Some((t1, e1)), Some((t0, e0))) = (now, self.last_energy[d]) {
                // A counter that went backwards (wrapped or reset) gives no value this time.
                if t1 > t0 && e1 >= e0 {
                    power[d] = Some((e1 - e0) / (t1 - t0));
                }
            }
            if now.is_some() {
                self.last_energy[d] = now;
            }
        }
        for route in &self.routes {
            let t = readings[route.device];
            out.push(match route.kind {
                Kind::Clock => t.and_then(|t| t.gpu_current_clock_frequency.in_units(UNITS_FREQUENCY_MHZ)),
                Kind::Temperature => t.and_then(|t| t.gpu_current_temperature.in_units(UNITS_TEMPERATURE_CELSIUS)).filter(|&c| c > 0.0),
                Kind::Power => power[route.device],
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn union_values_read_by_type() {
        let it = |kind, value| Item { supported: true, units: 0, kind, value };
        assert_eq!(it(9, 1.5f64.to_bits()).get(), Some(1.5));
        assert_eq!(it(8, 2.5f32.to_bits() as u64).get(), Some(2.5));
        assert_eq!(it(5, 0xffff_ffff_0000_0010).get(), Some(16.0));
        assert_eq!(it(4, (-3i32) as u32 as u64).get(), Some(-3.0));
        assert_eq!(Item { supported: false, ..it(9, 1.0f64.to_bits()) }.get(), None);
        assert_eq!(it(9, f64::NAN.to_bits()).get(), None);
        assert_eq!(it(9, 1.0f64.to_bits()).in_units(UNITS_ENERGY_JOULES), None);
    }
}
