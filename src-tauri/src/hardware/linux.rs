//! Hardware discovery on Linux, from /proc and /sys. Everything here only reads, and only what a
//! normal user can read.
//! - CPU: the name and instruction sets from CPUID (hardware.rs), or the name in /proc/cpuinfo when
//!   CPUID has none (not x86); cores, threads, efficiency classes and caches from
//!   /sys/devices/system/cpu, over the CPUs that are online.
//! - Memory: /proc/meminfo.
//! - GPUs: the DRM devices in /sys/class/drm and the PCI devices behind them, named by NVIDIA's driver
//!   (NVML), amdgpu or the PCI ID database; memory sizes from NVML and amdgpu.
//! - NPUs: npu_linux.rs.
//!
//! Every reader takes the root it reads from (/sys or /proc), so tests run it on a fake tree; the
//! parsers work on text.

use super::{CacheInfo, CoreClass, CpuInfo, GpuAdapter, HardwareInfo, MemoryInfo};
use crate::linux::nvml::NvmlGpu;
use crate::linux::{self, PciDevice};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

/// Whether per-CPU capacities (cpu<N>/cpu_capacity) rank the efficiency classes when the kernel lists
/// no hybrid core types. On Arm the firmware describes each kind of core (big.LITTLE) and the kernel
/// scales that by its top frequency. On x86 the kernel sets them from each CPU's highest performance
/// level, which also differs between the favoured cores of one kind, so only the hybrid lists count.
const CAPACITY_CLASSES: bool = !cfg!(any(target_arch = "x86", target_arch = "x86_64"));

pub fn discover() -> HardwareInfo {
    let (vendor, brand, features) = super::cpuid_info();
    let (mut npus, npu_notes) = super::npu_linux::discover();
    let default_threads = crate::bench::default_threads() as u32;
    let mut info = HardwareInfo { os: linux::os_name(), platform: "linux".into(), cpu: CpuInfo { vendor, brand, features, default_threads, ..Default::default() }, ..Default::default() };
    let (sys, proc) = (Path::new("/sys"), Path::new("/proc"));
    if info.cpu.brand.is_empty() {
        // No CPUID brand string (not an x86 processor): the name the kernel shows.
        match cpu_brand(proc) {
            Some(b) => info.cpu.brand = b,
            None => info.notes.push("Processor name unavailable: CPUID gives none on this architecture, and neither /proc/cpuinfo nor the device tree names one.".into()),
        }
    }
    let mut cpus = online_cpus(sys);
    if cpus.is_empty() {
        // As glibc counts online processors when sysfs cannot be read.
        cpus = linux::read(proc.join("stat")).map(|t| stat_cpus(&t)).unwrap_or_default();
        info.notes.push(if cpus.is_empty() { "CPU topology unavailable: neither /sys/devices/system/cpu/online nor /proc/stat could be read.".into() } else { "CPU topology incomplete: /sys/devices/system/cpu/online could not be read, so the online processors are the ones /proc/stat lists.".into() });
    }
    topology(sys, &cpus, CAPACITY_CLASSES).apply(&mut info.cpu);
    let (memory, notes) = memory(proc);
    info.memory = memory;
    info.notes.extend(notes);
    let ids = linux::pci_ids();
    let (gpus, notes) = gpus(sys, proc, info.memory.total_bytes, ids.as_deref(), linux::nvml::inventory);
    info.gpus = gpus;
    info.notes.extend(notes);
    info.notes.extend(npu_notes);
    info.npu_expected = super::npu::attach_published_peaks(&mut npus, &info.cpu.vendor, &info.cpu.brand);
    info.npus = npus;
    info
}

/* ------------------------------------------------------------------ CPU */

/// The value of `key` in "key : value" lines, as /proc/cpuinfo and NVIDIA's /proc files write them,
/// with runs of white space made single spaces. `None` when absent or empty.
fn field(text: &str, key: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (k, v) = line.split_once(':')?;
        let v = v.split_whitespace().collect::<Vec<_>>().join(" ");
        (k.trim() == key && !v.is_empty()).then_some(v)
    })
}

/// The processor's name in /proc/cpuinfo's text: "model name" (x86, 32-bit Arm), else the board's
/// "Model" or the system-on-chip's "Hardware", which some Arm kernels add.
fn cpuinfo_brand(text: &str) -> Option<String> {
    ["model name", "Model", "Hardware"].iter().find_map(|key| field(text, key))
}

/// The processor's name from the kernel: /proc/cpuinfo, else the device tree's model.
fn cpu_brand(proc: &Path) -> Option<String> {
    linux::read(proc.join("cpuinfo"))
        .and_then(|t| cpuinfo_brand(&t))
        .or_else(|| linux::read(proc.join("device-tree/model")).map(|m| m.replace('\0', " ").split_whitespace().collect::<Vec<_>>().join(" ")).filter(|m| !m.is_empty()))
}

/// The online CPUs under a sysfs root (devices/system/cpu/online), ascending.
fn online_cpus(sys: &Path) -> Vec<u32> {
    let mut cpus = linux::read(sys.join("devices/system/cpu/online")).map(|s| linux::parse_cpu_list(&s)).unwrap_or_default();
    cpus.sort_unstable();
    cpus.dedup();
    cpus
}

/// The CPUs /proc/stat's text lists ("cpu0 ...", "cpu1 ..."), which are the online ones, ascending.
fn stat_cpus(text: &str) -> Vec<u32> {
    let mut cpus: Vec<u32> = text.lines().filter_map(|l| l.split_whitespace().next()?.strip_prefix("cpu")?.parse().ok()).collect();
    cpus.sort_unstable();
    cpus.dedup();
    cpus
}

/// The online logical processors and what sysfs says about them.
#[derive(Debug, Default)]
struct Topology {
    /// CPU numbers, ascending.
    cpus: Vec<u32>,
    /// The efficiency class of each, in the order of `cpus`.
    classes: Vec<u8>,
    /// Per efficiency class: cores, logical processors.
    per_class: BTreeMap<u8, (u32, u32)>,
    caches: Vec<CacheInfo>,
}

impl Topology {
    fn apply(self, cpu: &mut CpuInfo) {
        cpu.logical_ids = self.cpus.iter().map(u32::to_string).collect();
        cpu.logical_processors = self.cpus.len() as u32;
        cpu.logical_classes = self.classes;
        cpu.physical_cores = self.per_class.values().map(|c| c.0).sum();
        cpu.core_classes = self.per_class.iter().rev().map(|(class, (cores, lps))| CoreClass { efficiency_class: *class, cores: *cores, logical_processors: *lps }).collect();
        cpu.caches = self.caches;
    }
}

/// Cores, efficiency classes and caches of the CPUs `cpus` (the online ones), from a sysfs root.
fn topology(sys: &Path, cpus: &[u32], capacity_classes: bool) -> Topology {
    let dir = sys.join("devices/system/cpu");
    let classes = efficiency_classes(sys, cpus, capacity_classes);
    let mut cores = BTreeSet::new();
    let mut per_class: BTreeMap<u8, (u32, u32)> = BTreeMap::new();
    for (&cpu, &class) in cpus.iter().zip(&classes) {
        let counts = per_class.entry(class).or_default();
        counts.1 += 1;
        // A core counts once, in the class of its lowest-numbered online CPU.
        if cores.insert(core_key(&dir.join(format!("cpu{cpu}/topology")), cpu)) {
            counts.0 += 1;
        }
    }
    Topology { cpus: cpus.to_vec(), classes, per_class, caches: caches(&dir, cpus) }
}

/// What tells a core apart: its package, its die (x86 only) and the CPUs it runs, from core_cpus_list
/// or its older name thread_siblings_list. A CPU without them counts as a core of its own.
fn core_key(topology: &Path, cpu: u32) -> (String, String, Vec<u32>) {
    let siblings = ["core_cpus_list", "thread_siblings_list"].iter().find_map(|f| linux::read(topology.join(f))).map(|s| linux::parse_cpu_list(&s)).filter(|l| !l.is_empty()).unwrap_or_else(|| vec![cpu]);
    (linux::read(topology.join("physical_package_id")).unwrap_or_default(), linux::read(topology.join("die_id")).unwrap_or_default(), siblings)
}

/// The efficiency class of each CPU, with Windows' meaning: a higher class is a faster kind of core,
/// and every CPU is class 0 when all are of one kind.
fn efficiency_classes(sys: &Path, cpus: &[u32], capacity_classes: bool) -> Vec<u8> {
    let listed = |p: &str| linux::read(sys.join(p)).map(|s| linux::parse_cpu_list(&s).into_iter().collect::<BTreeSet<u32>>()).filter(|l| !l.is_empty());
    let classes: Vec<u8> = if let Some(performance) = listed("devices/cpu_core/cpus") {
        // An Intel hybrid processor: the kernel lists the performance cores in cpu_core and the
        // efficiency cores in cpu_atom. Anything not a performance core is class 0.
        cpus.iter().map(|c| u8::from(performance.contains(c))).collect()
    } else if let Some(capacities) = capacity_classes.then(|| cpus.iter().map(|c| linux::read_u64(sys.join(format!("devices/system/cpu/cpu{c}/cpu_capacity")))).collect::<Option<Vec<u64>>>()).flatten() {
        // Arm big.LITTLE: the distinct capacities ranked, the lowest class 0.
        let distinct: Vec<u64> = capacities.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
        capacities.iter().map(|c| distinct.binary_search(c).map_or(0, |i| i.min(u8::MAX as usize) as u8)).collect()
    } else {
        vec![0; cpus.len()]
    };
    if classes.windows(2).all(|w| w[0] == w[1]) { vec![0; classes.len()] } else { classes }
}

/// Kinds of cache in the order Windows' PROCESSOR_CACHE_TYPE numbers them, which orders the list as
/// the Windows code does.
const CACHE_KINDS: [&str; 3] = ["unified", "instruction", "data"];

/// The caches of the CPUs `cpus`, from cpu<N>/cache/index<M> under `cpu_dir`. An instance is one
/// (level, type, CPUs sharing it); per level and kind, the count of instances and the size of the one
/// serving the lowest-numbered CPU. Ordered by level, then kind.
fn caches(cpu_dir: &Path, cpus: &[u32]) -> Vec<CacheInfo> {
    /// Per (level, kind): the size of the first instance found, and the CPUs of each instance.
    type Instances = BTreeMap<(u8, usize), (u64, BTreeSet<Vec<u32>>)>;
    let mut found = Instances::new();
    for &cpu in cpus {
        let Ok(entries) = std::fs::read_dir(cpu_dir.join(format!("cpu{cpu}/cache"))) else { continue };
        for leaf in entries.flatten().map(|e| e.path()) {
            if !leaf.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("index")) {
                continue;
            }
            let level = linux::read(leaf.join("level")).and_then(|s| s.parse::<u8>().ok());
            let kind = linux::read(leaf.join("type")).and_then(|t| CACHE_KINDS.iter().position(|k| k.eq_ignore_ascii_case(&t)));
            let size = linux::read(leaf.join("size")).and_then(|s| parse_cache_size(&s));
            let (Some(level), Some(kind), Some(size)) = (level, kind, size) else { continue };
            let shared = linux::read(leaf.join("shared_cpu_list")).map(|s| linux::parse_cpu_list(&s)).filter(|l| !l.is_empty()).unwrap_or_else(|| vec![cpu]);
            found.entry((level, kind)).or_insert_with(|| (size, BTreeSet::new())).1.insert(shared);
        }
    }
    found.into_iter().map(|((level, kind), (size, instances))| CacheInfo { level, kind: CACHE_KINDS[kind].to_string(), size_bytes: size, count: instances.len() as u32 }).collect()
}

/// A cache size as sysfs writes it ("32K", "6144K", "1M": binary units), in bytes. `None` for
/// anything else, and for zero.
fn parse_cache_size(s: &str) -> Option<u64> {
    let s = s.trim();
    let digits = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let n: u64 = s[..digits].parse().ok()?;
    let unit: u64 = match s[digits..].trim().to_ascii_uppercase().as_str() {
        "" | "B" => 1,
        "K" | "KB" | "KIB" => 1 << 10,
        "M" | "MB" | "MIB" => 1 << 20,
        "G" | "GB" | "GIB" => 1 << 30,
        _ => return None,
    };
    n.checked_mul(unit).filter(|&b| b > 0)
}

/* ------------------------------------------------------------------ memory */

/// MemTotal and MemAvailable in /proc/meminfo's text, in bytes (the file counts kB of 1024 bytes).
fn parse_meminfo(text: &str) -> (Option<u64>, Option<u64>) {
    let bytes = |key: &str| {
        text.lines().find_map(|line| {
            let (k, v) = line.split_once(':')?;
            if k.trim() != key {
                return None;
            }
            let mut parts = v.split_whitespace();
            let n: u64 = parts.next()?.parse().ok()?;
            match parts.next() {
                Some("kB") => n.checked_mul(1024),
                None => Some(n),
                Some(_) => None,
            }
        })
    };
    (bytes("MemTotal"), bytes("MemAvailable"))
}

/// Installed and available memory from a procfs root, and notes on what could not be read.
fn memory(proc: &Path) -> (MemoryInfo, Vec<String>) {
    let path = proc.join("meminfo");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return (MemoryInfo::default(), vec![format!("Memory size unavailable: {} could not be read.", path.display())]);
    };
    let (total, available) = parse_meminfo(&text);
    let mut notes = Vec::new();
    if total.is_none() {
        notes.push(format!("Memory size unavailable: {} has no MemTotal line.", path.display()));
    }
    if available.is_none() {
        notes.push(format!("Available memory unavailable: {} has no MemAvailable line.", path.display()));
    }
    (MemoryInfo { total_bytes: total.unwrap_or(0), available_bytes: available.unwrap_or(0) }, notes)
}

/* ------------------------------------------------------------------ GPUs */

/// Vendors whose display adapters are virtual or display-only (VirtIO, QEMU's standard VGA, QXL,
/// VMware, Hyper-V, VirtualBox, ASPEED and Matrox server graphics): they cannot run local models, so
/// the UI hides them as it hides Windows' Basic Render Driver.
const DISPLAY_ONLY_VENDORS: [u32; 8] = [0x1af4, 0x1234, 0x1b36, 0x15ad, 0x1414, 0x80ee, 0x1a03, 0x102b];

/// AMD's code names for processors with integrated graphics (APUs), as the PCI ID database and amdgpu
/// name their GPUs ("Phoenix1", "HawkPoint1", "Strix Halo [Radeon 8060S Graphics]"), lower case and
/// without spaces.
const AMD_APUS: [&str; 24] = [
    "kaveri", "kabini", "mullins", "beema", "carrizo", "wani", "stoney", "raven", "picasso", "fenghuang", "renoir", "lucienne", "cezanne", "barcelo", "rembrandt", "mendocino", "raphael", "phoenix", "hawkpoint", "strix", "krackan", "graniteridge", "vangogh", "sephiroth",
];

/// A display controller to describe: its PCI device, and the folder its driver's files are read from.
struct Display {
    dev: PciDevice,
    dir: PathBuf,
}

/// The GPUs under a sysfs root, and notes on graphics devices that could not be listed or fully
/// described. `total_ram` is the shared memory of an integrated Intel GPU; `ids` is the PCI ID
/// database's text, if installed; `nvml` lists NVIDIA's GPUs and is called only when one runs on
/// NVIDIA's driver.
fn gpus(sys: &Path, proc: &Path, total_ram: u64, ids: Option<&str>, nvml: impl FnOnce() -> Vec<NvmlGpu>) -> (Vec<GpuAdapter>, Vec<String>) {
    let mut notes = Vec::new();
    let mut found: BTreeMap<String, Display> = BTreeMap::new();
    let mut not_pci = Vec::new();
    for (name, card) in drm_cards(sys) {
        let dir = card.join("device");
        match linux::pci_device(&dir) {
            Some(dev) if dev.base_class() == 0x03 => {
                found.entry(dev.address.clone()).or_insert(Display { dev, dir });
            }
            // A PCI device that is not a display controller (a compute accelerator): not a GPU.
            Some(_) => {}
            None => {
                let what = linux::link_name(dir.join("driver")).or_else(|| std::fs::canonicalize(&dir).ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned())));
                not_pci.push(match what {
                    Some(d) => format!("{name} (driver {d})"),
                    None => name,
                });
            }
        }
    }
    if !not_pci.is_empty() {
        let (verb, rest) = if not_pci.len() == 1 { ("is not a PCI device, so it is", "a GPU") } else { ("are not PCI devices, so they are", "GPUs") };
        notes.push(format!("{} {verb} not listed as {rest}.", join_words(&not_pci)));
    }
    // Display controllers without a DRM device: NVIDIA's driver makes one only when its nvidia-drm
    // module is loaded, and NVML reaches the GPU without it. Any other has no usable driver.
    let mut bus: Vec<PathBuf> = std::fs::read_dir(sys.join("bus/pci/devices")).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    bus.sort();
    for path in bus {
        let Some(dev) = linux::pci_device(&path) else { continue };
        if dev.base_class() != 0x03 || found.contains_key(&dev.address) {
            continue;
        }
        let name = ids.and_then(|t| ids_name(t, dev.vendor, dev.device)).unwrap_or_else(|| id_name(dev.vendor, dev.device));
        match dev.driver.as_deref() {
            Some("nvidia") => {
                found.insert(dev.address.clone(), Display { dev, dir: path });
            }
            None => notes.push(format!("{name} ({}) is not listed: no kernel driver is bound to it, so nothing can run on it.", dev.address)),
            Some("vfio-pci") => notes.push(format!("{name} ({}) is not listed: it is bound to vfio-pci, which reserves it for virtual machines.", dev.address)),
            Some(d) => notes.push(format!("{name} ({}) is not listed: its driver, {d}, made no graphics device for it in /sys/class/drm.", dev.address)),
        }
    }
    let on_nvidia_driver = found.values().any(|d| d.dev.vendor == 0x10de && d.dev.driver.as_deref() == Some("nvidia"));
    let nvml = if on_nvidia_driver { nvml() } else { Vec::new() };
    let mut named_by_ids = false;
    let mut adapters = Vec::new();
    for Display { dev, dir } in found.into_values() {
        let driver = dev.driver.as_deref();
        let nv = nvml.iter().find(|g| same_pci_address(&g.pci_address, &dev.address));
        let amdgpu = driver == Some("amdgpu");
        let vram = amdgpu.then(|| linux::read_u64(dir.join("mem_info_vram_total"))).flatten();
        let gtt = amdgpu.then(|| linux::read_u64(dir.join("mem_info_gtt_total"))).flatten();
        let product = amdgpu.then(|| linux::read(dir.join("product_name"))).flatten().filter(|p| !p.is_empty());
        let pci_name = ids.and_then(|t| linux::pci_names_in(t, dev.vendor, dev.device).1);
        let name = nv
            .map(|g| g.name.trim().to_string())
            .filter(|n| !n.is_empty())
            .or_else(|| (driver == Some("nvidia")).then(|| nvidia_driver_name(proc, &dev.address)).flatten())
            .or_else(|| product.clone())
            .or_else(|| ids.and_then(|t| ids_name(t, dev.vendor, dev.device)))
            .unwrap_or_else(|| {
                named_by_ids |= ids.is_none();
                id_name(dev.vendor, dev.device)
            });
        let names: Vec<&str> = pci_name.iter().chain(product.iter()).map(String::as_str).collect();
        let integrated = is_integrated(&dev, vram, &names);
        let software = DISPLAY_ONLY_VENDORS.contains(&dev.vendor);
        let (dedicated, shared, known) = match (nv, vram) {
            (Some(g), _) => (g.memory_total, 0, true),
            (None, Some(v)) => (v, gtt.unwrap_or(0), true),
            // Integrated Intel GPUs have no memory of their own, and i915 and xe map any system
            // memory: Linux sets no limit like Windows' shared-memory budget.
            (None, None) if integrated && dev.vendor == 0x8086 => (0, total_ram, true),
            (None, None) => (0, 0, integrated),
        };
        if !known && !software {
            let why = match driver {
                Some("nvidia") => "NVML (libnvidia-ml.so.1, installed with NVIDIA's driver) does not list it".to_string(),
                Some("amdgpu") => "amdgpu has no mem_info_vram_total file for it".to_string(),
                Some("i915" | "xe") => "the app reads no memory size from the i915 and xe drivers".to_string(),
                Some(d) => format!("its driver, {d}, does not report it"),
                None => "no driver reports it".to_string(),
            };
            notes.push(format!("Memory size of {name} ({}) unavailable: {why}.", dev.address));
        }
        adapters.push(GpuAdapter {
            name,
            vendor_id: dev.vendor,
            device_id: dev.device,
            luid: super::pci_key(&dev.address),
            dedicated_video_memory: dedicated,
            shared_system_memory: shared,
            integrated,
            software,
            vendor: super::vendor_name(dev.vendor).to_string(),
            driver: dev.driver.clone(),
        });
    }
    if named_by_ids {
        notes.push("GPU names are shown as PCI IDs, because the PCI ID database (pci.ids, in the hwdata or pciutils package) is not installed.".into());
    }
    (adapters, notes)
}

/// The DRM devices under a sysfs root (class/drm/card<N>, not their connectors such as card1-eDP-1
/// nor the render nodes), by number.
fn drm_cards(sys: &Path) -> Vec<(String, PathBuf)> {
    let Ok(dir) = std::fs::read_dir(sys.join("class/drm")) else { return Vec::new() };
    let mut cards: Vec<(u32, String, PathBuf)> = dir
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            let n = name.strip_prefix("card").filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))?.parse().ok()?;
            Some((n, name, e.path()))
        })
        .collect();
    cards.sort();
    cards.into_iter().map(|(_, name, path)| (name, path)).collect()
}

/// Whether a GPU is part of the processor. Intel: on PCI bus 0 and driven by i915 or xe. AMD: at
/// most 1 GiB of video memory (an APU's carve-out from system RAM), or a name (PCI ID database,
/// amdgpu's product name) that is an APU's.
fn is_integrated(dev: &PciDevice, vram: Option<u64>, names: &[&str]) -> bool {
    match dev.vendor {
        0x8086 => dev.address.split(':').nth(1) == Some("00") && dev.address.starts_with("0000:") && matches!(dev.driver.as_deref(), Some("i915" | "xe")),
        0x1002 => vram.is_some_and(|v| v <= 1 << 30) || names.iter().any(|n| names_an_apu(n)),
        _ => false,
    }
}

/// Whether a GPU name holds an AMD APU's code name, spaces ignored ("Hawk Point" is "HawkPoint1" in
/// the PCI ID database).
fn names_an_apu(name: &str) -> bool {
    let squeezed: String = name.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
    AMD_APUS.iter().any(|apu| squeezed.contains(apu))
}

/// A GPU's name from the PCI ID database's text: the marketing name in brackets when there is one,
/// after the vendor's short name unless it already starts with it ("Intel UHD Graphics", "Intel Arc
/// Graphics", "AMD Phoenix1"). A vendor without a short name keeps the database's name for it.
fn ids_name(ids: &str, vendor: u32, device: u32) -> Option<String> {
    let (vendor_name, device_name) = linux::pci_names_in(ids, vendor, device);
    let device_name = Some(linux::marketing_name(&device_name?)).filter(|n| !n.is_empty())?;
    let short = match super::vendor_name(vendor) {
        "Unknown" => vendor_name?,
        v => v.to_string(),
    };
    Some(if starts_with_word(&device_name, &short) { device_name } else { format!("{short} {device_name}") })
}

/// A GPU's name when nothing else names it: the vendor and the PCI device ID ("Intel GPU 9b41"), or
/// both IDs for a vendor without a short name ("GPU 1234:1111").
fn id_name(vendor: u32, device: u32) -> String {
    match super::vendor_name(vendor) {
        "Unknown" => format!("GPU {vendor:04x}:{device:04x}"),
        v => format!("{v} GPU {device:04x}"),
    }
}

/// Whether `text` starts with `word` (ignoring ASCII case) followed by the end or a non-alphanumeric.
fn starts_with_word(text: &str, word: &str) -> bool {
    text.get(..word.len()).is_some_and(|head| head.eq_ignore_ascii_case(word)) && !text[word.len()..].starts_with(|c: char| c.is_alphanumeric())
}

/// The GPU's name from NVIDIA's kernel driver ("Model: NVIDIA GeForce RTX 3060 Laptop GPU" in
/// /proc/driver/nvidia/gpus/<address>/information), which is there even when NVML cannot start.
fn nvidia_driver_name(proc: &Path, address: &str) -> Option<String> {
    field(&linux::read(proc.join("driver/nvidia/gpus").join(address).join("information"))?, "Model")
}

/// Whether two PCI addresses name the same function, whatever the width of their domain
/// ("0000:01:00.0", "00000000:01:00.0").
fn same_pci_address(a: &str, b: &str) -> bool {
    let parts = |s: &str| s.trim().split([':', '.']).map(|p| u32::from_str_radix(p, 16).ok()).collect::<Option<Vec<u32>>>();
    matches!((parts(a), parts(b)), (Some(x), Some(y)) if x.len() == 4 && x == y)
}

/// "a", "a and b", "a, b and c".
fn join_words(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway folder under the temporary directory that stands in for /sys or /proc. Removed
    /// when dropped.
    struct Tree(PathBuf);

    impl Tree {
        fn new(name: &str) -> Tree {
            let root = std::env::temp_dir().join(format!("machlume-hw-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Tree(root)
        }

        fn file(&self, path: &str, text: &str) -> &Tree {
            let p = self.0.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
            self
        }

        fn dir(&self, path: &str) -> &Tree {
            std::fs::create_dir_all(self.0.join(path)).unwrap();
            self
        }

        /// A symbolic link at `path` to `target` inside the tree.
        fn link(&self, path: &str, target: &str) -> &Tree {
            let p = self.0.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(self.0.join(target), p).unwrap();
            self
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// One CPU: its core's CPU list and its caches as (level, type, size, CPUs sharing it).
    fn cpu(t: &Tree, n: u32, siblings: &str, caches: &[(u8, &str, &str, &str)]) {
        let d = format!("devices/system/cpu/cpu{n}");
        t.file(&format!("{d}/topology/physical_package_id"), "0\n").file(&format!("{d}/topology/die_id"), "0\n").file(&format!("{d}/topology/core_cpus_list"), &format!("{siblings}\n"));
        for (i, (level, kind, size, shared)) in caches.iter().enumerate() {
            let leaf = format!("{d}/cache/index{i}");
            t.file(&format!("{leaf}/level"), &format!("{level}\n")).file(&format!("{leaf}/type"), &format!("{kind}\n")).file(&format!("{leaf}/size"), &format!("{size}\n")).file(&format!("{leaf}/shared_cpu_list"), &format!("{shared}\n"));
        }
    }

    fn summary(caches: &[CacheInfo]) -> Vec<(u8, &str, u64, u32)> {
        caches.iter().map(|c| (c.level, c.kind.as_str(), c.size_bytes, c.count)).collect()
    }

    fn classes(info: &CpuInfo) -> Vec<(u8, u32, u32)> {
        info.core_classes.iter().map(|c| (c.efficiency_class, c.cores, c.logical_processors)).collect()
    }

    fn read_cpu(t: &Tree, capacity_classes: bool) -> CpuInfo {
        let mut info = CpuInfo::default();
        topology(t.path(), &online_cpus(t.path()), capacity_classes).apply(&mut info);
        info
    }

    #[test]
    fn meminfo() {
        let text = "MemTotal:        7426476 kB\nMemFree:         1884260 kB\nMemAvailable:    4678256 kB\nBuffers:          162000 kB\n";
        assert_eq!(parse_meminfo(text), (Some(7426476 * 1024), Some(4678256 * 1024)));
        assert_eq!(parse_meminfo("MemTotal: 1024 kB\n"), (Some(1 << 20), None), "a kernel before 3.14 writes no MemAvailable");
        assert_eq!(parse_meminfo("MemTotal: lots\nMemAvailable: 12 MB\n"), (None, None), "malformed values are not guessed at");
        assert_eq!(parse_meminfo(""), (None, None));
    }

    #[test]
    fn cpuinfo_names_the_processor() {
        let x86 = "processor\t: 0\nvendor_id\t: GenuineIntel\nmodel\t\t: 142\nmodel name\t: Intel(R) Core(TM) i5-10210U CPU @ 1.60GHz\n";
        assert_eq!(cpuinfo_brand(x86).as_deref(), Some("Intel(R) Core(TM) i5-10210U CPU @ 1.60GHz"));
        // A Raspberry Pi kernel on 64-bit Arm: no model name, a board model and the chip.
        let pi = "processor\t: 0\nBogoMIPS\t: 108.00\nCPU part\t: 0xd08\n\nHardware\t: BCM2835\nRevision\t: c03111\nModel\t\t: Raspberry Pi 4 Model B Rev 1.1\n";
        assert_eq!(cpuinfo_brand(pi).as_deref(), Some("Raspberry Pi 4 Model B Rev 1.1"));
        assert_eq!(cpuinfo_brand("Hardware\t: Qualcomm Technologies, Inc SM8250\n").as_deref(), Some("Qualcomm Technologies, Inc SM8250"));
        // 32-bit Arm writes a model name as well, which wins.
        assert_eq!(cpuinfo_brand("model name\t: ARMv7 Processor rev 3 (v7l)\nModel\t\t: Raspberry Pi 3\n").as_deref(), Some("ARMv7 Processor rev 3 (v7l)"));
        assert_eq!(cpuinfo_brand("processor\t: 0\nCPU implementer\t: 0x51\nmodel name\t:\n"), None, "an empty value names nothing");

        let t = Tree::new("brand");
        t.file("cpuinfo", "processor\t: 0\nCPU implementer\t: 0x51\n").file("device-tree/model", "Lenovo ThinkPad T14s Gen 6\0");
        assert_eq!(cpu_brand(t.path()).as_deref(), Some("Lenovo ThinkPad T14s Gen 6"), "the device tree's model when /proc/cpuinfo names nothing");
        assert_eq!(cpu_brand(&t.path().join("missing")), None);
    }

    #[test]
    fn cache_sizes() {
        assert_eq!(parse_cache_size("32K"), Some(32 << 10));
        assert_eq!(parse_cache_size("6144K\n"), Some(6144 << 10));
        assert_eq!(parse_cache_size("1M"), Some(1 << 20));
        assert_eq!(parse_cache_size("2G"), Some(2 << 30));
        assert_eq!(parse_cache_size("512"), Some(512));
        assert_eq!(parse_cache_size("48 KiB"), Some(48 << 10));
        for bad in ["", "K", "0K", "12Q", "-1K", "1.5M"] {
            assert_eq!(parse_cache_size(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn proc_stat_lists_the_online_cpus() {
        let text = "cpu  10 0 5 100 0 0 0 0 0 0\ncpu0 5 0 2 50 0 0 0 0 0 0\ncpu2 5 0 3 50 0 0 0 0 0 0\nintr 12345\nctxt 999\n";
        assert_eq!(stat_cpus(text), [0, 2]);
        assert!(stat_cpus("").is_empty());
    }

    /// The development PC: 4 cores, 8 threads (CPU n and n+4 share a core), not hybrid.
    #[test]
    fn a_four_core_eight_thread_cpu() {
        let t = Tree::new("smt");
        t.file("devices/system/cpu/online", "0-7\n");
        for n in 0..8 {
            let core = format!("{},{}", n % 4, n % 4 + 4);
            cpu(&t, n, &core, &[(1, "Data", "32K", &core), (1, "Instruction", "32K", &core), (2, "Unified", "256K", &core), (3, "Unified", "6144K", "0-7")]);
            t.file(&format!("devices/system/cpu/cpu{n}/cpu_capacity"), "1024\n");
        }
        for capacity_classes in [false, true] {
            let info = read_cpu(&t, capacity_classes);
            assert_eq!(info.logical_ids, ["0", "1", "2", "3", "4", "5", "6", "7"]);
            assert_eq!((info.physical_cores, info.logical_processors), (4, 8));
            assert_eq!(info.logical_classes, [0; 8], "equal capacities are not a hybrid");
            assert_eq!(classes(&info), [(0, 4, 8)]);
            // As Windows orders them: by level, then unified, instruction, data.
            assert_eq!(summary(&info.caches), [(1, "instruction", 32 << 10, 4), (1, "data", 32 << 10, 4), (2, "unified", 256 << 10, 4), (3, "unified", 6 << 20, 1)]);
        }
    }

    /// An Intel hybrid laptop CPU: 2 performance cores with 2 threads each (CPUs 0-3), 8 efficiency
    /// cores (4-11) in two clusters of 4 that share an L2. CPU 11 is offline.
    #[test]
    fn an_intel_hybrid_cpu_with_an_offline_cpu() {
        let t = Tree::new("hybrid");
        t.file("devices/system/cpu/online", "0-10\n").file("devices/cpu_core/cpus", "0-3\n").file("devices/cpu_atom/cpus", "4-11\n");
        for n in 0..4 {
            let core = if n < 2 { "0-1" } else { "2-3" };
            cpu(&t, n, core, &[(1, "Data", "48K", core), (1, "Instruction", "32K", core), (2, "Unified", "1280K", core), (3, "Unified", "12288K", "0-10")]);
            // The favoured cores have a higher capacity; the hybrid lists still decide.
            t.file(&format!("devices/system/cpu/cpu{n}/cpu_capacity"), if n < 2 { "1024\n" } else { "1000\n" });
        }
        for n in 4..12 {
            let own = n.to_string();
            let cluster = if n < 8 { "4-7" } else if n < 11 { "8-10" } else { "8-11" };
            cpu(&t, n, &own, &[(1, "Data", "32K", &own), (1, "Instruction", "64K", &own), (2, "Unified", "2048K", cluster), (3, "Unified", "12288K", "0-10")]);
            t.file(&format!("devices/system/cpu/cpu{n}/cpu_capacity"), "600\n");
        }
        for capacity_classes in [false, true] {
            let info = read_cpu(&t, capacity_classes);
            assert_eq!(info.logical_ids, (0..=10).map(|n| n.to_string()).collect::<Vec<_>>(), "the offline CPU 11 is left out");
            assert_eq!(info.logical_classes, [1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
            assert_eq!((info.physical_cores, info.logical_processors), (9, 11));
            assert_eq!(classes(&info), [(1, 2, 4), (0, 7, 7)], "performance cores first");
            // Sizes are those of the caches serving CPU 0, a performance core; counts cover every online CPU.
            assert_eq!(summary(&info.caches), [(1, "instruction", 32 << 10, 9), (1, "data", 48 << 10, 9), (2, "unified", 1280 << 10, 4), (3, "unified", 12 << 20, 1)]);
        }
        // With CPUs 4-10 offline, every online CPU is a performance core: one kind, class 0.
        t.file("devices/system/cpu/online", "0-3\n");
        let info = read_cpu(&t, false);
        assert_eq!(info.logical_classes, [0; 4]);
        assert_eq!(classes(&info), [(0, 2, 4)]);
    }

    /// An Arm big.LITTLE system in three kinds (4 small, 3 middle, 1 large core), told apart by
    /// capacity, which counts only where capacities describe kinds of core.
    #[test]
    fn arm_capacities_rank_the_classes() {
        let t = Tree::new("biglittle");
        t.file("devices/system/cpu/online", "0-7\n");
        for n in 0..8 {
            cpu(&t, n, &n.to_string(), &[]);
            t.file(&format!("devices/system/cpu/cpu{n}/cpu_capacity"), if n < 4 { "446\n" } else if n < 7 { "871\n" } else { "1024\n" });
        }
        let info = read_cpu(&t, true);
        assert_eq!(info.logical_classes, [0, 0, 0, 0, 1, 1, 1, 2]);
        assert_eq!(classes(&info), [(2, 1, 1), (1, 3, 3), (0, 4, 4)]);
        assert!(info.caches.is_empty());
        let x86 = read_cpu(&t, false);
        assert_eq!(x86.logical_classes, [0; 8]);
        assert_eq!(classes(&x86), [(0, 8, 8)]);
        // A CPU without a capacity: no ranking at all rather than a partial one.
        std::fs::remove_file(t.path().join("devices/system/cpu/cpu5/cpu_capacity")).unwrap();
        assert_eq!(read_cpu(&t, true).logical_classes, [0; 8]);
    }

    #[test]
    fn malformed_and_missing_files_do_not_panic() {
        let t = Tree::new("malformed");
        t.file("devices/system/cpu/online", "garbage\n");
        assert!(online_cpus(t.path()).is_empty());
        // CPUs with no topology files count as cores of their own; broken cache leaves are skipped.
        t.file("devices/system/cpu/online", "0-1\n").file("devices/cpu_core/cpus", "\n");
        t.file("devices/system/cpu/cpu0/cache/index0/level", "one\n").file("devices/system/cpu/cpu0/cache/index0/type", "Data\n").file("devices/system/cpu/cpu0/cache/index0/size", "32K\n");
        t.file("devices/system/cpu/cpu0/cache/index1/level", "2\n").file("devices/system/cpu/cpu0/cache/index1/type", "Trace\n").file("devices/system/cpu/cpu0/cache/index1/size", "1M\n");
        t.file("devices/system/cpu/cpu1/cache/index0/level", "2\n").file("devices/system/cpu/cpu1/cache/index0/type", "Unified\n").file("devices/system/cpu/cpu1/cache/index0/size", "1M\n");
        let info = read_cpu(&t, true);
        assert_eq!((info.physical_cores, info.logical_processors), (2, 2));
        assert_eq!(classes(&info), [(0, 2, 2)]);
        assert_eq!(summary(&info.caches), [(2, "unified", 1 << 20, 1)], "a leaf without shared_cpu_list serves its own CPU");
        // Nothing at all.
        let mut empty = CpuInfo::default();
        topology(&t.path().join("missing"), &[], true).apply(&mut empty);
        assert_eq!((empty.physical_cores, empty.logical_processors, empty.core_classes.len()), (0, 0, 0));
    }

    const IDS: &str = "# pci.ids\n1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\t15bf  Phoenix1\n\t163f  VanGogh [AMD Custom GPU 0405]\n\t744c  Navi 31 [Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M]\n\t7460  Navi 32 GL-XL [AMD Radeon PRO V710]\n10de  NVIDIA Corporation\n\t2684  AD102 [GeForce RTX 4090]\n\t2860  AD106M [GeForce RTX 4070 Max-Q / Mobile]\n1af4  Red Hat, Inc.\n\t1050  Virtio 1.0 GPU\n8086  Intel Corporation\n\t56a0  DG2 [Arc A770]\n\t7d55  Meteor Lake-P [Intel Arc Graphics]\n\t9b41  CometLake-U GT2 [UHD Graphics]\nC 00  Unclassified device\n";

    #[test]
    fn gpu_names() {
        assert_eq!(ids_name(IDS, 0x8086, 0x9b41).as_deref(), Some("Intel UHD Graphics"));
        assert_eq!(ids_name(IDS, 0x8086, 0x7d55).as_deref(), Some("Intel Arc Graphics"), "the vendor is not repeated");
        assert_eq!(ids_name(IDS, 0x10de, 0x2860).as_deref(), Some("NVIDIA GeForce RTX 4070 Max-Q / Mobile"));
        assert_eq!(ids_name(IDS, 0x1002, 0x15bf).as_deref(), Some("AMD Phoenix1"));
        assert_eq!(ids_name(IDS, 0x1002, 0x7460).as_deref(), Some("AMD Radeon PRO V710"));
        assert_eq!(ids_name(IDS, 0x1af4, 0x1050).as_deref(), Some("Red Hat, Inc. Virtio 1.0 GPU"), "a vendor without a short name keeps the database's name");
        assert_eq!(ids_name(IDS, 0x8086, 0xffff), None);
        assert_eq!(ids_name(IDS, 0x1234, 0x1111), None);
        assert_eq!(id_name(0x8086, 0x9b41), "Intel GPU 9b41");
        assert_eq!(id_name(0x10de, 0x2860), "NVIDIA GPU 2860");
        assert_eq!(id_name(0x1234, 0x1111), "GPU 1234:1111");
        assert!(starts_with_word("Intel Arc Graphics", "intel"));
        assert!(!starts_with_word("Intelligent Graphics", "Intel"));
        assert!(!starts_with_word("AMD", "AMD Radeon"));
        assert!(same_pci_address("00000000:01:00.0", "0000:01:00.0"));
        assert!(same_pci_address("0000:C4:00.0", "0000:c4:00.0"));
        assert!(!same_pci_address("0000:01:00.0", "0000:01:00.1"));
        assert!(!same_pci_address("junk", "junk"));
        assert_eq!(join_words(&["a".into(), "b".into(), "c".into()]), "a, b and c");
    }

    fn pci(address: &str, vendor: u32, driver: Option<&str>) -> PciDevice {
        PciDevice { address: address.into(), vendor, class: 0x030000, driver: driver.map(String::from), ..Default::default() }
    }

    #[test]
    fn integrated_and_software_rules() {
        assert!(is_integrated(&pci("0000:00:02.0", 0x8086, Some("i915")), None, &[]));
        assert!(is_integrated(&pci("0000:00:02.0", 0x8086, Some("xe")), None, &[]));
        assert!(!is_integrated(&pci("0000:03:00.0", 0x8086, Some("i915")), None, &[]), "an Arc card is off bus 0");
        assert!(!is_integrated(&pci("0000:00:02.0", 0x8086, Some("vfio-pci")), None, &[]));
        assert!(!is_integrated(&pci("10000:00:02.0", 0x8086, Some("i915")), None, &[]));
        let amd = pci("0000:c4:00.0", 0x1002, Some("amdgpu"));
        assert!(is_integrated(&amd, Some(512 << 20), &["Phoenix1"]));
        assert!(is_integrated(&amd, Some(1 << 30), &[]), "1 GiB of video memory is a carve-out");
        assert!(!is_integrated(&amd, Some(24 << 30), &["Navi 31 [Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M]"]));
        assert!(is_integrated(&amd, Some(64 << 30), &["Strix Halo [Radeon Graphics / Radeon 8050S Graphics / Radeon 8060S Graphics]"]), "a large carve-out on an APU");
        assert!(is_integrated(&amd, None, &["HawkPoint1"]));
        assert!(is_integrated(&amd, None, &["VanGogh [AMD Custom GPU 0405]"]));
        assert!(is_integrated(&amd, None, &["Granite Ridge [Radeon Graphics]"]));
        assert!(!is_integrated(&amd, None, &[]));
        assert!(!is_integrated(&pci("0000:01:00.0", 0x10de, Some("nvidia")), Some(256 << 20), &["Raven"]));
        for v in [0x1af4, 0x1234, 0x1b36, 0x15ad, 0x1414, 0x80ee, 0x1a03, 0x102b] {
            assert!(DISPLAY_ONLY_VENDORS.contains(&v));
        }
        for v in [0x8086, 0x1002, 0x10de, 0x5143] {
            assert!(!DISPLAY_ONLY_VENDORS.contains(&v));
        }
    }

    /// A PCI display controller in the fake tree, listed on the bus, with a DRM card when `card` is set.
    fn display(t: &Tree, address: &str, vendor: u32, device: u32, class: u32, driver: Option<&str>, card: Option<u32>) -> String {
        let dir = format!("devices/pci0000:00/{address}");
        t.file(&format!("{dir}/vendor"), &format!("0x{vendor:04x}\n")).file(&format!("{dir}/device"), &format!("0x{device:04x}\n")).file(&format!("{dir}/class"), &format!("0x{class:06x}\n"));
        if let Some(d) = driver {
            t.link(&format!("{dir}/driver"), &format!("bus/pci/drivers/{d}"));
        }
        t.link(&format!("bus/pci/devices/{address}"), &dir);
        if let Some(n) = card {
            t.link(&format!("class/drm/card{n}/device"), &dir);
        }
        dir
    }

    #[test]
    fn gpus_from_a_fake_sysfs() {
        let t = Tree::new("gpus");
        let gib = 1u64 << 30;
        // The development PC's Intel GPU, its connector and its render node.
        display(&t, "0000:00:02.0", 0x8086, 0x9b41, 0x030000, Some("i915"), Some(1));
        t.dir("class/drm/card1-eDP-1").link("class/drm/renderD128/device", "devices/pci0000:00/0000:00:02.0");
        // A firmware framebuffer that stayed because no GPU driver took over.
        t.file("devices/platform/simple-framebuffer.0/uevent", "").link("devices/platform/simple-framebuffer.0/driver", "bus/platform/drivers/simple-framebuffer").link("class/drm/card0/device", "devices/platform/simple-framebuffer.0");
        // An NVIDIA laptop GPU on NVIDIA's driver, which NVML lists; a second card for the same device.
        display(&t, "0000:01:00.0", 0x10de, 0x2860, 0x030200, Some("nvidia"), Some(2));
        t.link("class/drm/card9/device", "devices/pci0000:00/0000:01:00.0");
        // An AMD APU and an AMD graphics card on amdgpu.
        let apu = display(&t, "0000:c4:00.0", 0x1002, 0x15bf, 0x030000, Some("amdgpu"), Some(3));
        t.file(&format!("{apu}/mem_info_vram_total"), &format!("{}\n", 512u64 << 20)).file(&format!("{apu}/mem_info_gtt_total"), &format!("{}\n", 16 * gib)).file(&format!("{apu}/product_name"), "\n");
        let card = display(&t, "0000:03:00.0", 0x1002, 0x744c, 0x030000, Some("amdgpu"), Some(4));
        t.file(&format!("{card}/mem_info_vram_total"), &format!("{}\n", 24 * gib)).file(&format!("{card}/mem_info_gtt_total"), &format!("{}\n", 31 * gib));
        // An Intel Arc card, a VirtIO GPU, a non-display PCI device with a DRM card.
        display(&t, "0000:04:00.0", 0x8086, 0x56a0, 0x030000, Some("i915"), Some(5));
        display(&t, "0000:00:01.0", 0x1af4, 0x1050, 0x030000, Some("virtio-pci"), Some(6));
        display(&t, "0000:07:00.0", 0x1002, 0x74a1, 0x120000, Some("amdgpu"), Some(7));
        // NVIDIA's driver without nvidia-drm (no card), named by the driver's /proc file; a GPU
        // without any driver; one reserved for virtual machines.
        display(&t, "0000:05:00.0", 0x10de, 0x2684, 0x030000, Some("nvidia"), None);
        t.file("proc/driver/nvidia/gpus/0000:05:00.0/information", "Model: \t\t NVIDIA GeForce RTX 4090\nIRQ:   \t\t 155\nBus Location: \t 0000:05:00.0\n");
        display(&t, "0000:06:00.0", 0x10de, 0x2684, 0x030000, None, None);
        display(&t, "0000:08:00.0", 0x10de, 0x2684, 0x030000, Some("vfio-pci"), None);

        let nvml_called = std::cell::Cell::new(0);
        let nvml = || {
            nvml_called.set(nvml_called.get() + 1);
            vec![NvmlGpu { pci_address: "00000000:01:00.0".into(), name: "NVIDIA GeForce RTX 4070 Laptop GPU".into(), memory_total: 8 * gib }]
        };
        let (gpus, notes) = gpus(t.path(), &t.path().join("proc"), 32 * gib, Some(IDS), nvml);
        assert_eq!(nvml_called.get(), 1);
        let rows: Vec<(&str, &str, bool, bool, u64, u64)> = gpus.iter().map(|g| (g.luid.as_str(), g.name.as_str(), g.integrated, g.software, g.dedicated_video_memory, g.shared_system_memory)).collect();
        assert_eq!(
            rows,
            [
                ("pci_0000_00_01_0", "Red Hat, Inc. Virtio 1.0 GPU", false, true, 0, 0),
                ("pci_0000_00_02_0", "Intel UHD Graphics", true, false, 0, 32 * gib),
                ("pci_0000_01_00_0", "NVIDIA GeForce RTX 4070 Laptop GPU", false, false, 8 * gib, 0),
                ("pci_0000_03_00_0", "AMD Radeon RX 7900 XT/7900 XTX/7900 GRE/7900M", false, false, 24 * gib, 31 * gib),
                ("pci_0000_04_00_0", "Intel Arc A770", false, false, 0, 0),
                ("pci_0000_05_00_0", "NVIDIA GeForce RTX 4090", false, false, 0, 0),
                ("pci_0000_c4_00_0", "AMD Phoenix1", true, false, 512 << 20, 16 * gib),
            ]
        );
        let intel = &gpus[1];
        assert_eq!((intel.vendor_id, intel.device_id, intel.vendor.as_str(), intel.driver.as_deref()), (0x8086, 0x9b41, "Intel", Some("i915")));
        assert_eq!(gpus[2].vendor, "NVIDIA");
        assert_eq!(gpus[6].vendor, "AMD");
        assert!(gpus.iter().all(|g| g.luid.starts_with("pci_") && !g.luid.contains('.')));
        assert_eq!(notes.len(), 5, "{notes:#?}");
        assert_eq!(notes[0], "card0 (driver simple-framebuffer) is not a PCI device, so it is not listed as a GPU.");
        assert_eq!(notes[1], "NVIDIA GeForce RTX 4090 (0000:06:00.0) is not listed: no kernel driver is bound to it, so nothing can run on it.");
        assert_eq!(notes[2], "NVIDIA GeForce RTX 4090 (0000:08:00.0) is not listed: it is bound to vfio-pci, which reserves it for virtual machines.");
        assert_eq!(notes[3], "Memory size of Intel Arc A770 (0000:04:00.0) unavailable: the app reads no memory size from the i915 and xe drivers.");
        assert!(notes[4].starts_with("Memory size of NVIDIA GeForce RTX 4090 (0000:05:00.0) unavailable: NVML"), "{}", notes[4]);

        // Without the PCI ID database, names fall back to IDs, said once.
        let (bare, bare_notes) = super::gpus(t.path(), &t.path().join("proc"), 32 * gib, None, Vec::new);
        let names: Vec<&str> = bare.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["GPU 1af4:1050", "Intel GPU 9b41", "NVIDIA GPU 2860", "AMD GPU 744c", "Intel GPU 56a0", "NVIDIA GeForce RTX 4090", "AMD GPU 15bf"]);
        assert!(bare[6].integrated, "an APU's carve-out still says integrated");
        assert_eq!(bare_notes.iter().filter(|n| n.contains("pci.ids")).count(), 1, "{bare_notes:#?}");
        assert!(bare_notes.iter().any(|n| n.starts_with("Memory size of NVIDIA GPU 2860 (0000:01:00.0) unavailable: NVML")), "{bare_notes:#?}");
    }

    #[test]
    fn no_gpus_at_all() {
        let t = Tree::new("nogpu");
        let called = std::cell::Cell::new(false);
        let (gpus, notes) = gpus(t.path(), t.path(), 1 << 30, Some(IDS), || {
            called.set(true);
            Vec::new()
        });
        assert!(gpus.is_empty() && notes.is_empty());
        assert!(!called.get(), "NVML is not loaded without an NVIDIA GPU on NVIDIA's driver");
    }

    /// Passes on any Linux, including a CI virtual machine with no GPU.
    #[test]
    fn discovers_this_machine() {
        let h = discover();
        assert_eq!(h.platform, "linux");
        assert!(!h.os.is_empty());
        let c = &h.cpu;
        assert!(c.logical_processors >= 1, "{c:?}");
        assert!(1 <= c.physical_cores && c.physical_cores <= c.logical_processors, "{c:?}");
        assert_eq!(c.logical_ids.len(), c.logical_processors as usize);
        assert_eq!(c.logical_classes.len(), c.logical_ids.len());
        assert!(!c.core_classes.is_empty());
        assert_eq!(c.core_classes.iter().map(|k| k.cores).sum::<u32>(), c.physical_cores);
        assert_eq!(c.core_classes.iter().map(|k| k.logical_processors).sum::<u32>(), c.logical_processors);
        assert!(c.core_classes.windows(2).all(|w| w[0].efficiency_class > w[1].efficiency_class), "highest class first");
        assert!(c.default_threads >= 1);
        assert!(h.memory.total_bytes > 256 << 20);
        assert!(h.memory.available_bytes <= h.memory.total_bytes);
        for g in &h.gpus {
            assert!(g.luid.starts_with("pci_") && !g.luid.contains('.'), "{g:?}");
            assert!(!g.name.is_empty(), "{g:?}");
        }
    }
}
