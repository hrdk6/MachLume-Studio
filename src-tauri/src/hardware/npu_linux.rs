//! NPU discovery on Linux: PCI devices whose IDs are NPUs according to the kernel's own drivers
//! (intel_vpu, amdxdna), other processing accelerators (PCI class 0x12), and the accelerator devices
//! the kernel created for them (/sys/class/accel and /dev/accel). Everything here only reads, and
//! only what a normal user can read.
//!
//! Verified on a PC without an NPU (nothing is listed) and on fake sysfs trees in the tests below.
//! Not yet verified on a PC with an Intel or AMD NPU.

use super::npu::{NpuDriver, NpuInfo, npu_generation, subsystem_label};
use super::{pci_key, vendor_name};
use crate::linux::{self, PciDevice};
use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// The NPUs and other compute accelerators on this PC, and notes on what could not be read.
pub fn discover() -> (Vec<NpuInfo>, Vec<String>) {
    // The PCI ID database is read only when a device needs a name from it.
    let ids = std::cell::OnceCell::new();
    let names = |vendor, device| match ids.get_or_init(linux::pci_ids) {
        Some(text) => linux::pci_names_in(text, vendor, device),
        None => (None, None),
    };
    discover_in(Path::new("/sys"), Path::new("/dev"), linux::read("/proc/sys/kernel/osrelease").as_deref(), &names)
}

/// Vendor and device names from the PCI ID database.
type Names<'a> = &'a dyn Fn(u32, u32) -> (Option<String>, Option<String>);

/// Discovery under a sysfs root and a /dev root (fake trees in the tests). `kernel` is the kernel
/// release.
fn discover_in(sys: &Path, dev: &Path, kernel: Option<&str>, names: Names) -> (Vec<NpuInfo>, Vec<String>) {
    let mut notes = Vec::new();
    let accel = accel_devices(sys, &mut notes);
    let bus = sys.join("bus/pci/devices");
    let mut dirs: Vec<PathBuf> = match std::fs::read_dir(&bus) {
        Ok(d) => d.flatten().map(|e| e.path()).collect(),
        Err(e) => {
            notes.push(format!("NPUs unavailable: /sys/bus/pci/devices could not be read ({e})."));
            Vec::new()
        }
    };
    dirs.sort();
    let mut out = Vec::new();
    for dir in dirs {
        let Some(d) = linux::pci_device(&dir) else { continue };
        let kind = if npu_generation(d.vendor, d.device).is_some() {
            "npu"
        } else if d.base_class() == 0x12 {
            "accelerator"
        } else {
            continue;
        };
        // The accel device the driver made for it, from /sys/class/accel, or else from the device's own folder.
        let node = accel.get(&d.address).cloned().or_else(|| first_accel(&dir.join("accel")));
        out.push(describe(&d, &dir, kind, node.as_deref(), sys, dev, kernel, names));
    }
    // NPUs first, then the other accelerators, each in PCI address order.
    out.sort_by_key(|n| n.kind != "npu");
    (out, notes)
}

/// The accel devices in /sys/class/accel, by the PCI address of the device each belongs to. One that
/// is not a PCI device (an NPU built into an Arm system on a chip) gets a note.
fn accel_devices(sys: &Path, notes: &mut Vec<String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(dir) = std::fs::read_dir(sys.join("class/accel")) else { return out };
    let mut names: Vec<String> = dir.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| is_accel_name(n)).collect();
    names.sort_by_key(|n| accel_number(n));
    for name in names {
        let device = sys.join("class/accel").join(&name).join("device");
        let address = std::fs::canonicalize(&device).ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned())).filter(|a| linux::is_pci_address(a));
        match address {
            Some(a) => {
                out.entry(a).or_insert(name);
            }
            None => {
                let driver = linux::link_name(device.join("driver")).map(|d| format!(", driver {d}")).unwrap_or_default();
                notes.push(format!("{name} in /sys/class/accel is a compute accelerator that is not a PCI device{driver}; MachLume Studio lists PCI devices only."));
            }
        }
    }
    out
}

/// "accel0", "accel12".
fn is_accel_name(name: &str) -> bool {
    name.strip_prefix("accel").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

fn accel_number(name: &str) -> u32 {
    name.trim_start_matches("accel").parse().unwrap_or(u32::MAX)
}

/// The lowest-numbered accel device in a PCI device's accel folder.
fn first_accel(dir: &Path) -> Option<String> {
    let names = std::fs::read_dir(dir).ok()?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| is_accel_name(n));
    names.min_by_key(|n| accel_number(n))
}

/// The kernel driver that lists the NPU's PCI ID, and the word its kernel messages carry.
fn npu_driver(vendor: u32) -> (&'static str, &'static str) {
    match vendor {
        0x1022 => ("amdxdna", "amdxdna"),
        _ => ("intel_vpu", "vpu"),
    }
}

#[allow(clippy::too_many_arguments)]
fn describe(d: &PciDevice, dir: &Path, kind: &str, accel: Option<&str>, sys: &Path, dev: &Path, kernel: Option<&str>, names: Names) -> NpuInfo {
    let npu = kind == "npu";
    let (ids_vendor, ids_device) = if npu && d.vendor == 0x8086 { (None, None) } else { names(d.vendor, d.device) };
    let vendor = match vendor_name(d.vendor) {
        "Unknown" => ids_vendor.clone().unwrap_or_else(|| "Unknown".into()),
        v => v.to_string(),
    };
    let mut identified_by = vec![if npu {
        format!("Its PCI ID {:04x}:{:04x} is an NPU in the list of Linux's {} driver.", d.vendor, d.device, npu_driver(d.vendor).0)
    } else {
        format!("Its PCI class (0x{:04x}, processing accelerator) marks it as a compute accelerator.", d.class >> 8)
    }];
    let node = accel.map(|a| format!("/dev/accel/{a}"));
    let (status, status_detail) = match &d.driver {
        None => unbound(d, npu, sys, kernel),
        Some(drv) => {
            let node_exists = accel.is_some_and(|a| dev.join("accel").join(a).exists());
            identified_by.push(match (&node, node_exists) {
                (Some(n), true) => format!("The kernel bound {drv} to it and created {n}."),
                _ => format!("The kernel bound {drv} to it."),
            });
            bound(d, drv, npu, accel, dev)
        }
    };
    let driver = match &d.driver {
        Some(drv) => {
            // The module that holds the driver, whose version file only some modules have.
            let module = linux::link_name(dir.join("driver/module")).unwrap_or_else(|| drv.clone());
            NpuDriver { provider: Some("Linux kernel".into()), version: linux::read(sys.join("module").join(module).join("version")).filter(|v| !v.is_empty()).or_else(|| kernel.map(str::to_string)), date: None, inf: None, service: Some(drv.clone()), key: None }
        }
        None => NpuDriver::default(),
    };
    NpuInfo {
        name: device_name(d, npu, ids_vendor, ids_device),
        vendor,
        vendor_id: d.vendor,
        device_id: d.device,
        subsystem: (d.subsystem_vendor != 0 || d.subsystem_device != 0).then(|| subsystem_label((d.subsystem_device << 16) | (d.subsystem_vendor & 0xffff))),
        revision: Some(d.revision as u32),
        kind: kind.into(),
        generation: npu_generation(d.vendor, d.device).map(str::to_string),
        instance_id: Some(d.address.clone()),
        hardware_ids: linux::read(dir.join("modalias")).filter(|m| !m.is_empty()).into_iter().collect(),
        luid: Some(pci_key(&d.address)),
        driver,
        status: status.into(),
        status_detail,
        identified_by,
        ..Default::default()
    }
}

/// Intel's NPUs carry the name Intel's Windows driver gives them, so both systems agree; others are
/// named from the PCI ID database, or by vendor and device ID.
fn device_name(d: &PciDevice, npu: bool, ids_vendor: Option<String>, ids_device: Option<String>) -> String {
    if npu && d.vendor == 0x8086 {
        return "Intel AI Boost".into();
    }
    let short = match vendor_name(d.vendor) {
        "Unknown" => ids_vendor,
        v => Some(v.to_string()),
    };
    let from_ids = ids_device.map(|n| linux::marketing_name(&n)).filter(|n| !n.is_empty()).map(|n| match &short {
        Some(s) if !starts_with_word(&n, s) => format!("{s} {n}"),
        _ => n,
    });
    from_ids.unwrap_or_else(|| match vendor_name(d.vendor) {
        "AMD" if npu => "AMD NPU".into(),
        "Unknown" => format!("Accelerator {:04x}:{:04x}", d.vendor, d.device),
        v => format!("{v} accelerator {:04x}", d.device),
    })
}

/// Whether `text` starts with `word` (ignoring ASCII case) followed by the end or a non-alphanumeric.
fn starts_with_word(text: &str, word: &str) -> bool {
    text.get(..word.len()).is_some_and(|head| head.eq_ignore_ascii_case(word)) && !text[word.len()..].starts_with(|c: char| c.is_alphanumeric())
}

/// Status of a device no driver is bound to.
fn unbound(d: &PciDevice, npu: bool, sys: &Path, kernel: Option<&str>) -> (&'static str, String) {
    if !npu {
        return ("no-driver", "No driver is bound to it, so nothing on this system can use it.".into());
    }
    let (module, word) = npu_driver(d.vendor);
    if sys.join("module").join(module).is_dir() {
        return ("problem", format!("The {module} driver is loaded but did not take this NPU: either this kernel's {module} does not support its generation yet (newer kernels add it), or starting it failed, usually because its firmware did not load. Check `journalctl -k | grep -i {word}`, and that the linux-firmware package is installed."));
    }
    let this = kernel.map(|k| format!("this kernel (Linux {k})")).unwrap_or_else(|| "this kernel".into());
    let detail = match d.vendor {
        0x1022 => format!("No driver is bound to it. The amdxdna driver is in Linux from 6.14; {this} did not bind it."),
        _ => format!("No driver is bound to it. Linux includes the intel_vpu driver from version 6.3 (Meteor Lake; later generations need newer kernels); {this} did not bind it."),
    };
    ("no-driver", detail)
}

/// Status of a device a driver is bound to: whether it made an accel device this account can open.
fn bound(d: &PciDevice, drv: &str, npu: bool, accel: Option<&str>, dev: &Path) -> (&'static str, String) {
    if drv == "vfio-pci" || drv == "pci-stub" {
        return ("disabled", format!("It is bound to {drv}, which sets it aside for a virtual machine, so this system does not use it."));
    }
    let Some(a) = accel else {
        if npu {
            let word = if d.vendor == 0x1022 || d.vendor == 0x8086 { npu_driver(d.vendor).1 } else { drv };
            return ("problem", format!("The {drv} driver is bound to it but created no accel device (/dev/accel), which usually means its firmware did not load. Check `journalctl -k | grep -i {word}`, and that the linux-firmware package is installed."));
        }
        return ("unknown", format!("The {drv} driver is bound to it. It made no accel device (/dev/accel), so MachLume Studio cannot tell whether it works."));
    };
    let shown = format!("/dev/accel/{a}");
    let path = dev.join("accel").join(a);
    let Ok(meta) = std::fs::metadata(&path) else {
        return ("problem", format!("The kernel made {a} for it, but {shown} does not exist, so no program can open it. udev normally creates it when the system starts."));
    };
    if linux::read_writable(&path) {
        return ("working", format!("The {drv} driver runs it, and this account can open {shown}."));
    }
    let owner = linux::account(meta.uid()).map(|a| a.name).unwrap_or_else(|| format!("user {}", meta.uid()));
    let group = linux::group(meta.gid()).map(|g| g.name).unwrap_or_else(|| format!("{}", meta.gid()));
    let (in_session, in_account) = (linux::in_group(&group), linux::account_in_group(&group));
    ("problem", access_problem(&shown, &owner, &group, meta.gid() == 0, meta.mode(), in_session, in_account))
}

/// Why this account cannot open a device node, and what the user can do about it. `in_session`: this
/// process has the node's group; `in_account`: the account is in it in the group database.
fn access_problem(node: &str, owner: &str, group: &str, root_group: bool, mode: u32, in_session: Option<bool>, in_account: Option<bool>) -> String {
    let start = format!("{node} belongs to {owner} and the {group} group (mode {:04o}), and this account cannot open it.", mode & 0o7777);
    let rule = "SUBSYSTEM==\"accel\", KERNEL==\"accel*\", GROUP=\"render\", MODE=\"0660\"";
    if mode & 0o006 == 0o006 || (mode & 0o060 == 0o060 && in_session == Some(true)) {
        format!("{start} Its permissions should allow it, so something else denies access, such as an access control list or a security module.")
    } else if root_group || mode & 0o060 != 0o060 {
        format!("{start} No group may open it, so only root can. A udev rule gives it to the render group, as Intel's NPU driver instructions describe: {rule} in /etc/udev/rules.d/10-intel-vpu.rules. Then add your account to the render group (sudo usermod -aG render $USER) and sign out and in.")
    } else if in_account == Some(true) {
        format!("{start} Your account was added to the {group} group after this session started: sign out and in again so the session has the group.")
    } else {
        format!("{start} Add your account to the {group} group: sudo usermod -aG {group} $USER, then sign out and in.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A throwaway folder under the temporary directory that stands in for /sys and /dev. Removed
    /// when dropped.
    struct Tree(PathBuf);

    impl Tree {
        fn new(name: &str) -> Tree {
            let root = std::env::temp_dir().join(format!("machlume-npu-{name}-{}", std::process::id()));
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

        /// A symbolic link at `path` to `target` inside the tree.
        fn link(&self, path: &str, target: &str) -> &Tree {
            let p = self.0.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(self.0.join(target), p).unwrap();
            self
        }

        fn path(&self, p: &str) -> PathBuf {
            self.0.join(p)
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A PCI device under sys/, listed on the bus, with its driver and accel device when given.
    #[allow(clippy::too_many_arguments)]
    fn pci(t: &Tree, address: &str, vendor: u32, device: u32, subsys: (u32, u32), class: u32, driver: Option<&str>, accel: Option<&str>) {
        let dir = format!("sys/devices/pci0000:00/{address}");
        t.file(&format!("{dir}/vendor"), &format!("0x{vendor:04x}\n"))
            .file(&format!("{dir}/device"), &format!("0x{device:04x}\n"))
            .file(&format!("{dir}/subsystem_vendor"), &format!("0x{:04x}\n", subsys.0))
            .file(&format!("{dir}/subsystem_device"), &format!("0x{:04x}\n", subsys.1))
            .file(&format!("{dir}/class"), &format!("0x{class:06x}\n"))
            .file(&format!("{dir}/revision"), "0x04\n")
            .file(&format!("{dir}/modalias"), &format!("pci:v{vendor:08X}d{device:08X}sv{:08X}sd{:08X}bc{:02X}sc{:02X}i00\n", subsys.0, subsys.1, class >> 16, (class >> 8) & 0xff));
        if let Some(d) = driver {
            t.link(&format!("{dir}/driver"), &format!("sys/bus/pci/drivers/{d}"));
        }
        if let Some(a) = accel {
            t.link(&format!("sys/class/accel/{a}/device"), &dir);
        }
        t.link(&format!("sys/bus/pci/devices/{address}"), &dir);
    }

    const IDS: &str = "1022  Advanced Micro Devices, Inc. [AMD]\n\t17f0  Strix/Krackan/Strix Halo Neural Processing Unit\n1da3  Habana Labs Ltd.\n\t1020  Gaudi2 AI Training Accelerator\n8086  Intel Corporation\n\t7d1d  Meteor Lake NPU\nC 00  Unclassified device\n";

    fn names(v: u32, d: u32) -> (Option<String>, Option<String>) {
        linux::pci_names_in(IDS, v, d)
    }

    #[test]
    fn npus_and_accelerators_from_a_fake_sysfs() {
        let t = Tree::new("discover");
        // A working Intel NPU: intel_vpu bound, accel0 made, and a node this account can open.
        pci(&t, "0000:00:0b.0", 0x8086, 0x7d1d, (0x17aa, 0x381d), 0x120000, Some("intel_vpu"), Some("accel0"));
        t.link("sys/bus/pci/drivers/intel_vpu/module", "sys/module/intel_vpu").file("sys/module/intel_vpu/version", "1.0.0\n").file("dev/accel/accel0", "");
        // An Intel NPU the loaded intel_vpu did not take (a generation this kernel's driver does not know).
        pci(&t, "0000:00:0c.0", 0x8086, 0x643e, (0, 0), 0x120000, None, None);
        // An AMD NPU whose driver made accel1 but whose node is missing from /dev.
        pci(&t, "0000:c5:00.1", 0x1022, 0x17f0, (0x1022, 0x17f0), 0x118000, Some("amdxdna"), Some("accel1"));
        // Another processing accelerator, and a GPU that is not one.
        pci(&t, "0000:03:00.0", 0x1da3, 0x1020, (0, 0), 0x120000, Some("habanalabs"), Some("accel2"));
        t.file("dev/accel/accel2", "");
        pci(&t, "0000:00:02.0", 0x8086, 0x9b41, (0, 0), 0x030000, Some("i915"), None);
        // An accel device that is not on the PCI bus.
        t.file("sys/devices/platform/fdab0000.npu/uevent", "").link("sys/class/accel/accel3/device", "sys/devices/platform/fdab0000.npu");
        let (npus, notes) = discover_in(&t.path("sys"), &t.path("dev"), Some("7.3.0-10-generic"), &names);

        let ids: Vec<&str> = npus.iter().map(|n| n.instance_id.as_deref().unwrap()).collect();
        assert_eq!(ids, ["0000:00:0b.0", "0000:00:0c.0", "0000:c5:00.1", "0000:03:00.0"], "NPUs first, then by address");
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].starts_with("accel3 in /sys/class/accel is a compute accelerator that is not a PCI device"), "{notes:?}");

        let mtl = &npus[0];
        assert_eq!((mtl.name.as_str(), mtl.vendor.as_str(), mtl.kind.as_str()), ("Intel AI Boost", "Intel", "npu"));
        assert_eq!((mtl.vendor_id, mtl.device_id, mtl.revision), (0x8086, 0x7d1d, Some(4)));
        assert_eq!(mtl.subsystem.as_deref(), Some("17aa:381d"));
        assert_eq!(mtl.generation.as_deref(), Some("Meteor Lake generation"));
        assert_eq!(mtl.luid.as_deref(), Some("pci_0000_00_0b_0"));
        assert_eq!(mtl.hardware_ids, ["pci:v00008086d00007D1Dsv000017AAsd0000381Dbc12sc00i00"]);
        assert_eq!(mtl.driver, NpuDriver { provider: Some("Linux kernel".into()), version: Some("1.0.0".into()), date: None, inf: None, service: Some("intel_vpu".into()), key: None });
        assert_eq!(mtl.status, "working", "{}", mtl.status_detail);
        assert_eq!(mtl.status_detail, "The intel_vpu driver runs it, and this account can open /dev/accel/accel0.");
        assert_eq!(mtl.identified_by, ["Its PCI ID 8086:7d1d is an NPU in the list of Linux's intel_vpu driver.", "The kernel bound intel_vpu to it and created /dev/accel/accel0."]);
        assert!(mtl.dx_attributes.is_empty() && mtl.problem_code.is_none() && mtl.shared_memory_bytes.is_none());

        let lnl = &npus[1];
        assert_eq!((lnl.name.as_str(), lnl.status.as_str(), lnl.subsystem.as_deref()), ("Intel AI Boost", "problem", None));
        assert!(lnl.status_detail.starts_with("The intel_vpu driver is loaded but did not take this NPU: either this kernel's intel_vpu does not support its generation yet"), "{}", lnl.status_detail);
        assert_eq!(lnl.driver, NpuDriver::default());
        assert_eq!(lnl.identified_by.len(), 1);

        let amd = &npus[2];
        assert_eq!((amd.name.as_str(), amd.vendor.as_str(), amd.kind.as_str()), ("AMD Strix/Krackan/Strix Halo Neural Processing Unit", "AMD", "npu"));
        assert_eq!(amd.status, "problem");
        assert_eq!(amd.status_detail, "The kernel made accel1 for it, but /dev/accel/accel1 does not exist, so no program can open it. udev normally creates it when the system starts.");
        assert_eq!(amd.identified_by, ["Its PCI ID 1022:17f0 is an NPU in the list of Linux's amdxdna driver.", "The kernel bound amdxdna to it."]);
        assert_eq!(amd.driver.version.as_deref(), Some("7.3.0-10-generic"), "the kernel release when the module has no version");
        assert_eq!(amd.luid.as_deref(), Some("pci_0000_c5_00_1"));

        let gaudi = &npus[3];
        assert_eq!((gaudi.name.as_str(), gaudi.vendor.as_str(), gaudi.kind.as_str()), ("Habana Labs Ltd. Gaudi2 AI Training Accelerator", "Habana Labs Ltd.", "accelerator"));
        assert_eq!(gaudi.generation, None);
        assert_eq!(gaudi.identified_by[0], "Its PCI class (0x1200, processing accelerator) marks it as a compute accelerator.");
    }

    #[test]
    fn statuses_say_what_to_do() {
        let t = Tree::new("status");
        // intel_vpu loaded, but this NPU not bound: its firmware did not load.
        pci(&t, "0000:00:0b.0", 0x8086, 0xb03e, (0, 0), 0x120000, None, None);
        t.file("sys/module/intel_vpu/initstate", "live\n");
        // Bound, but no accel device.
        pci(&t, "0000:c4:00.1", 0x1022, 0x1502, (0, 0), 0x118000, Some("amdxdna"), None);
        // An AMD NPU on a kernel without amdxdna, and one set aside for a virtual machine.
        pci(&t, "0000:c5:00.1", 0x1022, 0x17f0, (0, 0), 0x118000, None, None);
        pci(&t, "0000:c6:00.1", 0x1022, 0x17f0, (0, 0), 0x118000, Some("vfio-pci"), None);
        // An accelerator whose driver made no accel device, and one with no driver.
        pci(&t, "0000:03:00.0", 0x1234, 0x0001, (0, 0), 0x120000, Some("acme"), None);
        pci(&t, "0000:04:00.0", 0x1234, 0x0002, (0, 0), 0x120000, None, None);
        let (npus, _) = discover_in(&t.path("sys"), &t.path("dev"), None, &|_, _| (None, None));
        let by = |a: &str| npus.iter().find(|n| n.instance_id.as_deref() == Some(a)).unwrap();
        let ptl = by("0000:00:0b.0");
        assert_eq!(ptl.status, "problem");
        assert_eq!(ptl.status_detail, "The intel_vpu driver is loaded but did not take this NPU: either this kernel's intel_vpu does not support its generation yet (newer kernels add it), or starting it failed, usually because its firmware did not load. Check `journalctl -k | grep -i vpu`, and that the linux-firmware package is installed.");
        let phx = by("0000:c4:00.1");
        assert_eq!((phx.name.as_str(), phx.status.as_str()), ("AMD NPU", "problem"));
        assert!(phx.status_detail.starts_with("The amdxdna driver is bound to it but created no accel device (/dev/accel)"), "{}", phx.status_detail);
        assert!(phx.status_detail.contains("grep -i amdxdna"));
        let strix = by("0000:c5:00.1");
        assert_eq!(strix.status, "no-driver");
        assert_eq!(strix.status_detail, "No driver is bound to it. The amdxdna driver is in Linux from 6.14; this kernel did not bind it.");
        assert_eq!(by("0000:c6:00.1").status, "disabled");
        let acme = by("0000:03:00.0");
        assert_eq!((acme.name.as_str(), acme.vendor.as_str(), acme.status.as_str()), ("Accelerator 1234:0001", "Unknown", "unknown"));
        assert_eq!(by("0000:04:00.0").status, "no-driver");
    }

    #[test]
    fn access_problems_name_the_fix() {
        let node = "/dev/accel/accel0";
        let add = access_problem(node, "root", "render", false, 0o20660, Some(false), Some(false));
        assert_eq!(add, "/dev/accel/accel0 belongs to root and the render group (mode 0660), and this account cannot open it. Add your account to the render group: sudo usermod -aG render $USER, then sign out and in.");
        let relog = access_problem(node, "root", "render", false, 0o660, Some(false), Some(true));
        assert!(relog.ends_with("Your account was added to the render group after this session started: sign out and in again so the session has the group."), "{relog}");
        let root_only = access_problem(node, "root", "root", true, 0o600, Some(false), Some(false));
        assert!(root_only.contains("only root can") && root_only.contains("GROUP=\"render\", MODE=\"0660\""), "{root_only}");
        let other = access_problem(node, "root", "render", false, 0o660, Some(true), Some(true));
        assert!(other.contains("something else denies access"), "{other}");
    }

    #[test]
    fn this_machine() {
        // Whatever this PC has: every device listed is a PCI NPU or accelerator with a device key.
        let (npus, _) = discover();
        for n in &npus {
            assert!(n.kind == "npu" || n.kind == "accelerator", "{n:?}");
            assert!(n.luid.as_deref().is_some_and(|k| linux::pci_address_of_key(k).is_some()), "{n:?}");
            assert!(["working", "problem", "no-driver", "disabled", "unknown"].contains(&n.status.as_str()), "{n:?}");
            assert!(!n.status_detail.is_empty() && !n.identified_by.is_empty(), "{n:?}");
        }
    }
}
