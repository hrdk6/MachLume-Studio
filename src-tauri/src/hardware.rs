//! Static hardware discovery: what this PC is, read once at start-up.
//! CPU identity and instruction sets come from CPUID. On Windows the core and cache topology come
//! from GetLogicalProcessorInformationEx, memory from GlobalMemoryStatusEx, GPU adapters from DXGI and
//! NPUs from DXCore and Plug and Play (npu.rs). On Linux all of it comes from /proc and /sys
//! (linux.rs, npu_linux.rs). Nothing here needs administrator rights.

#[cfg(target_os = "linux")]
mod linux;
pub mod npu;
#[cfg(target_os = "linux")]
pub mod npu_linux;
pub mod npu_specs;

use serde::Serialize;

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfo {
    pub level: u8,
    /// "data", "instruction" or "unified".
    pub kind: String,
    pub size_bytes: u64,
    /// How many caches of this level and kind exist (for example one L2 per core cluster).
    pub count: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    pub vendor: String,
    pub brand: String,
    pub physical_cores: u32,
    pub logical_processors: u32,
    /// Cores per efficiency class, highest class (fastest cores) first. One entry on non-hybrid CPUs.
    pub core_classes: Vec<CoreClass>,
    /// Efficiency class of each logical processor, in the order of `logical_ids`, so the UI can show
    /// which processors are performance cores.
    pub logical_classes: Vec<u8>,
    /// Each logical processor as the OS names it. On Windows, as performance counters name it,
    /// "group,number", ordered by group and then number: a processor group holds at most 64 logical
    /// processors, so a CPU with more spans several groups ("0,0" to "0,63", then "1,0" ...). On
    /// Linux, the kernel's CPU number ("0", "1", ...), in order.
    pub logical_ids: Vec<String>,
    pub caches: Vec<CacheInfo>,
    /// Instruction-set extensions relevant to inference kernels, detected with CPUID.
    pub features: Vec<String>,
    /// The thread count llama.cpp picks by itself here, which Ollama runs with unless told otherwise
    /// (`bench::default_threads`): half the logical processors on Windows, one per physical core (per
    /// performance core on a hybrid CPU) on Linux.
    pub default_threads: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CoreClass {
    pub efficiency_class: u8,
    pub cores: u32,
    pub logical_processors: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MemoryInfo {
    pub total_bytes: u64,
    pub available_bytes: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapter {
    pub name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    /// The adapter's key in telemetry metric ids ("gpu.<key>.util"). On Windows its LUID as GPU
    /// performance-counter instance names write it, "luid_0x..._0x..."; on Linux its PCI address,
    /// "pci_0000_00_02_0" (`pci_key`). Treat it as opaque: only its prefix says which kind it is.
    pub luid: String,
    pub dedicated_video_memory: u64,
    pub shared_system_memory: u64,
    /// Integrated GPUs have little or no dedicated memory and draw on system RAM.
    pub integrated: bool,
    pub software: bool,
    pub vendor: String,
    /// The kernel driver that runs it on Linux ("i915", "xe", "amdgpu", "nvidia", "nouveau").
    pub driver: Option<String>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    /// The OS and its version in words: "Windows 11 25H2 (build 26300)", "Ubuntu 26.10 (Linux 7.3.0)".
    pub os: String,
    /// Which OS this is, for wording and for what the UI offers: "windows", "linux" or "macos".
    pub platform: String,
    pub cpu: CpuInfo,
    pub memory: MemoryInfo,
    pub gpus: Vec<GpuAdapter>,
    /// NPUs and other compute-only accelerators, which DXGI does not list.
    pub npus: Vec<npu::NpuInfo>,
    /// When no NPU was found but the processor's vendor publishes one for this processor: that
    /// figure, so the UI can say an NPU is expected and missing (disabled, or without a driver).
    pub npu_expected: Option<npu_specs::PublishedPeak>,
    /// Discovery problems, reported instead of guessed around.
    pub notes: Vec<String>,
}

pub fn vendor_name(id: u32) -> &'static str {
    match id {
        0x8086 => "Intel",
        0x10de => "NVIDIA",
        0x1002 | 0x1022 => "AMD",
        // PCI-SIG IDs, and "QCOM" packed as DXCore reports ACPI vendors.
        0x5143 | 0x17cb | 0x4d4f_4351 => "Qualcomm",
        0x1414 => "Microsoft",
        _ => "Unknown",
    }
}

/// LUID as it appears in PDH instance names: high part, then low part, 8 hex digits each.
pub fn luid_key(high: i32, low: u32) -> String {
    format!("luid_0x{:08x}_0x{:08x}", high as u32, low)
}

/// A PCI device's key in metric ids on Linux: "pci_0000_00_02_0" for 0000:00:02.0. Metric ids are
/// split at dots, so the address's colons and dot become underscores.
pub fn pci_key(address: &str) -> String {
    format!("pci_{}", address.trim().to_ascii_lowercase().replace([':', '.'], "_"))
}

#[cfg(target_arch = "x86_64")]
pub(crate) fn cpuid_info() -> (String, String, Vec<String>) {
    use std::arch::x86_64::{__cpuid, __cpuid_count};
    let leaf0 = __cpuid(0);
    let mut vendor = Vec::new();
    for r in [leaf0.ebx, leaf0.edx, leaf0.ecx] {
        vendor.extend_from_slice(&r.to_le_bytes());
    }
    let vendor = String::from_utf8_lossy(&vendor).trim().to_string();
    let max_ext = __cpuid(0x8000_0000).eax;
    let mut brand = Vec::new();
    if max_ext >= 0x8000_0004 {
        for leaf in 0x8000_0002u32..=0x8000_0004 {
            let r = __cpuid(leaf);
            for v in [r.eax, r.ebx, r.ecx, r.edx] {
                brand.extend_from_slice(&v.to_le_bytes());
            }
        }
    }
    let brand = String::from_utf8_lossy(&brand).trim_matches(char::from(0)).trim().to_string();
    let mut features = Vec::new();
    let checks: [(&str, bool); 6] = [
        ("SSE4.2", std::is_x86_feature_detected!("sse4.2")),
        ("AVX", std::is_x86_feature_detected!("avx")),
        ("AVX2", std::is_x86_feature_detected!("avx2")),
        ("FMA", std::is_x86_feature_detected!("fma")),
        ("F16C", std::is_x86_feature_detected!("f16c")),
        ("AVX-512F", std::is_x86_feature_detected!("avx512f")),
    ];
    for (name, ok) in checks {
        if ok {
            features.push(name.to_string());
        }
    }
    if leaf0.eax >= 7 {
        // CPUID.(EAX=7, ECX=1):EAX bit 4 = AVX-VNNI (VEX-encoded int8 dot products, used by llama.cpp on x86).
        let l7s1 = __cpuid_count(7, 1);
        if l7s1.eax & (1 << 4) != 0 {
            features.push("AVX-VNNI".to_string());
        }
        let l7 = __cpuid_count(7, 0);
        if l7.ecx & (1 << 11) != 0 {
            features.push("AVX-512 VNNI".to_string());
        }
    }
    (vendor, brand, features)
}

#[cfg(not(target_arch = "x86_64"))]
pub(crate) fn cpuid_info() -> (String, String, Vec<String>) {
    (String::new(), String::new(), Vec::new())
}

#[cfg(windows)]
pub fn discover() -> HardwareInfo {
    let mut info = HardwareInfo { os: os_version(), platform: "windows".into(), ..Default::default() };
    let (vendor, brand, features) = cpuid_info();
    info.cpu.vendor = vendor;
    info.cpu.brand = brand;
    info.cpu.features = features;
    if let Err(e) = topology(&mut info.cpu) {
        info.notes.push(format!("CPU topology unavailable: {e}"));
    }
    info.cpu.default_threads = crate::bench::default_threads() as u32;
    match memory() {
        Ok(m) => info.memory = m,
        Err(e) => info.notes.push(format!("Memory size unavailable: {e}")),
    }
    if info.cpu.brand.is_empty() {
        // No CPUID brand (an Arm PC running this x64 build under emulation): Windows' own name.
        info.cpu.brand = reg_string(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString").map(|s| s.trim().to_string()).unwrap_or_default();
    }
    match adapters() {
        Ok(g) => info.gpus = g,
        Err(e) => info.notes.push(format!("GPU adapters unavailable: {e}")),
    }
    let (mut npus, notes) = npu::discover();
    info.notes.extend(notes);
    info.npu_expected = npu::attach_published_peaks(&mut npus, &info.cpu.vendor, &info.cpu.brand);
    info.npus = npus;
    info
}

#[cfg(target_os = "linux")]
pub fn discover() -> HardwareInfo {
    linux::discover()
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn discover() -> HardwareInfo {
    let (vendor, brand, features) = cpuid_info();
    HardwareInfo {
        os: std::env::consts::OS.to_string(),
        platform: std::env::consts::OS.to_string(),
        cpu: CpuInfo { vendor, brand, features, ..Default::default() },
        notes: vec!["Only Windows and Linux are supported so far: topology, memory and GPU discovery are not implemented on this OS.".into()],
        ..Default::default()
    }
}

/// "Windows 11 25H2 (build 26300)". ProductName in the registry still says "Windows 10" on Windows 11,
/// so the major version is derived from the build number (22000 and later is Windows 11).
#[cfg(windows)]
fn os_version() -> String {
    const KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build = reg_string(KEY, "CurrentBuild").unwrap_or_default();
    let display = reg_string(KEY, "DisplayVersion").unwrap_or_default();
    let major = match build.parse::<u32>() {
        Ok(b) if b >= 22000 => "Windows 11",
        Ok(_) => "Windows 10",
        Err(_) => "Windows",
    };
    format!("{major} {display} (build {build})").replace("  ", " ")
}

#[cfg(windows)]
fn reg_string(sub: &str, name: &str) -> Option<String> {
    use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
    use windows::core::HSTRING;
    let (sub, name) = (HSTRING::from(sub), HSTRING::from(name));
    let mut size: u32 = 0;
    unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, &sub, &name, RRF_RT_REG_SZ, None, None, Some(&mut size)) }.ok().ok()?;
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, &sub, &name, RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size)) }.ok().ok()?;
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..end]))
}

/// What the processor records say: cores and logical processors per efficiency class, every logical
/// processor as (group, number in the group, efficiency class) ordered by group and number, and the
/// caches by (level, type).
#[derive(Debug, Default, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Topology {
    classes: std::collections::BTreeMap<u8, (u32, u32)>,
    logical: Vec<(u16, u8, u8)>,
    caches: std::collections::BTreeMap<(u8, u32), (u64, u32)>,
}

/// Parses SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX records by offset (the union layout is documented
/// in winnt.h): Relationship u32 @0, Size u32 @4, then PROCESSOR_RELATIONSHIP or CACHE_RELATIONSHIP @8.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_topology(bytes: &[u8]) -> Topology {
    let u32_at = |o: usize| u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap());
    let u16_at = |o: usize| u16::from_le_bytes(bytes[o..o + 2].try_into().unwrap());
    let u64_at = |o: usize| u64::from_le_bytes(bytes[o..o + 8].try_into().unwrap());
    let mut t = Topology::default();
    let mut off = 0usize;
    while off + 8 <= bytes.len() {
        let rel = u32_at(off);
        let size = u32_at(off + 4) as usize;
        if size == 0 || off + size > bytes.len() {
            break;
        }
        match rel {
            0 if size >= 32 => {
                // RelationProcessorCore: Flags u8 @8, EfficiencyClass u8 @9, GroupCount u16 @30,
                // GROUP_AFFINITY[] @32 (16 bytes each: Mask u64, then Group u16).
                let class = bytes[off + 9];
                let groups = u16_at(off + 30) as usize;
                let mut lps = 0u32;
                for g in (0..groups).take_while(|g| 32 + g * 16 + 10 <= size) {
                    let mask = u64_at(off + 32 + g * 16);
                    let group = u16_at(off + 32 + g * 16 + 8);
                    lps += mask.count_ones();
                    t.logical.extend((0..64u8).filter(|bit| mask & (1u64 << bit) != 0).map(|bit| (group, bit, class)));
                }
                let e = t.classes.entry(class).or_default();
                e.0 += 1;
                e.1 += lps;
            }
            2 if size >= 20 => {
                // RelationCache: Level u8 @8, Associativity u8 @9, LineSize u16 @10, CacheSize u32 @12, Type u32 @16.
                let level = bytes[off + 8];
                let size_b = u32_at(off + 12) as u64;
                let kind = u32_at(off + 16);
                let e = t.caches.entry((level, kind)).or_default();
                e.0 = size_b;
                e.1 += 1;
            }
            _ => {}
        }
        off += size;
    }
    t.logical.sort_unstable();
    t
}

#[cfg(windows)]
fn topology(cpu: &mut CpuInfo) -> Result<(), String> {
    use windows::Win32::System::SystemInformation::{GetLogicalProcessorInformationEx, RelationAll, SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX};
    let mut len: u32 = 0;
    unsafe {
        let _ = GetLogicalProcessorInformationEx(RelationAll, None, &mut len);
    }
    if len == 0 {
        return Err("GetLogicalProcessorInformationEx returned no size".into());
    }
    let mut buf = vec![0u64; (len as usize).div_ceil(8)];
    unsafe {
        GetLogicalProcessorInformationEx(RelationAll, Some(buf.as_mut_ptr() as *mut SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX), &mut len).map_err(|e| e.to_string())?;
    }
    let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, len as usize) };
    let Topology { classes, logical, caches } = parse_topology(bytes);
    cpu.logical_classes = logical.iter().map(|l| l.2).collect();
    cpu.logical_ids = logical.iter().map(|(group, number, _)| format!("{group},{number}")).collect();
    cpu.physical_cores = classes.values().map(|c| c.0).sum();
    cpu.logical_processors = classes.values().map(|c| c.1).sum();
    cpu.core_classes = classes.iter().rev().map(|(k, v)| CoreClass { efficiency_class: *k, cores: v.0, logical_processors: v.1 }).collect();
    cpu.caches = caches
        .iter()
        .map(|((level, kind), (size, count))| CacheInfo {
            level: *level,
            kind: match kind {
                1 => "instruction",
                2 => "data",
                _ => "unified",
            }
            .to_string(),
            size_bytes: *size,
            count: *count,
        })
        .collect();
    Ok(())
}

#[cfg(windows)]
pub fn memory() -> Result<MemoryInfo, String> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    unsafe { GlobalMemoryStatusEx(&mut m).map_err(|e| e.to_string())? };
    Ok(MemoryInfo { total_bytes: m.ullTotalPhys, available_bytes: m.ullAvailPhys })
}

#[cfg(windows)]
fn adapters() -> Result<Vec<GpuAdapter>, String> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    const DXGI_ADAPTER_FLAG_SOFTWARE: u32 = 2;
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut i = 0u32;
    while let Ok(adapter) = unsafe { factory.EnumAdapters1(i) } {
        i += 1;
        let d = match unsafe { adapter.GetDesc1() } {
            Ok(d) => d,
            Err(_) => continue,
        };
        let end = d.Description.iter().position(|&c| c == 0).unwrap_or(d.Description.len());
        let name = String::from_utf16_lossy(&d.Description[..end]);
        let software = d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE != 0;
        out.push(GpuAdapter {
            name,
            vendor_id: d.VendorId,
            device_id: d.DeviceId,
            luid: luid_key(d.AdapterLuid.HighPart, d.AdapterLuid.LowPart),
            dedicated_video_memory: d.DedicatedVideoMemory as u64,
            shared_system_memory: d.SharedSystemMemory as u64,
            // Integrated GPUs report at most a small carve-out (DXGI shows 128 MB or less) as dedicated memory.
            integrated: !software && (d.DedicatedVideoMemory as u64) <= 512 * 1024 * 1024,
            software,
            vendor: vendor_name(d.VendorId).to_string(),
            driver: None,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn luid_matches_pdh_instance_format() {
        // PDH instance seen on the development PC: "luid_0x00000000_0x0000f8ad_phys_0".
        assert_eq!(luid_key(0, 0xf8ad), "luid_0x00000000_0x0000f8ad");
    }

    #[test]
    fn pci_keys_have_no_dots() {
        assert_eq!(pci_key("0000:00:02.0"), "pci_0000_00_02_0");
        assert_eq!(pci_key("0000:C4:00.1\n"), "pci_0000_c4_00_1", "sysfs text: trimmed and lower-cased");
        assert!(!pci_key("10000:e0:1d.0").contains(['.', ':']));
    }

    #[test]
    fn vendor_ids() {
        assert_eq!(vendor_name(0x8086), "Intel");
        assert_eq!(vendor_name(0x10de), "NVIDIA");
        assert_eq!(vendor_name(0x1002), "AMD");
    }

    /// A RelationProcessorCore record with one GROUP_AFFINITY, laid out as winnt.h has it.
    fn core_record(class: u8, group: u16, mask: u64) -> Vec<u8> {
        let mut r = vec![0u8; 48];
        r[4..8].copy_from_slice(&48u32.to_le_bytes());
        r[9] = class;
        r[30..32].copy_from_slice(&1u16.to_le_bytes());
        r[32..40].copy_from_slice(&mask.to_le_bytes());
        r[40..42].copy_from_slice(&group.to_le_bytes());
        r
    }

    #[test]
    fn logical_processors_keep_their_group() {
        // A CPU with more than 64 logical processors spans two groups; Windows may list group 1 first.
        // Group 0: two 2-thread cores at class 1; group 1: one 2-thread core at class 1, one 1-thread at class 0.
        let bytes: Vec<u8> = [core_record(1, 1, 0b11), core_record(0, 1, 0b100), core_record(1, 0, 0b11), core_record(1, 0, 0b1100)].concat();
        let t = parse_topology(&bytes);
        let ids: Vec<String> = t.logical.iter().map(|(g, n, _)| format!("{g},{n}")).collect();
        assert_eq!(ids, ["0,0", "0,1", "0,2", "0,3", "1,0", "1,1", "1,2"]);
        assert_eq!(t.logical.iter().map(|l| l.2).collect::<Vec<_>>(), [1, 1, 1, 1, 1, 1, 0]);
        assert_eq!(t.classes.get(&1), Some(&(3, 6)));
        assert_eq!(t.classes.get(&0), Some(&(1, 1)));
        // A truncated record ends the parse instead of reading past the buffer.
        assert_eq!(parse_topology(&bytes[..40]), Topology::default());
    }

    #[cfg(windows)]
    #[test]
    fn discovers_this_machine() {
        let h = discover();
        assert!(h.notes.is_empty(), "{:?}", h.notes);
        assert!(h.cpu.physical_cores >= 1 && h.cpu.logical_processors >= h.cpu.physical_cores);
        assert_eq!(h.cpu.logical_ids.len(), h.cpu.logical_processors as usize);
        assert_eq!(h.cpu.logical_classes.len(), h.cpu.logical_ids.len());
        assert!(h.memory.total_bytes > 1 << 30);
        // CI machines may have only the software renderer, so require an adapter, not a hardware one.
        assert!(!h.gpus.is_empty());
    }
}
