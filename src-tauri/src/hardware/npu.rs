//! NPU discovery. NPUs are compute-only devices (Microsoft Compute Driver Model, MCDM), so DXGI,
//! which lists graphics adapters, never returns them. Three Windows sources are read and merged:
//! - DXCore adapters that declare `DXCORE_HARDWARE_TYPE_ATTRIBUTE_NPU` (the attribute Task Manager
//!   labels NPUs by), with their LUID, PCI IDs and memory sizes. Lists for the ML and core-compute
//!   attributes are read too, for Windows builds without hardware types; graphics adapters are skipped.
//! - Plug and Play devices of the ComputeAccelerator setup class, which MCDM drivers must declare,
//!   with name, manufacturer, driver and status.
//! - Present PCI devices whose IDs are NPUs according to the vendors' own drivers, so an NPU whose
//!   driver is missing or broken is still reported, with its problem.
//!
//! An NPU is never inferred from the CPU model; the processor only selects the vendor's published
//! peak figure for an NPU that was found. Nothing here needs administrator rights.

use super::npu_specs::{self, PublishedPeak};
#[cfg(windows)]
use super::luid_key;
use super::vendor_name;
use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NpuDriver {
    pub provider: Option<String>,
    pub version: Option<String>,
    /// "2026-04-28".
    pub date: Option<String>,
    pub inf: Option<String>,
    pub service: Option<String>,
    /// The driver's key under HKLM\SYSTEM\CurrentControlSet\Control\Class, "{guid}\0000".
    #[serde(skip)]
    pub key: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NpuInfo {
    pub name: String,
    pub vendor: String,
    pub vendor_id: u32,
    pub device_id: u32,
    /// Subsystem vendor and device, "17aa:381d", when known.
    pub subsystem: Option<String>,
    pub revision: Option<u32>,
    /// "npu" when a source identifies the device as an NPU; "accelerator" for any other compute-only
    /// device in the ComputeAccelerator class.
    pub kind: String,
    /// The NPU generation from its PCI ID, for example "Meteor Lake generation".
    pub generation: Option<String>,
    pub instance_id: Option<String>,
    pub hardware_ids: Vec<String>,
    /// Matches the "luid_0x..._0x..." keys of telemetry metrics; DXCore adapters only.
    pub luid: Option<String>,
    pub driver: NpuDriver,
    /// "working", "no-driver", "disabled", "problem" or "unknown".
    pub status: String,
    pub status_detail: String,
    pub problem_code: Option<u32>,
    pub dedicated_memory_bytes: Option<u64>,
    pub shared_memory_bytes: Option<u64>,
    /// Each source that identified the device, in words.
    pub identified_by: Vec<String>,
    /// DXCore runtime attributes the driver declares ("D3D12 machine learning", ...). Declared is
    /// not the same as working: the NPU check tests them.
    pub dx_attributes: Vec<String>,
    /// The processor vendor's published peak, when this NPU is the processor's own.
    pub published_peak: Option<PublishedPeak>,
}

/// PCI IDs that are NPUs, from the vendors' drivers: Intel's Windows NPU driver (npu.inf, version
/// 32.0.100.4778) and Linux's ivpu_drv.h, and AMD's Linux amdxdna_pci_drv.c. The generation names
/// follow those drivers' own labels.
const NPU_PCI: &[(u32, u32, &str)] = &[
    (0x8086, 0x7d1d, "Meteor Lake generation"),
    (0x8086, 0xad1d, "Arrow Lake generation"),
    (0x8086, 0x643e, "Lunar Lake generation"),
    (0x8086, 0xb03e, "Panther Lake generation"),
    (0x8086, 0xfd3e, "Wildcat Lake generation"),
    (0x8086, 0xd71d, "Nova Lake generation"),
    (0x1022, 0x1502, "XDNA (amdxdna NPU1)"),
    (0x1022, 0x17f0, "XDNA 2 (amdxdna NPU4 to NPU6)"),
    (0x1022, 0x17f2, "amdxdna NPU3"),
    (0x1022, 0x17f3, "amdxdna NPU3, virtual function"),
    (0x1022, 0x1b0b, "amdxdna NPU3"),
    (0x1022, 0x1b0c, "amdxdna NPU3, virtual function"),
];

pub fn npu_generation(vendor_id: u32, device_id: u32) -> Option<&'static str> {
    NPU_PCI.iter().find(|(v, d, _)| *v == vendor_id && *d == device_id).map(|r| r.2)
}

/// Vendor and device (and subsystem, revision) from a Plug and Play hardware ID. PCI IDs are hex
/// ("PCI\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05"). ACPI vendors are four letters, packed
/// little-endian as DXCore reports them ("ACPI\VEN_QCOM&DEV_0D0A" or "ACPI\QCOM0D0A" give 0x4D4F4351).
#[derive(Debug, Default, PartialEq, Clone, Copy)]
pub struct HwId {
    pub vendor: u32,
    pub device: u32,
    /// SUBSYS_ddddvvvv: subsystem device in the high half, subsystem vendor in the low half.
    pub subsys: Option<u32>,
    pub rev: Option<u32>,
}

pub fn parse_hwid(id: &str) -> Option<HwId> {
    let u = id.to_ascii_uppercase();
    let field = |key: &str, len: usize| -> Option<&str> {
        let i = u.find(key)? + key.len();
        u.get(i..i + len).filter(|s| !s.is_empty())
    };
    let pack = |s: &str| -> u32 { s.bytes().enumerate().fold(0u32, |acc, (i, b)| acc | ((b as u32) << (8 * i))) };
    let hex4 = |s: &str| s.len() == 4 && s.chars().all(|c| c.is_ascii_hexdigit());
    let (ven, dev) = match (field("VEN_", 4), field("DEV_", 4)) {
        (Some(v), Some(d)) => (v.to_string(), d.to_string()),
        _ => {
            // "ACPI\QCOM0D0A": four-letter vendor, four hex digits of device.
            let core = u.strip_prefix("ACPI\\")?.get(..8)?;
            (core.get(..4)?.to_string(), core.get(4..)?.to_string())
        }
    };
    let vendor = if hex4(&ven) { u32::from_str_radix(&ven, 16).ok()? } else { pack(&ven) };
    let device = u32::from_str_radix(&dev, 16).ok()?;
    let subsys = field("SUBSYS_", 8).and_then(|s| u32::from_str_radix(s, 16).ok());
    let rev = field("REV_", 2).and_then(|s| u32::from_str_radix(s, 16).ok());
    Some(HwId { vendor, device, subsys, rev })
}

/// "17aa:381d" (subsystem vendor:device) from SUBSYS_ddddvvvv.
pub fn subsystem_label(subsys: u32) -> String {
    format!("{:04x}:{:04x}", subsys & 0xffff, subsys >> 16)
}

/// Device Manager problem codes (CM_PROB_*) in words.
pub fn problem_text(code: u32) -> String {
    match code {
        1 => "Windows has not configured the device.".into(),
        10 => "The driver failed to start.".into(),
        18 => "The driver needs to be reinstalled.".into(),
        22 => "The device is disabled in Device Manager.".into(),
        28 => "No driver is installed for this device.".into(),
        31 => "Windows could not load the driver.".into(),
        39 => "The driver is missing or corrupted.".into(),
        43 => "The driver stopped the device after reporting a problem.".into(),
        52 => "The driver is not digitally signed.".into(),
        c => format!("Device Manager reports problem code {c}."),
    }
}

pub fn status_from_problem(code: u32) -> &'static str {
    match code {
        28 => "no-driver",
        22 => "disabled",
        _ => "problem",
    }
}

/// The vendor whose NPU figure a processor carries: the CPUID vendor, or Qualcomm for Snapdragon.
pub fn cpu_npu_vendor(cpu_vendor: &str, brand: &str) -> &'static str {
    let b = brand.to_ascii_uppercase();
    match cpu_vendor {
        "GenuineIntel" => "Intel",
        "AuthenticAMD" => "AMD",
        _ if b.contains("SNAPDRAGON") || b.contains("QUALCOMM") => "Qualcomm",
        _ if b.contains("INTEL") => "Intel",
        _ if b.contains("AMD") => "AMD",
        _ => "",
    }
}

/// Fills in the published peak for NPUs that belong to the processor. When none was found but the
/// processor's vendor lists an NPU for it, that figure is returned so the UI can say what is missing.
pub fn attach_published_peaks(npus: &mut [NpuInfo], cpu_vendor: &str, brand: &str) -> Option<PublishedPeak> {
    let own = cpu_npu_vendor(cpu_vendor, brand);
    for n in npus.iter_mut() {
        if n.kind == "npu" && n.vendor == own {
            n.published_peak = npu_specs::published_peak(brand, &n.vendor);
        }
    }
    if npus.iter().any(|n| n.kind == "npu") { None } else { npu_specs::published_peak(brand, own) }
}

/// One DXCore adapter that is not a graphics adapter.
#[derive(Debug, Default, Clone)]
pub struct DxAdapter {
    pub luid: String,
    pub luid_raw: (i32, u32),
    pub description: String,
    pub hw: HwId,
    pub npu_type: bool,
    pub accelerator_type: bool,
    pub ml: bool,
    pub core_compute: bool,
    pub dedicated: u64,
    pub shared: u64,
}

/// One Plug and Play device that may be an NPU.
#[derive(Debug, Default, Clone)]
pub struct PnpDevice {
    pub instance_id: String,
    pub name: String,
    pub manufacturer: Option<String>,
    pub hardware_ids: Vec<String>,
    pub compute_class: bool,
    pub driver: NpuDriver,
    pub problem: Option<u32>,
    pub started: bool,
}

/// Merges the sources into one entry per device. Pure, so it is tested without hardware.
pub fn merge(dx: Vec<DxAdapter>, pnp: Vec<PnpDevice>, class_label: &str) -> Vec<NpuInfo> {
    let mut out: Vec<NpuInfo> = Vec::new();
    let mut used = vec![false; dx.len()];
    for p in &pnp {
        let id = p.hardware_ids.iter().find_map(|h| parse_hwid(h)).unwrap_or_default();
        let generation = npu_generation(id.vendor, id.device);
        let mut evidence = Vec::new();
        if p.compute_class {
            evidence.push(format!("Windows device class ComputeAccelerator ({class_label})"));
        }
        if let Some(g) = generation {
            evidence.push(format!("PCI ID {:04X}:{:04X} is an NPU in {}'s own driver ({g})", id.vendor, id.device, vendor_name(id.vendor)));
        }
        // The DXCore adapter for this device: same IDs, and the same subsystem when both report one.
        let k = dx.iter().enumerate().position(|(k, a)| {
            !used[k] && a.hw.vendor == id.vendor && a.hw.device == id.device && match (a.hw.subsys, id.subsys) {
                (Some(x), Some(y)) => x == y,
                _ => true,
            }
        });
        let a = k.map(|k| {
            used[k] = true;
            &dx[k]
        });
        let mut n = NpuInfo {
            name: if p.name.is_empty() { a.map(|a| a.description.clone()).unwrap_or_default() } else { p.name.clone() },
            vendor: vendor_name(id.vendor).to_string(),
            vendor_id: id.vendor,
            device_id: id.device,
            subsystem: id.subsys.map(subsystem_label),
            revision: id.rev,
            generation: generation.map(str::to_string),
            instance_id: Some(p.instance_id.clone()),
            hardware_ids: p.hardware_ids.clone(),
            driver: p.driver.clone(),
            ..Default::default()
        };
        if n.vendor == "Unknown"
            && let Some(m) = &p.manufacturer
        {
            n.vendor = m.clone();
        }
        match (p.problem, p.started) {
            (Some(c), _) if c != 0 => {
                n.status = status_from_problem(c).into();
                n.status_detail = problem_text(c);
                n.problem_code = Some(c);
            }
            (_, true) => {
                n.status = "working".into();
                n.status_detail = "The driver is loaded and the device is started.".into();
            }
            _ => {
                n.status = "unknown".into();
                n.status_detail = "Windows reports no problem, but the device is not started.".into();
            }
        }
        if let Some(a) = a {
            apply_dx(&mut n, a, &mut evidence);
        }
        n.kind = if generation.is_some() || a.is_some_and(|a| a.npu_type) { "npu" } else { "accelerator" }.into();
        n.identified_by = evidence;
        out.push(n);
    }
    // DXCore adapters with no Plug and Play entry (the device query was refused, for example).
    for (k, a) in dx.iter().enumerate() {
        if used[k] || !(a.npu_type || a.accelerator_type || a.ml || a.core_compute) {
            continue;
        }
        let generation = npu_generation(a.hw.vendor, a.hw.device);
        let mut evidence = Vec::new();
        let mut n = NpuInfo {
            name: a.description.clone(),
            vendor: vendor_name(a.hw.vendor).to_string(),
            vendor_id: a.hw.vendor,
            device_id: a.hw.device,
            subsystem: a.hw.subsys.map(subsystem_label),
            revision: a.hw.rev,
            generation: generation.map(str::to_string),
            status: "working".into(),
            status_detail: "DXCore lists the adapter, so its driver is loaded.".into(),
            ..Default::default()
        };
        if let Some(g) = generation {
            evidence.push(format!("PCI ID {:04X}:{:04X} is an NPU in {}'s own driver ({g})", a.hw.vendor, a.hw.device, n.vendor));
        }
        apply_dx(&mut n, a, &mut evidence);
        n.kind = if a.npu_type || generation.is_some() { "npu" } else { "accelerator" }.into();
        n.identified_by = evidence;
        out.push(n);
    }
    // NPUs first, then by name, so the order is stable.
    out.sort_by(|a, b| (a.kind != "npu", &a.name).cmp(&(b.kind != "npu", &b.name)));
    out
}

fn apply_dx(n: &mut NpuInfo, a: &DxAdapter, evidence: &mut Vec<String>) {
    n.luid = Some(a.luid.clone());
    n.dedicated_memory_bytes = Some(a.dedicated);
    n.shared_memory_bytes = Some(a.shared);
    if a.npu_type {
        evidence.push("DXCore hardware type NPU, declared by the driver".into());
    } else if a.accelerator_type {
        evidence.push("DXCore hardware type compute accelerator".into());
    } else {
        evidence.push("DXCore compute-only adapter (no graphics)".into());
    }
    if a.ml {
        n.dx_attributes.push("D3D12 machine learning (DirectML)".into());
    }
    if a.core_compute {
        n.dx_attributes.push("D3D12 core compute".into());
    }
}

#[cfg(windows)]
pub use win::discover;

#[cfg(windows)]
mod win {
    use super::*;
    use windows::Win32::Devices::DeviceAndDriverInstallation::*;
    use windows::Win32::Devices::Properties::*;
    use windows::Win32::Foundation::{DEVPROPKEY, FILETIME, LUID, SYSTEMTIME};
    use windows::Win32::Graphics::DXCore::*;
    use windows::Win32::System::Time::FileTimeToSystemTime;
    use windows::core::{GUID, PCWSTR, w};

    pub const COMPUTE_ACCELERATOR_CLASS: GUID = GUID::from_u128(0xf01a9d53_3ff6_48d2_9f97_c8a7004be10c);
    pub const HW_NPU: GUID = GUID::from_u128(0xd46140c4_add7_451b_9e56_06fe8c3b58ed);
    pub const HW_GPU: GUID = GUID::from_u128(0xb69eb219_3ded_4464_979f_a00bd4687006);
    pub const HW_COMPUTE_ACCELERATOR: GUID = GUID::from_u128(0xe0b195da_58ef_4a22_90f1_1f28169cab8d);
    pub const GENERIC_ML: GUID = GUID::from_u128(0xb71b0d41_1088_422f_a27c_0250b7d3a988);

    /// NPUs and other compute accelerators on this PC, and any discovery problems.
    pub fn discover() -> (Vec<NpuInfo>, Vec<String>) {
        let mut notes = Vec::new();
        let dx = match dxcore_adapters() {
            Ok(v) => v,
            Err(e) => {
                notes.push(format!("DXCore adapters unavailable ({e}); NPUs are identified from Plug and Play only, without live telemetry."));
                Vec::new()
            }
        };
        let label = class_description(&COMPUTE_ACCELERATOR_CLASS).unwrap_or_else(|| "Neural processors".into());
        let pnp = pnp_devices(&mut notes);
        (merge(dx, pnp, &label), notes)
    }

    /// Hardware DXCore adapters that are not graphics adapters, read from one list per attribute
    /// (a list is the intersection of its attributes, so they are queried one at a time).
    pub fn dxcore_adapters() -> windows::core::Result<Vec<DxAdapter>> {
        let factory: IDXCoreAdapterFactory = unsafe { DXCoreCreateAdapterFactory()? };
        let mut out: Vec<DxAdapter> = Vec::new();
        for attr in [HW_NPU, HW_COMPUTE_ACCELERATOR, GENERIC_ML, DXCORE_ADAPTER_ATTRIBUTE_D3D12_CORE_COMPUTE] {
            // Older Windows builds do not know the hardware-type attributes and return no list.
            let Ok(list) = (unsafe { factory.CreateAdapterList::<IDXCoreAdapterList>(&[attr]) }) else { continue };
            for i in 0..unsafe { list.GetAdapterCount() } {
                let Ok(a) = (unsafe { list.GetAdapter::<IDXCoreAdapter>(i) }) else { continue };
                let Some(d) = describe(&a) else { continue };
                if !out.iter().any(|o| o.luid == d.luid) {
                    out.push(d);
                }
            }
        }
        Ok(out)
    }

    fn prop<T: Default + Copy>(a: &IDXCoreAdapter, p: u32) -> Option<T> {
        let p = DXCoreAdapterProperty(p);
        if !unsafe { a.IsPropertySupported(p) } {
            return None;
        }
        let mut v = T::default();
        unsafe { a.GetProperty(p, std::mem::size_of::<T>(), &mut v as *mut T as *mut _) }.ok().map(|_| v)
    }

    fn describe(a: &IDXCoreAdapter) -> Option<DxAdapter> {
        let has = |g: &GUID| unsafe { a.IsAttributeSupported(g) };
        // Graphics adapters are DXGI's (hardware.rs); the software renderer is not a device.
        if has(&HW_GPU) || has(&DXCORE_ADAPTER_ATTRIBUTE_D3D12_GRAPHICS) || has(&DXCORE_ADAPTER_ATTRIBUTE_D3D11_GRAPHICS) {
            return None;
        }
        if prop::<u8>(a, 11) != Some(1) {
            return None;
        }
        let luid: LUID = prop(a, 0)?;
        let mut description = String::new();
        if let Ok(n) = unsafe { a.GetPropertySize(DXCoreAdapterProperty(2)) } {
            let mut buf = vec![0u8; n];
            if unsafe { a.GetProperty(DXCoreAdapterProperty(2), n, buf.as_mut_ptr() as *mut _) }.is_ok() {
                description = String::from_utf8_lossy(&buf).trim_end_matches('\0').trim().to_string();
            }
        }
        let hw = match prop::<DXCoreHardwareIDParts>(a, 14) {
            Some(p) => HwId { vendor: p.vendorID, device: p.deviceID, subsys: Some((p.subSystemID << 16) | p.subVendorID), rev: Some(p.revisionID) },
            None => {
                let h: DXCoreHardwareID = prop(a, 3)?;
                HwId { vendor: h.vendorID, device: h.deviceID, subsys: Some(h.subSysID), rev: Some(h.revision) }
            }
        };
        Some(DxAdapter {
            luid: luid_key(luid.HighPart, luid.LowPart),
            luid_raw: (luid.HighPart, luid.LowPart),
            description,
            hw,
            npu_type: has(&HW_NPU),
            accelerator_type: has(&HW_COMPUTE_ACCELERATOR),
            ml: has(&GENERIC_ML),
            core_compute: has(&DXCORE_ADAPTER_ATTRIBUTE_D3D12_CORE_COMPUTE),
            dedicated: prop::<u64>(a, 7).unwrap_or(0),
            shared: prop::<u64>(a, 9).unwrap_or(0),
        })
    }

    fn class_description(guid: &GUID) -> Option<String> {
        let mut buf = [0u16; 256];
        unsafe { SetupDiGetClassDescriptionW(guid, &mut buf, None) }.ok()?;
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end])).filter(|s| !s.is_empty())
    }

    /// Present ComputeAccelerator devices, and present PCI devices whose IDs are known NPUs (in any
    /// class, or none when no driver is installed).
    fn pnp_devices(notes: &mut Vec<String>) -> Vec<PnpDevice> {
        let mut out: Vec<PnpDevice> = Vec::new();
        let sets: [(Option<*const GUID>, PCWSTR, SETUP_DI_GET_CLASS_DEVS_FLAGS, bool); 2] =
            [(Some(&COMPUTE_ACCELERATOR_CLASS), PCWSTR::null(), DIGCF_PRESENT, true), (None, w!("PCI"), DIGCF_PRESENT | DIGCF_ALLCLASSES, false)];
        for (guid, enumerator, flags, compute_class) in sets {
            let set = match unsafe { SetupDiGetClassDevsW(guid, enumerator, None, flags) } {
                Ok(s) => s,
                Err(e) => {
                    notes.push(format!("Plug and Play device list unavailable: {e}"));
                    continue;
                }
            };
            let mut i = 0;
            loop {
                let mut data = SP_DEVINFO_DATA { cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32, ..Default::default() };
                if unsafe { SetupDiEnumDeviceInfo(set, i, &mut data) }.is_err() {
                    break;
                }
                i += 1;
                let hardware_ids = string_list(set, &data, &DEVPKEY_Device_HardwareIds);
                if !compute_class && !hardware_ids.iter().filter_map(|h| parse_hwid(h)).any(|h| npu_generation(h.vendor, h.device).is_some()) {
                    continue;
                }
                let instance_id = string(set, &data, &DEVPKEY_Device_InstanceId).unwrap_or_default();
                if let Some(e) = out.iter_mut().find(|d| d.instance_id == instance_id) {
                    e.compute_class |= compute_class;
                    continue;
                }
                let (mut status, mut problem) = (CM_DEVNODE_STATUS_FLAGS(0), CM_PROB(0));
                let ok = unsafe { CM_Get_DevNode_Status(&mut status, &mut problem, data.DevInst, 0) } == CR_SUCCESS;
                out.push(PnpDevice {
                    name: string(set, &data, &DEVPKEY_Device_FriendlyName).or_else(|| string(set, &data, &DEVPKEY_Device_DeviceDesc)).unwrap_or_default(),
                    manufacturer: string(set, &data, &DEVPKEY_Device_Manufacturer),
                    hardware_ids,
                    compute_class,
                    driver: NpuDriver {
                        provider: string(set, &data, &DEVPKEY_Device_DriverProvider),
                        version: string(set, &data, &DEVPKEY_Device_DriverVersion),
                        date: filetime(set, &data, &DEVPKEY_Device_DriverDate),
                        inf: string(set, &data, &DEVPKEY_Device_DriverInfPath),
                        service: string(set, &data, &DEVPKEY_Device_Service),
                        key: string(set, &data, &DEVPKEY_Device_Driver),
                    },
                    problem: ok.then_some(if status.0 & DN_HAS_PROBLEM.0 != 0 { problem.0 } else { 0 }),
                    started: ok && status.0 & DN_STARTED.0 != 0,
                    instance_id,
                });
            }
            unsafe {
                let _ = SetupDiDestroyDeviceInfoList(set);
            }
        }
        out
    }

    fn raw(set: HDEVINFO, data: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<(DEVPROPTYPE, Vec<u8>)> {
        let mut ty = DEVPROPTYPE(0);
        let mut size = 0u32;
        let _ = unsafe { SetupDiGetDevicePropertyW(set, data, key, &mut ty, None, Some(&mut size), 0) };
        if size == 0 {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        unsafe { SetupDiGetDevicePropertyW(set, data, key, &mut ty, Some(&mut buf), None, 0) }.ok()?;
        Some((ty, buf))
    }

    fn utf16(buf: &[u8]) -> Vec<u16> {
        buf.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect()
    }

    fn string(set: HDEVINFO, data: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<String> {
        let (ty, buf) = raw(set, data, key)?;
        if ty != DEVPROP_TYPE_STRING {
            return None;
        }
        let w = utf16(&buf);
        let end = w.iter().position(|&c| c == 0).unwrap_or(w.len());
        Some(String::from_utf16_lossy(&w[..end]).trim().to_string()).filter(|s| !s.is_empty())
    }

    fn string_list(set: HDEVINFO, data: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Vec<String> {
        let Some((ty, buf)) = raw(set, data, key) else { return Vec::new() };
        if ty != DEVPROP_TYPE_STRING_LIST {
            return Vec::new();
        }
        utf16(&buf).split(|&c| c == 0).filter(|s| !s.is_empty()).map(String::from_utf16_lossy).collect()
    }

    fn filetime(set: HDEVINFO, data: &SP_DEVINFO_DATA, key: &DEVPROPKEY) -> Option<String> {
        let (ty, buf) = raw(set, data, key)?;
        if ty != DEVPROP_TYPE_FILETIME || buf.len() < 8 {
            return None;
        }
        let v = u64::from_le_bytes(buf[..8].try_into().ok()?);
        let ft = FILETIME { dwLowDateTime: v as u32, dwHighDateTime: (v >> 32) as u32 };
        let mut st = SYSTEMTIME::default();
        unsafe { FileTimeToSystemTime(&ft, &mut st) }.ok()?;
        Some(format!("{:04}-{:02}-{:02}", st.wYear, st.wMonth, st.wDay))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pci_and_acpi_ids() {
        let h = parse_hwid(r"PCI\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05").unwrap();
        assert_eq!((h.vendor, h.device, h.subsys, h.rev), (0x8086, 0x7d1d, Some(0x381d17aa), Some(5)));
        assert_eq!(subsystem_label(h.subsys.unwrap()), "17aa:381d");
        // ACPI vendors are letters, packed as DXCore reports Qualcomm ("QCOM" = 0x4D4F4351).
        assert_eq!(parse_hwid(r"ACPI\VEN_QCOM&DEV_0D0A").unwrap().vendor, 0x4d4f4351);
        let a = parse_hwid(r"ACPI\QCOM0D0A").unwrap();
        assert_eq!((a.vendor, a.device), (0x4d4f4351, 0x0d0a));
        assert_eq!(parse_hwid(r"ROOT\SYSTEM\0000"), None);
    }

    #[test]
    fn vendor_mapping() {
        assert_eq!(vendor_name(0x8086), "Intel");
        assert_eq!(vendor_name(0x1022), "AMD");
        assert_eq!(vendor_name(0x4d4f4351), "Qualcomm");
        assert_eq!(vendor_name(0x17cb), "Qualcomm");
        assert_eq!(npu_generation(0x8086, 0x7d1d), Some("Meteor Lake generation"));
        assert_eq!(npu_generation(0x1022, 0x17f0), Some("XDNA 2 (amdxdna NPU4 to NPU6)"));
        // An Intel GPU is not an NPU.
        assert_eq!(npu_generation(0x8086, 0x7d51), None);
        assert_eq!(cpu_npu_vendor("GenuineIntel", "Intel(R) Core(TM) Ultra 5 225H"), "Intel");
        assert_eq!(cpu_npu_vendor("", "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU"), "Qualcomm");
    }

    fn intel_pnp(problem: Option<u32>, started: bool) -> PnpDevice {
        PnpDevice {
            instance_id: r"PCI\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05\3&11583659&0&58".into(),
            name: "Intel(R) AI Boost".into(),
            manufacturer: Some("Intel Corporation".into()),
            hardware_ids: vec![r"PCI\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05".into(), r"PCI\VEN_8086&DEV_7D1D".into()],
            compute_class: true,
            driver: NpuDriver { version: Some("32.0.100.4778".into()), ..Default::default() },
            problem,
            started,
        }
    }

    fn intel_dx() -> DxAdapter {
        DxAdapter {
            luid: "luid_0x00000000_0x0000fd7a".into(),
            description: "Intel(R) AI Boost".into(),
            hw: HwId { vendor: 0x8086, device: 0x7d1d, subsys: Some(0x381d17aa), rev: Some(5) },
            npu_type: true,
            ml: true,
            shared: 9 << 30,
            ..Default::default()
        }
    }

    #[test]
    fn merges_dxcore_and_plug_and_play() {
        let n = merge(vec![intel_dx()], vec![intel_pnp(Some(0), true)], "Neural processors");
        assert_eq!(n.len(), 1);
        let n = &n[0];
        assert_eq!((n.kind.as_str(), n.vendor.as_str(), n.status.as_str()), ("npu", "Intel", "working"));
        assert_eq!(n.luid.as_deref(), Some("luid_0x00000000_0x0000fd7a"));
        assert_eq!(n.identified_by.len(), 3, "{:?}", n.identified_by);
        assert_eq!(n.dx_attributes, vec!["D3D12 machine learning (DirectML)".to_string()]);
    }

    #[test]
    fn npu_without_driver_is_reported_with_its_problem() {
        // No DXCore adapter (no driver), not in the ComputeAccelerator class, but a known NPU PCI ID.
        let mut p = intel_pnp(Some(28), false);
        p.compute_class = false;
        p.name = "PCI Device".into();
        let n = merge(Vec::new(), vec![p], "Neural processors");
        assert_eq!((n[0].kind.as_str(), n[0].status.as_str()), ("npu", "no-driver"));
        assert_eq!(n[0].problem_code, Some(28));
        assert!(n[0].luid.is_none());
    }

    #[test]
    fn unknown_compute_accelerator_is_not_called_an_npu() {
        let p = PnpDevice {
            instance_id: r"PCI\VEN_1234&DEV_0001\0".into(),
            name: "Some accelerator".into(),
            hardware_ids: vec![r"PCI\VEN_1234&DEV_0001".into()],
            compute_class: true,
            problem: Some(0),
            started: true,
            ..Default::default()
        };
        let n = merge(Vec::new(), vec![p], "Neural processors");
        assert_eq!(n[0].kind, "accelerator");
    }

    #[test]
    fn dxcore_only_npu_and_several_devices() {
        // Two NPUs: one known to DXCore only, one to Plug and Play only.
        let mut other = intel_dx();
        other.luid = "luid_0x00000000_0x00000001".into();
        other.hw.vendor = 0x4d4f4351;
        other.hw.device = 0x0d0a;
        other.description = "Qualcomm(R) Hexagon(TM) NPU".into();
        let n = merge(vec![other], vec![intel_pnp(Some(0), true)], "Neural processors");
        assert_eq!(n.len(), 2);
        assert!(n.iter().all(|x| x.kind == "npu"));
        assert!(n.iter().any(|x| x.vendor == "Qualcomm" && x.luid.is_some()));
        assert!(n.iter().any(|x| x.vendor == "Intel" && x.luid.is_none()));
    }

    #[test]
    fn published_peak_only_for_the_processors_own_npu() {
        let mut n = merge(vec![intel_dx()], vec![intel_pnp(Some(0), true)], "Neural processors");
        let missing = attach_published_peaks(&mut n, "GenuineIntel", "Intel(R) Core(TM) Ultra 5 225H");
        assert_eq!(missing, None);
        assert_eq!(n[0].published_peak.as_ref().unwrap().tops, 13.0);
        // No NPU found: the processor's figure comes back so the UI can say an NPU is expected.
        let mut none: Vec<NpuInfo> = Vec::new();
        assert_eq!(attach_published_peaks(&mut none, "GenuineIntel", "Intel(R) Core(TM) Ultra 5 225H").unwrap().tops, 13.0);
        assert_eq!(attach_published_peaks(&mut none, "GenuineIntel", "Intel(R) Core(TM) i7-8650U"), None);
    }

    #[cfg(windows)]
    #[test]
    fn discovers_npus_on_this_machine() {
        let (npus, notes) = discover();
        assert!(notes.is_empty(), "{notes:?}");
        // CI machines have no NPU; when one is present it must be fully described.
        for n in &npus {
            assert!(!n.name.is_empty() && !n.identified_by.is_empty() && !n.status.is_empty(), "{n:?}");
            if n.status == "working" && n.kind == "npu" {
                assert!(n.luid.is_some(), "a working NPU should be a DXCore adapter: {n:?}");
            }
        }
    }
}
