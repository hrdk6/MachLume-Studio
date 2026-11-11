//! Small readers for Linux's kernel interfaces (/proc and /sys), shared by hardware discovery,
//! telemetry and the NPU code, plus a loader for the vendor libraries some of them use. Everything
//! here only reads, and only what a normal user can read: nothing needs root.

pub mod nvml;

use std::ffi::{CStr, CString, c_void};
use std::path::{Path, PathBuf};

/// A sysfs or procfs file without its trailing newline (or NUL); `None` when it cannot be read.
pub fn read(path: impl AsRef<Path>) -> Option<String> {
    let s = std::fs::read_to_string(path).ok()?;
    Some(s.trim_end_matches(['\n', '\0']).trim().to_string())
}

pub fn read_u64(path: impl AsRef<Path>) -> Option<u64> {
    read(path)?.parse().ok()
}

pub fn read_i64(path: impl AsRef<Path>) -> Option<i64> {
    read(path)?.parse().ok()
}

/// A hexadecimal value as sysfs writes it ("0x8086", or "8086").
pub fn read_hex(path: impl AsRef<Path>) -> Option<u32> {
    let s = read(path)?;
    u32::from_str_radix(s.trim_start_matches("0x"), 16).ok()
}

/// The kernel's CPU list format, "0-3,8,10-11", as CPU numbers in order. Malformed parts are skipped.
pub fn parse_cpu_list(s: &str) -> Vec<u32> {
    let mut out = Vec::new();
    for part in s.trim().split(',').map(str::trim).filter(|p| !p.is_empty()) {
        match part.split_once('-') {
            Some((a, b)) => {
                if let (Ok(a), Ok(b)) = (a.trim().parse::<u32>(), b.trim().parse::<u32>())
                    && a <= b
                    && b - a < 1 << 16
                {
                    out.extend(a..=b);
                }
            }
            None => {
                if let Ok(n) = part.parse() {
                    out.push(n);
                }
            }
        }
    }
    out
}

/// The CPUs that are online now (`/sys/devices/system/cpu/online`).
pub fn online_cpus() -> Vec<u32> {
    read("/sys/devices/system/cpu/online").map(|s| parse_cpu_list(&s)).unwrap_or_default()
}

/// The last component of a symlink's target: `.../0000:00:02.0/driver` gives "i915".
pub fn link_name(path: impl AsRef<Path>) -> Option<String> {
    let target = std::fs::read_link(path).ok()?;
    target.file_name().map(|n| n.to_string_lossy().into_owned())
}

/// Whether this process may read `path` (access(2) with R_OK, so permissions and ACLs both count).
pub fn readable(path: impl AsRef<Path>) -> bool {
    access(path.as_ref(), libc::R_OK)
}

/// Whether this process may open `path` for reading and writing (a device node such as /dev/accel/accel0).
pub fn read_writable(path: impl AsRef<Path>) -> bool {
    access(path.as_ref(), libc::R_OK | libc::W_OK)
}

fn access(path: &Path, mode: libc::c_int) -> bool {
    let Ok(c) = CString::new(path.as_os_str().as_encoded_bytes()) else { return false };
    // SAFETY: `c` is a valid NUL-terminated path for the duration of the call.
    unsafe { libc::access(c.as_ptr(), mode) == 0 }
}

/// Whether the user running the app belongs to `group` (for example "render" or "systemd-journal"),
/// counting the groups this process has now. `None` when the group does not exist on this system.
pub fn in_group(group: &str) -> Option<bool> {
    let name = CString::new(group).ok()?;
    // SAFETY: getgrnam returns a pointer to static storage or null; only gr_gid is read, at once.
    let gid = unsafe {
        let g = libc::getgrnam(name.as_ptr());
        if g.is_null() {
            return None;
        }
        (*g).gr_gid
    };
    // SAFETY: getegid has no preconditions.
    if unsafe { libc::getegid() } == gid {
        return Some(true);
    }
    // SAFETY: with a size of 0, getgroups only returns the count.
    let n = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
    if n <= 0 {
        return Some(false);
    }
    let mut groups = vec![0 as libc::gid_t; n as usize];
    // SAFETY: the buffer holds `n` gid_t values.
    let n = unsafe { libc::getgroups(n, groups.as_mut_ptr()) };
    Some(n > 0 && groups[..n as usize].contains(&gid))
}

/// "Ubuntu 26.10 (Linux 7.3.0-10-generic)": the distribution's PRETTY_NAME from os-release, and the
/// kernel release.
pub fn os_name() -> String {
    let pretty = ["/etc/os-release", "/usr/lib/os-release"].iter().find_map(read).and_then(|text| os_release_field(&text, "PRETTY_NAME")).unwrap_or_else(|| "Linux".into());
    match read("/proc/sys/kernel/osrelease") {
        Some(kernel) => format!("{pretty} (Linux {kernel})"),
        None => pretty,
    }
}

/// One field of an os-release file, unquoted ("PRETTY_NAME=\"Ubuntu 26.10\"" gives "Ubuntu 26.10").
pub fn os_release_field(text: &str, key: &str) -> Option<String> {
    let line = text.lines().find_map(|l| l.trim().strip_prefix(key)?.strip_prefix('='))?;
    let v = line.trim();
    let v = v.strip_prefix('"').and_then(|v| v.strip_suffix('"')).or_else(|| v.strip_prefix('\'').and_then(|v| v.strip_suffix('\''))).unwrap_or(v);
    let v = v.replace("\\\"", "\"").replace("\\\\", "\\");
    (!v.is_empty()).then_some(v)
}

/* ------------------------------------------------------------------ PCI devices */

/// A device on the PCI bus, as /sys/bus/pci/devices lists it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PciDevice {
    /// "0000:00:02.0" (domain:bus:device.function).
    pub address: String,
    /// /sys/bus/pci/devices/0000:00:02.0
    pub path: PathBuf,
    pub vendor: u32,
    pub device: u32,
    pub subsystem_vendor: u32,
    pub subsystem_device: u32,
    /// Class, subclass and programming interface: 0x030000 is a VGA controller, 0x120000 a processing accelerator.
    pub class: u32,
    pub revision: u8,
    /// The kernel driver bound to it ("i915", "amdgpu", "nvidia", "intel_vpu"), if any.
    pub driver: Option<String>,
}

impl PciDevice {
    /// Base class: 0x03 display controllers, 0x12 processing accelerators.
    pub fn base_class(&self) -> u8 {
        (self.class >> 16) as u8
    }
}

const PCI_DEVICES: &str = "/sys/bus/pci/devices";

/// Every PCI device, in address order. Empty when /sys is not mounted (a container, for example).
pub fn pci_devices() -> Vec<PciDevice> {
    let Ok(dir) = std::fs::read_dir(PCI_DEVICES) else { return Vec::new() };
    let mut out: Vec<PciDevice> = dir.flatten().filter_map(|e| pci_device(&e.path())).collect();
    out.sort_by(|a, b| a.address.cmp(&b.address));
    out
}

/// The PCI device at a sysfs device folder: /sys/bus/pci/devices/<address>, or any path that resolves
/// to one (such as /sys/class/drm/card1/device).
pub fn pci_device(path: &Path) -> Option<PciDevice> {
    let path = std::fs::canonicalize(path).ok()?;
    let address = path.file_name()?.to_string_lossy().into_owned();
    if !is_pci_address(&address) {
        return None;
    }
    Some(PciDevice {
        vendor: read_hex(path.join("vendor"))?,
        device: read_hex(path.join("device"))?,
        subsystem_vendor: read_hex(path.join("subsystem_vendor")).unwrap_or(0),
        subsystem_device: read_hex(path.join("subsystem_device")).unwrap_or(0),
        class: read_hex(path.join("class")).unwrap_or(0),
        revision: read_hex(path.join("revision")).unwrap_or(0) as u8,
        driver: link_name(path.join("driver")),
        path: PathBuf::from(PCI_DEVICES).join(&address),
        address,
    })
}

/// "0000:00:02.0": a domain of four to eight hex digits (Intel VMD uses 10000 and up), then bus,
/// device and function.
pub fn is_pci_address(s: &str) -> bool {
    let Some((domain, rest)) = s.split_once(':') else { return false };
    let b = rest.as_bytes();
    let hex = |x: &[u8]| !x.is_empty() && x.iter().all(u8::is_ascii_hexdigit);
    (4..=8).contains(&domain.len()) && hex(domain.as_bytes()) && b.len() == 7 && b[2] == b':' && b[5] == b'.' && hex(&b[0..2]) && hex(&b[3..5]) && (b'0'..=b'7').contains(&b[6])
}

/// The PCI address a device key names: "pci_0000_00_02_0" gives "0000:00:02.0" (see `hardware::pci_key`).
pub fn pci_address_of_key(key: &str) -> Option<String> {
    let rest = key.strip_prefix("pci_")?;
    let p: Vec<&str> = rest.split('_').collect();
    let addr = match p.as_slice() {
        [d, b, s, f] => format!("{d}:{b}:{s}.{f}"),
        _ => return None,
    };
    is_pci_address(&addr).then_some(addr)
}

/// Vendor and device names from the PCI ID database (pci.ids, from the hwdata or pciutils package):
/// for 8086:9b41, ("Intel Corporation", "CometLake-U GT2 [UHD Graphics]"). Either is `None` when the
/// database is missing or does not list it.
pub fn pci_names(vendor: u32, device: u32) -> (Option<String>, Option<String>) {
    const PATHS: [&str; 4] = ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids", "/usr/share/pciids/pci.ids"];
    match PATHS.iter().find_map(|p| std::fs::read_to_string(p).ok()) {
        Some(text) => pci_names_in(&text, vendor, device),
        None => (None, None),
    }
}

/// The lookup behind `pci_names`, on the database's text. Vendors start a line ("8086  Intel
/// Corporation"), their devices follow indented by one tab, subsystems by two; the device classes
/// ("C 00  Unclassified device") come after all vendors.
pub fn pci_names_in(text: &str, vendor: u32, device: u32) -> (Option<String>, Option<String>) {
    let (v, d) = (format!("{vendor:04x}"), format!("{device:04x}"));
    let mut vendor_name = None;
    for line in text.lines() {
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        if line.starts_with("C ") {
            break;
        }
        if !line.starts_with('\t') {
            if vendor_name.is_some() {
                // The next vendor: this one does not list the device.
                break;
            }
            if let Some(name) = line.strip_prefix(v.as_str()).and_then(|r| r.strip_prefix("  ")) {
                vendor_name = Some(name.trim().to_string());
            }
            continue;
        }
        if vendor_name.is_some()
            && !line.starts_with("\t\t")
            && let Some(name) = line[1..].strip_prefix(d.as_str()).and_then(|r| r.strip_prefix("  "))
        {
            return (vendor_name, Some(name.trim().to_string()));
        }
    }
    (vendor_name, None)
}

/// The marketing name in a pci.ids device name, when it gives one in brackets:
/// "CometLake-U GT2 [UHD Graphics]" gives "UHD Graphics"; "AD107M [GeForce RTX 4060 Max-Q / Mobile]"
/// gives "GeForce RTX 4060 Max-Q / Mobile". Otherwise the name as it is.
pub fn marketing_name(pci_name: &str) -> String {
    match (pci_name.rfind('['), pci_name.rfind(']')) {
        (Some(a), Some(b)) if a < b && b == pci_name.len() - 1 => pci_name[a + 1..b].trim().to_string(),
        _ => pci_name.trim().to_string(),
    }
}

/* ------------------------------------------------------------------ shared libraries */

/// A shared library opened with dlopen. It stays loaded until dropped; the app keeps vendor
/// libraries (NVML, OpenVINO, Level Zero) loaded for as long as it runs.
pub struct Library {
    handle: *mut c_void,
    name: String,
}

// SAFETY: a dlopen handle may be used from any thread; dlsym and dlclose are thread-safe.
unsafe impl Send for Library {}
unsafe impl Sync for Library {}

impl Library {
    /// Opens `name`: a bare file name ("libnvidia-ml.so.1") is searched the way the dynamic linker
    /// searches (ld.so.cache, the system library folders); a path is opened as it is.
    pub fn open(name: impl AsRef<std::ffi::OsStr>) -> Result<Library, String> {
        let name = name.as_ref();
        let shown = name.to_string_lossy().into_owned();
        let c = CString::new(name.as_encoded_bytes()).map_err(|_| format!("{shown}: the name holds a NUL byte"))?;
        // SAFETY: `c` is a valid C string. RTLD_LOCAL keeps the library's symbols to itself.
        let handle = unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if handle.is_null() {
            return Err(dl_error().unwrap_or_else(|| format!("{shown} could not be loaded")));
        }
        Ok(Library { handle, name: shown })
    }

    /// The name or path the library was opened by.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The function `symbol`, as a function pointer of type `T`.
    ///
    /// # Safety
    /// `T` must be an `unsafe extern "C" fn` pointer type matching the symbol's real signature.
    pub unsafe fn sym<T: Copy>(&self, symbol: &str) -> Result<T, String> {
        assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>(), "a symbol is read as a pointer-sized function pointer");
        let c = CString::new(symbol).map_err(|_| format!("{symbol}: the name holds a NUL byte"))?;
        // SAFETY: the handle is open; `c` is a valid C string.
        let p = unsafe { libc::dlsym(self.handle, c.as_ptr()) };
        if p.is_null() {
            return Err(format!("{} has no {symbol}", self.name));
        }
        // SAFETY: the caller promises `T` is the symbol's function pointer type, which has the size of a pointer.
        Ok(unsafe { std::mem::transmute_copy::<*mut c_void, T>(&p) })
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        // SAFETY: the handle came from dlopen and is closed once.
        unsafe {
            libc::dlclose(self.handle);
        }
    }
}

fn dl_error() -> Option<String> {
    // SAFETY: dlerror returns null or a thread-local C string valid until the next dl* call here.
    let e = unsafe { libc::dlerror() };
    // SAFETY: checked for null; copied at once.
    (!e.is_null()).then(|| unsafe { CStr::from_ptr(e) }.to_string_lossy().into_owned())
}

/* ------------------------------------------------------------------ the PCI ID database, read once */

/// The PCI ID database's text, from the first copy installed in the places `pci_names` looks (hwdata's
/// or pciutils'), for a caller that names several devices with `pci_names_in`. `None` when no copy is
/// installed. Bytes that are not UTF-8 are replaced rather than failing the whole file.
pub fn pci_ids() -> Option<String> {
    const PATHS: [&str; 4] = ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids", "/usr/share/pciids/pci.ids"];
    PATHS.iter().find_map(|p| std::fs::read(p).ok()).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/* ------------------------------------------------------------------ host programs */

/// A command that runs a program of the host system (journalctl, xdg-open) by its absolute path.
/// Started from an AppImage (APPDIR is set), the app's environment points into the image: its
/// libraries, GTK and GStreamer modules, data folders. A host program, and a browser it starts, must
/// not load those, so the child gets the environment `host_env` leaves.
pub fn host_command(program: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    if let Some(appdir) = std::env::var_os("APPDIR") {
        cmd.env_clear().envs(host_env(std::env::vars_os(), &appdir));
    }
    cmd
}

/// The environment without an AppImage's part: every colon-separated entry under `appdir` is removed
/// from each variable, a variable left empty is dropped, and so are the variables the AppImage runtime
/// sets for itself (APPDIR, APPIMAGE, ARGV0, OWD). An `appdir` that is not an absolute path below the
/// root removes no entries.
pub fn host_env(vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>, appdir: &std::ffi::OsStr) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
    use std::ffi::{OsStr, OsString};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    let appdir = Path::new(appdir);
    let image = appdir.is_absolute() && appdir.parent().is_some();
    let inside = |entry: &[u8]| image && Path::new(OsStr::from_bytes(entry)).starts_with(appdir);
    vars.into_iter()
        .filter(|(name, _)| !["APPDIR", "APPIMAGE", "ARGV0", "OWD"].iter().any(|own| name.as_os_str() == OsStr::new(own)))
        .filter_map(|(name, value)| {
            if !value.as_bytes().split(|&b| b == b':').any(inside) {
                return Some((name, value));
            }
            let kept = value.as_bytes().split(|&b| b == b':').filter(|&entry| !inside(entry)).collect::<Vec<_>>().join(&b':');
            (!kept.is_empty()).then(|| (name, OsString::from_vec(kept)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_lists() {
        assert_eq!(parse_cpu_list("0-3,8,10-11\n"), vec![0, 1, 2, 3, 8, 10, 11]);
        assert_eq!(parse_cpu_list("5"), vec![5]);
        assert_eq!(parse_cpu_list(""), Vec::<u32>::new());
        assert_eq!(parse_cpu_list("3-1,x,2"), vec![2], "a reversed range and junk are skipped");
    }

    #[test]
    fn os_release() {
        let text = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 26.10\"\nID=ubuntu\nVERSION_CODENAME='stonking'\n";
        assert_eq!(os_release_field(text, "PRETTY_NAME").as_deref(), Some("Ubuntu 26.10"));
        assert_eq!(os_release_field(text, "ID").as_deref(), Some("ubuntu"));
        assert_eq!(os_release_field(text, "VERSION_CODENAME").as_deref(), Some("stonking"));
        assert_eq!(os_release_field(text, "NAME").as_deref(), Some("Ubuntu"), "NAME is not mistaken for PRETTY_NAME");
        assert_eq!(os_release_field(text, "MISSING"), None);
        assert!(!os_name().is_empty());
    }

    #[test]
    fn pci_addresses_and_keys() {
        assert!(is_pci_address("0000:00:02.0"));
        assert!(is_pci_address("10000:e0:1d.0"), "an Intel VMD domain");
        assert!(!is_pci_address("0000:00:02"));
        assert!(!is_pci_address("0000:00:02.8"));
        assert!(!is_pci_address("card1"));
        assert_eq!(pci_address_of_key("pci_0000_00_02_0").as_deref(), Some("0000:00:02.0"));
        assert_eq!(pci_address_of_key("pci_0000_c4_00_1").as_deref(), Some("0000:c4:00.1"));
        assert_eq!(pci_address_of_key("luid_0x00000000_0x0000f8ad"), None);
        assert_eq!(pci_address_of_key("pci_0000_00_02"), None);
    }

    const IDS: &str = "# pci.ids\n#\n10de  NVIDIA Corporation\n\t2860  AD106M [GeForce RTX 4070 Max-Q / Mobile]\n8086  Intel Corporation\n\t02f9  Comet Lake Thermal Subsytem\n\t\t1d72 1901  Something\n\t9b41  CometLake-U GT2 [UHD Graphics]\n\t\t1d72 1901  CometLake-U GT2 [UHD Graphics]\n\t7d1d  Meteor Lake NPU\n8087  Intel Corporation\n\t0aaa  Bluetooth 9460/9560 Jefferson Peak (JfP)\nC 00  Unclassified device\n\t00  Non-VGA unclassified device\n";

    #[test]
    fn pci_names_from_the_database() {
        assert_eq!(pci_names_in(IDS, 0x8086, 0x9b41), (Some("Intel Corporation".into()), Some("CometLake-U GT2 [UHD Graphics]".into())));
        assert_eq!(pci_names_in(IDS, 0x8086, 0x7d1d).1.as_deref(), Some("Meteor Lake NPU"));
        assert_eq!(pci_names_in(IDS, 0x10de, 0x2860).1.as_deref(), Some("AD106M [GeForce RTX 4070 Max-Q / Mobile]"));
        // A subsystem line with the same digits is not a device; a device of the next vendor is not this vendor's.
        assert_eq!(pci_names_in(IDS, 0x8086, 0x1d72), (Some("Intel Corporation".into()), None));
        assert_eq!(pci_names_in(IDS, 0x8086, 0x0aaa), (Some("Intel Corporation".into()), None));
        assert_eq!(pci_names_in(IDS, 0x1234, 0x0001), (None, None));
        assert_eq!(marketing_name("CometLake-U GT2 [UHD Graphics]"), "UHD Graphics");
        assert_eq!(marketing_name("AD106M [GeForce RTX 4070 Max-Q / Mobile]"), "GeForce RTX 4070 Max-Q / Mobile");
        assert_eq!(marketing_name("Meteor Lake NPU"), "Meteor Lake NPU");
    }

    #[test]
    fn reads_this_machine() {
        let cpus = online_cpus();
        assert!(!cpus.is_empty(), "/sys/devices/system/cpu/online lists the CPUs");
        // Every machine with a PCI bus lists devices with a vendor; a container may have none.
        for d in pci_devices() {
            assert!(is_pci_address(&d.address), "{d:?}");
            assert_ne!(d.vendor, 0, "{d:?}");
        }
        assert!(readable("/proc/self/stat"));
        assert!(!readable("/proc/self/definitely-not-here"));
    }

    #[test]
    fn opens_the_c_library() {
        let lib = Library::open("libc.so.6").expect("glibc");
        // SAFETY: getpid's real type.
        let getpid: unsafe extern "C" fn() -> libc::pid_t = unsafe { lib.sym("getpid") }.unwrap();
        assert_eq!(unsafe { getpid() } as u32, std::process::id());
        assert!(unsafe { lib.sym::<unsafe extern "C" fn()>("no_such_symbol_here") }.is_err());
        assert!(Library::open("libdefinitely-not-installed.so.9").is_err());
    }

    #[test]
    fn host_programs_get_no_appimage_paths() {
        let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(n, v)| (n.into(), v.into())).collect::<Vec<(std::ffi::OsString, std::ffi::OsString)>>();
        let image = "/tmp/.mount_MachLuX1";
        let started = env(&[
            ("PATH", "/tmp/.mount_MachLuX1/usr/bin:/usr/local/bin:/usr/bin"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_MachLuX1/usr/lib:/tmp/.mount_MachLuX1/usr/lib/x86_64-linux-gnu:"),
            ("XDG_DATA_DIRS", "/tmp/.mount_MachLuX1/usr/share/:/usr/local/share:/usr/share"),
            ("GIO_MODULE_DIR", "/tmp/.mount_MachLuX1/usr/lib/gio/modules"),
            ("PYTHONPATH", "/tmp/.mount_MachLuX1x/lib::/opt/lib"),
            ("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"),
            ("HOME", "/home/u"),
            ("APPDIR", image),
            ("APPIMAGE", "/home/u/MachLume_Studio.AppImage"),
            ("ARGV0", "./MachLume_Studio.AppImage"),
            ("OWD", "/home/u"),
        ]);
        // A folder whose name only begins like the image's is not inside it; other values stay as they were.
        let host = env(&[
            ("PATH", "/usr/local/bin:/usr/bin"),
            ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
            ("PYTHONPATH", "/tmp/.mount_MachLuX1x/lib::/opt/lib"),
            ("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"),
            ("HOME", "/home/u"),
        ]);
        assert_eq!(host_env(started, std::ffi::OsStr::new(image)), host);
        // An APPDIR that names no image folder removes only the runtime's own variables.
        for appdir in ["/", "relative/dir", ""] {
            assert_eq!(host_env(env(&[("PATH", "/usr/bin"), ("APPDIR", appdir)]), std::ffi::OsStr::new(appdir)), env(&[("PATH", "/usr/bin")]), "{appdir}");
        }
    }
}

/* ------------------------------------------------------------------ accounts and groups */

/// A user account from the user database.
#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub name: String,
    /// The account's primary group.
    pub gid: u32,
}

/// A group from the group database.
#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub name: String,
    /// The accounts the group lists as members. Accounts whose primary group it is are not listed.
    pub members: Vec<String>,
}

/// Runs a reentrant getpw*_r or getgr*_r lookup with a buffer that grows until the entry fits.
/// `call` returns the lookup's error number, or the entry (`None` when there is none).
fn lookup<T>(mut call: impl FnMut(&mut [libc::c_char]) -> Result<Option<T>, libc::c_int>) -> Option<T> {
    let mut buf = vec![0 as libc::c_char; 4096];
    loop {
        match call(&mut buf) {
            Ok(v) => return v,
            Err(libc::ERANGE) if buf.len() < 1 << 22 => buf.resize(buf.len() * 4, 0),
            Err(_) => return None,
        }
    }
}

/// The account with user id `uid`, from the user database (getpwuid_r, so accounts from LDAP or
/// systemd-userdb count as well as those in /etc/passwd). `None` when no account has that id.
pub fn account(uid: u32) -> Option<Account> {
    lookup(|buf| {
        // SAFETY: an all-zero passwd is valid; every pointer is valid for the call and `buf` holds buf.len() bytes.
        let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
        let mut out: *mut libc::passwd = std::ptr::null_mut();
        let r = unsafe { libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut out) };
        if r != 0 {
            return Err(r);
        }
        if out.is_null() || pwd.pw_name.is_null() {
            return Ok(None);
        }
        // SAFETY: on success pw_name points to a NUL-terminated string inside `buf`.
        let name = unsafe { CStr::from_ptr(pwd.pw_name) }.to_string_lossy().into_owned();
        Ok(Some(Account { name, gid: pwd.pw_gid }))
    })
}

/// The group with group id `gid`, from the group database (getgrgid_r). `None` when no group has that id.
pub fn group(gid: u32) -> Option<Group> {
    lookup(|buf| {
        // SAFETY: an all-zero group is valid; every pointer is valid for the call and `buf` holds buf.len() bytes.
        let mut grp: libc::group = unsafe { std::mem::zeroed() };
        let mut out: *mut libc::group = std::ptr::null_mut();
        let r = unsafe { libc::getgrgid_r(gid, &mut grp, buf.as_mut_ptr(), buf.len(), &mut out) };
        if r != 0 {
            return Err(r);
        }
        if out.is_null() || grp.gr_name.is_null() {
            return Ok(None);
        }
        // SAFETY: on success gr_name and the NULL-terminated gr_mem list point into `buf`.
        let name = unsafe { CStr::from_ptr(grp.gr_name) }.to_string_lossy().into_owned();
        let mut members = Vec::new();
        let mut p = grp.gr_mem;
        while !p.is_null() && !unsafe { *p }.is_null() {
            members.push(unsafe { CStr::from_ptr(*p) }.to_string_lossy().into_owned());
            p = unsafe { p.add(1) };
        }
        Ok(Some(Group { name, members }))
    })
}

/// The id of the group named `name` (getgrnam_r). `None` when there is no such group.
pub fn group_id(name: &str) -> Option<u32> {
    let c = CString::new(name).ok()?;
    lookup(|buf| {
        // SAFETY: an all-zero group is valid; every pointer is valid for the call and `buf` holds buf.len() bytes.
        let mut grp: libc::group = unsafe { std::mem::zeroed() };
        let mut out: *mut libc::group = std::ptr::null_mut();
        let r = unsafe { libc::getgrnam_r(c.as_ptr(), &mut grp, buf.as_mut_ptr(), buf.len(), &mut out) };
        if r != 0 {
            return Err(r);
        }
        Ok((!out.is_null()).then_some(grp.gr_gid))
    })
}

/// Whether the account running the app belongs to `group` in the group database (getgrouplist).
/// Unlike `in_group`, which counts the groups this process has, this also counts a membership added
/// after the session started, which takes effect only when the user signs in again. `None` when the
/// group or the account is unknown.
pub fn account_in_group(group: &str) -> Option<bool> {
    let gid = group_id(group)?;
    // SAFETY: geteuid has no preconditions.
    let me = account(unsafe { libc::geteuid() })?;
    let user = CString::new(me.name).ok()?;
    let mut size: libc::c_int = 64;
    loop {
        let mut groups = vec![0 as libc::gid_t; size as usize];
        let mut count = size;
        // SAFETY: `groups` holds `count` entries; on overflow getgrouplist returns -1 and sets `count` to the number needed.
        let r = unsafe { libc::getgrouplist(user.as_ptr(), me.gid, groups.as_mut_ptr(), &mut count) };
        if r >= 0 {
            let n = (count.max(0) as usize).min(groups.len());
            return Some(groups[..n].contains(&gid));
        }
        if count <= size || count > 1 << 16 {
            return None;
        }
        size = count;
    }
}

#[cfg(test)]
mod account_tests {
    use super::*;

    #[test]
    fn this_account_and_its_groups() {
        // SAFETY: getuid and getgid have no preconditions.
        let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        let me = account(uid).expect("the account running the tests is in the user database");
        assert!(!me.name.is_empty());
        let g = group(me.gid).expect("its primary group exists");
        assert!(!g.name.is_empty());
        assert_eq!(group_id(&g.name), Some(me.gid));
        assert_eq!(account_in_group(&g.name), Some(true), "an account belongs to its primary group");
        assert!(group(gid).is_some());
        assert_eq!(group_id("machlume-no-such-group"), None);
        assert_eq!(account_in_group("machlume-no-such-group"), None);
        assert_eq!(account(u32::MAX - 7), None);
    }
}
