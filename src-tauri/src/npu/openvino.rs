//! OpenVINO's C API (openvino/c/openvino.h), loaded at run time from an OpenVINO the user installed,
//! for example with `pip install openvino`. Nothing of OpenVINO ships with MachLume Studio. Only the
//! functions below are used; their signatures follow the 2026.4 headers, and the element-type
//! numbers used (F16 = 3, U8 = 16) are the same from 2025.3 on. A tensor's byte size is checked
//! after creation, so an OpenVINO that numbers them differently fails cleanly instead of misreading.
//!
//! On Linux the library is libopenvino_c.so, opened with dlopen by its full path. The search, the
//! choice of library file and the folder check are verified on fake folder trees in the tests below;
//! loading OpenVINO and running work through it on Linux is not yet verified on a PC with an NPU.

use std::ffi::{CStr, CString, c_char, c_void};
use std::path::{Path, PathBuf};
#[cfg(windows)]
use windows::Win32::Foundation::HMODULE;
#[cfg(windows)]
use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LoadLibraryExW};
#[cfg(windows)]
use windows::core::{HSTRING, PCSTR, PCWSTR};

#[cfg(windows)]
type Lib = HMODULE;
#[cfg(target_os = "linux")]
type Lib = crate::linux::Library;

pub const ELEMENT_U8: u32 = 16;

#[repr(C)]
struct Version {
    build_number: *const c_char,
    description: *const c_char,
}

#[repr(C)]
struct Devices {
    devices: *mut *mut c_char,
    size: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Shape {
    rank: i64,
    dims: *mut i64,
}

type H = *mut c_void;

struct Api {
    get_version: unsafe extern "C" fn(*mut Version) -> i32,
    version_free: unsafe extern "C" fn(*mut Version),
    last_err: Option<unsafe extern "C" fn() -> *const c_char>,
    free: unsafe extern "C" fn(*const c_char),
    core_create: unsafe extern "C" fn(*mut H) -> i32,
    core_free: unsafe extern "C" fn(H),
    core_devices: unsafe extern "C" fn(H, *mut Devices) -> i32,
    devices_free: unsafe extern "C" fn(*mut Devices),
    core_get_property: unsafe extern "C" fn(H, *const c_char, *const c_char, *mut *mut c_char) -> i32,
    read_model: unsafe extern "C" fn(H, *const c_char, usize, H, *mut H) -> i32,
    compile_model: unsafe extern "C" fn(H, H, *const c_char, usize, *mut H, ...) -> i32,
    model_free: unsafe extern "C" fn(H),
    compiled_get_property: unsafe extern "C" fn(H, *const c_char, *mut *mut c_char) -> i32,
    create_request: unsafe extern "C" fn(H, *mut H) -> i32,
    compiled_free: unsafe extern "C" fn(H),
    input_tensor: unsafe extern "C" fn(H, usize, *mut H) -> i32,
    output_tensor: unsafe extern "C" fn(H, usize, *mut H) -> i32,
    infer: unsafe extern "C" fn(H) -> i32,
    request_free: unsafe extern "C" fn(H),
    tensor_from_host: unsafe extern "C" fn(u32, Shape, *mut c_void, *mut H) -> i32,
    tensor_data: unsafe extern "C" fn(H, *mut *mut c_void) -> i32,
    tensor_bytes: unsafe extern "C" fn(H, *mut usize) -> i32,
    tensor_free: unsafe extern "C" fn(H),
    shape_create: unsafe extern "C" fn(i64, *const i64, *mut Shape) -> i32,
    shape_free: unsafe extern "C" fn(*mut Shape) -> i32,
}

/// A loaded OpenVINO runtime.
pub struct OpenVino {
    api: Api,
    pub dir: PathBuf,
    pub version: String,
    _lib: Lib,
}

// The handles are only used from one thread at a time; OpenVINO's C API is thread-safe for that.
unsafe impl Send for OpenVino {}
unsafe impl Sync for OpenVino {}

/// Folders that may hold openvino_c.dll, most specific first:
/// - MACHLUME_OPENVINO, a folder (ROOFLINE_OPENVINO, the app's name before 0.3.0, still works);
/// - an OpenVINO archive install (INTEL_OPENVINO_DIR or Program Files);
/// - pip installs in the usual Python layouts (python.org per user and system wide, the Python install
///   manager, the Microsoft Store build, and `pip install --user`);
/// - then Pythons elsewhere: registered with Windows (PEP 514, which covers custom install folders),
///   on PATH, conda's environments (pip's or conda-forge's OpenVINO), pyenv-win's versions and
///   Poetry's environments.
///
/// The later places come last so that a PC where an earlier one works keeps its OpenVINO. A virtual
/// environment inside a project folder cannot be found this way; MACHLUME_OPENVINO can name it.
///
/// Only folders that this user or an administrator alone can change are loaded from (see
/// `trusted`); the others are returned as `skipped`, so the app can say where OpenVINO was found
/// and why it was left alone. The folders named by MACHLUME_OPENVINO or INTEL_OPENVINO_DIR are the
/// user's own choice and always loaded from.
#[cfg(windows)]
pub fn candidates() -> Found {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let mut out = Vec::new();
    if let Some(p) = env("MACHLUME_OPENVINO").or_else(|| env("ROOFLINE_OPENVINO")) {
        out.push(p);
    }
    if let Some(p) = env("INTEL_OPENVINO_DIR") {
        out.push(p.join(r"runtime\bin\intel64\Release"));
    }
    let named = out.len();
    let glob = |base: Option<PathBuf>, pattern: &str, tail: &str, out: &mut Vec<PathBuf>| {
        let Some(base) = base else { return };
        let Ok(rd) = std::fs::read_dir(&base) else { return };
        let mut dirs: Vec<PathBuf> = rd.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.to_lowercase().starts_with(pattern))).collect();
        // Newest Python first.
        dirs.sort();
        dirs.reverse();
        for d in dirs {
            out.push(d.join(tail));
        }
    };
    glob(Some(PathBuf::from(r"C:\Program Files (x86)\Intel")), "openvino", r"runtime\bin\intel64\Release", &mut out);
    let site = r"Lib\site-packages\openvino\libs";
    glob(env("LOCALAPPDATA").map(|p| p.join(r"Programs\Python")), "python3", site, &mut out);
    glob(env("LOCALAPPDATA").map(|p| p.join("Python")), "pythoncore-3", site, &mut out);
    glob(Some(PathBuf::from(r"C:\Program Files")), "python3", site, &mut out);
    glob(env("APPDATA").map(|p| p.join("Python")), "python3", r"site-packages\openvino\libs", &mut out);
    if let Some(pk) = env("LOCALAPPDATA").map(|p| p.join("Packages"))
        && let Ok(rd) = std::fs::read_dir(&pk)
    {
        for e in rd.filter_map(Result::ok) {
            if e.file_name().to_string_lossy().starts_with("PythonSoftwareFoundation.Python.3") {
                glob(Some(e.path().join(r"LocalCache\local-packages")), "python3", r"site-packages\openvino\libs", &mut out);
            }
        }
    }
    // Pythons in other places: each root is a Python (or environment) folder.
    let mut roots = registered_pythons();
    if let Some(path) = std::env::var_os("PATH") {
        // Relative entries would resolve against the working folder, so only absolute ones count.
        for d in std::env::split_paths(&path).filter(|d| d.is_absolute()) {
            if d.join("python.exe").is_file() {
                roots.push(d);
            } else if d.file_name().is_some_and(|n| n.eq_ignore_ascii_case("Scripts")) && d.parent().is_some_and(|p| p.join("python.exe").is_file()) {
                // An activated virtual environment or conda environment.
                roots.extend(d.parent().map(Path::to_path_buf));
            }
        }
    }
    let home = env("USERPROFILE");
    // conda records every environment it creates in ~\.conda\environments.txt.
    let mut conda: Vec<PathBuf> = home.as_ref().and_then(|h| std::fs::read_to_string(h.join(r".conda\environments.txt")).ok()).map(|t| t.lines().map(str::trim).filter(|l| !l.is_empty()).map(PathBuf::from).collect()).unwrap_or_default();
    for base in [home.clone(), env("LOCALAPPDATA"), env("ProgramData")].into_iter().flatten() {
        for name in ["anaconda3", "miniconda3", "miniforge3", "mambaforge"] {
            let b = base.join(name);
            if b.is_dir() {
                glob(Some(b.join("envs")), "", "", &mut conda);
                conda.push(b);
            }
        }
    }
    roots.extend(conda.iter().cloned());
    glob(home.map(|h| h.join(r".pyenv\pyenv-win\versions")), "", "", &mut roots);
    glob(env("LOCALAPPDATA").map(|p| p.join(r"pypoetry\Cache\virtualenvs")), "", "", &mut roots);
    out.extend(roots.iter().map(|r| r.join(site)));
    // conda-forge's OpenVINO puts its libraries in the environment's Library\bin.
    out.extend(conda.iter().map(|r| r.join(r"Library\bin")));
    let mut seen = std::collections::HashSet::new();
    let mut found = Found::default();
    for (i, d) in out.into_iter().enumerate() {
        if !seen.insert(d.to_string_lossy().trim_end_matches('\\').to_lowercase()) || !d.join("openvino_c.dll").is_file() {
            continue;
        }
        if i < named || trusted(&d) {
            found.dirs.push(d);
        } else {
            found.skipped.push(d);
        }
    }
    found
}

/// Folders holding openvino_c.dll: those the app loads from, most specific first, and those it
/// found but leaves alone.
#[derive(Default, Debug)]
pub struct Found {
    pub dirs: Vec<PathBuf>,
    pub skipped: Vec<PathBuf>,
}

/// Whether only this user or an administrator can change `dir`: it is inside the user's profile, or
/// inside a system folder that only administrators can write to. Other places (C:\ProgramData, a
/// folder at the root of a drive such as C:\Python312) can usually be written by every account on
/// the PC, so a library there could have been put there to run in this user's account. Links and
/// `..` are resolved first, so a path cannot appear to be inside a trusted folder.
#[cfg(windows)]
fn trusted(dir: &Path) -> bool {
    let canon = |p: &Path| {
        std::fs::canonicalize(p).ok().map(|c| {
            let s = c.to_string_lossy().to_lowercase();
            let s = s.strip_prefix(r"\\?\").unwrap_or(&s);
            format!("{}\\", s.trim_end_matches('\\'))
        })
    };
    let Some(d) = canon(dir) else { return false };
    ["USERPROFILE", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "SystemRoot"]
        .iter()
        .filter_map(|k| std::env::var_os(k).filter(|v| !v.is_empty()))
        .filter_map(|root| canon(Path::new(&root)))
        .any(|root| d.starts_with(&root))
}

/// Python installs registered with Windows under PEP 514: the InstallPath of every
/// Software\Python\<company>\<tag> key, for this user and for all users. python.org's installer,
/// the Python install manager and Anaconda register there, wherever they were installed.
#[cfg(windows)]
fn registered_pythons() -> Vec<PathBuf> {
    use windows::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ, RegCloseKey, RegEnumKeyW, RegGetValueW, RegOpenKeyExW};
    let subkeys = |root: HKEY, path: &str| -> Vec<String> {
        let mut key = HKEY::default();
        if unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) }.is_err() {
            return Vec::new();
        }
        let mut names = Vec::new();
        let mut buf = [0u16; 256];
        while unsafe { RegEnumKeyW(key, names.len() as u32, Some(&mut buf)) }.is_ok() {
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            names.push(String::from_utf16_lossy(&buf[..end]));
        }
        unsafe {
            let _ = RegCloseKey(key);
        }
        names
    };
    let default_value = |root: HKEY, path: &str| -> Option<String> {
        let sub = HSTRING::from(path);
        let mut size = 0u32;
        unsafe { RegGetValueW(root, &sub, PCWSTR::null(), RRF_RT_REG_SZ, None, None, Some(&mut size)) }.ok().ok()?;
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        unsafe { RegGetValueW(root, &sub, PCWSTR::null(), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut c_void), Some(&mut size)) }.ok().ok()?;
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]))
    };
    let mut out = Vec::new();
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for company in subkeys(root, r"Software\Python") {
            for tag in subkeys(root, &format!(r"Software\Python\{company}")) {
                if let Some(dir) = default_value(root, &format!(r"Software\Python\{company}\{tag}\InstallPath")).map(|d| PathBuf::from(d.trim())).filter(|d| d.is_absolute()) {
                    out.push(dir);
                }
            }
        }
    }
    out
}

/* ------------------------------------------------------------------ Linux: where OpenVINO is */

/// Folders that may hold libopenvino_c.so, most specific first:
/// - MACHLUME_OPENVINO, a folder (ROOFLINE_OPENVINO, the app's name before 0.3.0, still works);
/// - an OpenVINO archive install (INTEL_OPENVINO_DIR, or /opt/intel/openvino*);
/// - pip installs in the Python environments that can be found: `pip install --user`, the active
///   virtual environment (VIRTUAL_ENV), ~/.venv, conda's environments, pyenv's versions, Poetry's
///   and pipx's environments, the system's Pythons, and the Pythons on PATH;
/// - conda-forge's OpenVINO in a conda environment's lib folder, and distribution packages in the
///   system library folders.
///
/// Only folders that no account but this user's and root's can change are loaded from (see
/// `untrusted_reason`); the others are returned as `skipped`. The folder MACHLUME_OPENVINO names is
/// the user's own choice and always loaded from.
#[cfg(target_os = "linux")]
pub fn candidates() -> Found {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let search = Search {
        named: env("MACHLUME_OPENVINO").or_else(|| env("ROOFLINE_OPENVINO")),
        intel_dir: env("INTEL_OPENVINO_DIR"),
        home: env("HOME"),
        virtual_env: env("VIRTUAL_ENV"),
        path: std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default(),
        root: PathBuf::from("/"),
    };
    let (dirs, named) = search.folders();
    sort_found(dirs, named, trusted)
}

/// What the search depends on: environment variables, and the root of the file system (a fake tree
/// in the tests).
#[cfg(target_os = "linux")]
struct Search {
    named: Option<PathBuf>,
    intel_dir: Option<PathBuf>,
    home: Option<PathBuf>,
    virtual_env: Option<PathBuf>,
    path: Vec<PathBuf>,
    root: PathBuf,
}

/// Debian's and Ubuntu's folder for this architecture's libraries.
#[cfg(target_os = "linux")]
const MULTIARCH_LIB: &str = if cfg!(target_arch = "aarch64") { "usr/lib/aarch64-linux-gnu" } else { "usr/lib/x86_64-linux-gnu" };

#[cfg(target_os = "linux")]
impl Search {
    /// The candidate folders in order (some may not exist), and how many at the start the user named.
    fn folders(&self) -> (Vec<PathBuf>, usize) {
        let mut out: Vec<PathBuf> = self.named.iter().cloned().collect();
        let named = out.len();
        let root = &self.root;
        let home = |p: &str| self.home.as_ref().map(|h| h.join(p));
        out.extend(self.intel_dir.as_ref().map(|d| d.join("runtime/lib/intel64")));
        out.extend(newest_first(&root.join("opt/intel"), "openvino").into_iter().map(|d| d.join("runtime/lib/intel64")));
        // Python environments, each with its packages in lib/python3.X/site-packages.
        let mut envs: Vec<PathBuf> = Vec::new();
        envs.extend(home(".local"));
        envs.extend(self.virtual_env.clone());
        envs.extend(home(".venv"));
        // conda records every environment it creates in ~/.conda/environments.txt.
        let mut conda: Vec<PathBuf> = home(".conda/environments.txt").and_then(|f| std::fs::read_to_string(f).ok()).map(|t| t.lines().map(str::trim).filter(|l| l.starts_with('/')).map(PathBuf::from).collect()).unwrap_or_default();
        for name in ["anaconda3", "miniconda3", "miniforge3", "mambaforge"] {
            if let Some(base) = home(name).filter(|b| b.is_dir()) {
                conda.push(base.clone());
                conda.extend(subfolders(&base.join("envs")));
            }
        }
        envs.extend(conda.iter().cloned());
        for d in [".pyenv/versions", ".cache/pypoetry/virtualenvs", ".local/share/pipx/venvs"] {
            envs.extend(home(d).map(|h| subfolders(&h)).unwrap_or_default());
        }
        for e in &envs {
            out.extend(site_packages(&e.join("lib"), &["site-packages"]));
        }
        // The system's Pythons: Debian's packages, then each Python version's own folders.
        out.push(root.join("usr/lib/python3/dist-packages/openvino/libs"));
        out.extend(site_packages(&root.join("usr/lib"), &["site-packages"]));
        out.extend(site_packages(&root.join("usr/lib64"), &["site-packages"]));
        out.extend(site_packages(&root.join("usr/local/lib"), &["site-packages", "dist-packages"]));
        // Pythons on PATH: an activated virtual environment, or a Python installed elsewhere. Relative
        // entries would resolve against the working folder, so only absolute ones count.
        for d in self.path.iter().filter(|d| d.is_absolute() && d.join("python3").is_file()) {
            if let Some(env) = d.parent() {
                out.extend(site_packages(&env.join("lib"), &["site-packages"]));
            }
        }
        // conda-forge's OpenVINO puts its libraries in the environment's lib folder.
        out.extend(conda.iter().map(|c| c.join("lib")));
        // Distribution packages.
        for lib in [MULTIARCH_LIB, "usr/lib64", "usr/lib"] {
            out.push(root.join(lib));
        }
        (out, named)
    }
}

/// The openvino/libs folders in the package folders (`kinds`: site-packages, dist-packages) of
/// every lib/python3.X in `lib`, newest Python first.
#[cfg(target_os = "linux")]
fn site_packages(lib: &Path, kinds: &[&str]) -> Vec<PathBuf> {
    newest_first(lib, "python3.").into_iter().flat_map(|py| kinds.iter().map(move |k| py.join(k).join("openvino/libs"))).collect()
}

/// The entries of `dir` whose names start with `prefix`, highest version first ("python3.13" before
/// "python3.9", "openvino_2025.4.0" before "openvino_2025").
#[cfg(target_os = "linux")]
fn newest_first(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut v: Vec<(Vec<u64>, PathBuf)> = rd.flatten().filter_map(|e| Some((numbers(e.file_name().to_str()?.strip_prefix(prefix)?), e.path()))).collect();
    v.sort();
    v.into_iter().rev().map(|(_, p)| p).collect()
}

/// The runs of digits in `s`, as numbers: "_2025.4.0" gives [2025, 4, 0], "13t" gives [13].
#[cfg(target_os = "linux")]
fn numbers(s: &str) -> Vec<u64> {
    s.split(|c: char| !c.is_ascii_digit()).filter_map(|p| p.parse().ok()).collect()
}

/// The folders in `dir`, by name.
#[cfg(target_os = "linux")]
fn subfolders(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    v.sort();
    v
}

/// The OpenVINO C library in `dir`: libopenvino_c.so, or else the libopenvino_c.so.<version> with the
/// highest version (pip's wheels ship only versioned names, such as libopenvino_c.so.2540).
#[cfg(target_os = "linux")]
pub fn library_in(dir: &Path) -> Option<PathBuf> {
    let plain = dir.join("libopenvino_c.so");
    if plain.is_file() {
        return Some(plain);
    }
    let versioned = std::fs::read_dir(dir).ok()?.flatten().filter_map(|e| {
        let version: Vec<u64> = e.file_name().to_str()?.strip_prefix("libopenvino_c.so.")?.split('.').map(|p| p.parse().ok()).collect::<Option<_>>()?;
        Some((version, e.path()))
    });
    versioned.filter(|(_, p)| p.is_file()).max_by(|a, b| a.0.cmp(&b.0)).map(|(_, p)| p)
}

/// The folders that hold the library, links resolved and each once (names compared as they are, as
/// Linux does), split into those to load from and those left alone.
#[cfg(target_os = "linux")]
fn sort_found(dirs: Vec<PathBuf>, named: usize, trusted: impl Fn(&Path) -> bool) -> Found {
    let mut seen = std::collections::HashSet::new();
    let mut found = Found::default();
    for (i, d) in dirs.into_iter().enumerate() {
        let Ok(c) = std::fs::canonicalize(&d) else { continue };
        if !seen.insert(c.clone()) || library_in(&c).is_none() {
            continue;
        }
        if i < named || trusted(&c) {
            found.dirs.push(c);
        } else {
            found.skipped.push(c);
        }
    }
    found
}

#[cfg(target_os = "linux")]
fn trusted(dir: &Path) -> bool {
    untrusted_reason(dir).is_none()
}

/// Why a library in `dir` could have been put there by another account, or `None` when it could not.
/// The folder, every folder above it up to /, and the OpenVINO library in it must belong to root or to
/// this user, and no other account may write to them. Write access for the group counts, except for
/// the user's own private group (named after the user, with no one else listed in it: Ubuntu, Debian
/// and Fedora set up accounts that way, with an umask of 002, so pip's folders are group-writable). A
/// world-writable folder such as /tmp is not safe even with its sticky bit. Links are resolved first.
#[cfg(target_os = "linux")]
pub fn untrusted_reason(dir: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let canon = match std::fs::canonicalize(dir) {
        Ok(c) => c,
        Err(e) => return Some(format!("{} cannot be resolved ({e})", dir.display())),
    };
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    let account = crate::linux::account(me);
    let own_group = |path: &Path, gid: u32| account.as_ref().is_some_and(|a| a.gid == gid && crate::linux::group(gid).is_some_and(|g| g.name == a.name && g.members.iter().all(|m| *m == a.name)) && !has_acl(path));
    let library = library_in(&canon);
    for p in library.iter().map(PathBuf::as_path).chain(canon.ancestors()) {
        let m = match std::fs::metadata(p) {
            Ok(m) => m,
            Err(e) => return Some(format!("{} cannot be checked ({e})", p.display())),
        };
        if m.uid() != 0 && m.uid() != me {
            let owner = crate::linux::account(m.uid()).map(|a| a.name).unwrap_or_else(|| format!("user {}", m.uid()));
            return Some(format!("{} belongs to another account ({owner})", p.display()));
        }
        if m.mode() & 0o002 != 0 {
            return Some(format!("every account on this PC can change {}", p.display()));
        }
        if m.mode() & 0o020 != 0 && !own_group(p, m.gid()) {
            let group = crate::linux::group(m.gid()).map(|g| g.name).unwrap_or_else(|| m.gid().to_string());
            return Some(format!("the members of the {group} group can change {}", p.display()));
        }
    }
    None
}

/// Whether `path` has a POSIX access control list, which can give other accounts access that its
/// mode bits do not show.
#[cfg(target_os = "linux")]
fn has_acl(path: &Path) -> bool {
    let Ok(c) = CString::new(path.as_os_str().as_encoded_bytes()) else { return true };
    // SAFETY: both strings are NUL-terminated; a null buffer of size 0 only asks for the value's size.
    unsafe { libc::getxattr(c.as_ptr(), c"system.posix_acl_access".as_ptr(), std::ptr::null_mut(), 0) >= 0 }
}

/* ------------------------------------------------------------------ loading */

#[cfg(windows)]
fn open(dir: &Path) -> Result<Lib, String> {
    let dll = dir.join("openvino_c.dll");
    unsafe { LoadLibraryExW(&HSTRING::from(dll.as_os_str()), None, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) }.map_err(|e| format!("could not load {}: {e}", dll.display()))
}

/// Opens the library by its full path. Its own dependencies (libopenvino.so, TBB) are found beside
/// it through their RUNPATH, and OpenVINO loads its plugins from its own folder.
#[cfg(target_os = "linux")]
fn open(dir: &Path) -> Result<Lib, String> {
    let so = library_in(dir).ok_or_else(|| format!("{} holds no libopenvino_c.so", dir.display()))?;
    crate::linux::Library::open(&so).map_err(|e| format!("could not load {}: {e}", so.display()))
}

#[cfg(windows)]
fn sym<T>(lib: &Lib, name: &str) -> Result<T, String> {
    let c = CString::new(name).unwrap();
    let p = unsafe { GetProcAddress(*lib, PCSTR(c.as_ptr() as *const u8)) }.ok_or_else(|| format!("openvino_c.dll has no {name}"))?;
    Ok(unsafe { std::mem::transmute_copy::<unsafe extern "system" fn() -> isize, T>(&p) })
}

#[cfg(target_os = "linux")]
fn sym<T: Copy>(lib: &Lib, name: &str) -> Result<T, String> {
    // SAFETY: each field of `Api` has the signature of the C function it is read for.
    unsafe { lib.sym(name) }
}

impl OpenVino {
    /// Loads openvino_c.dll (libopenvino_c.so on Linux) from `dir`; its own dependencies
    /// (openvino.dll, TBB, the plugins) load from the same folder.
    pub fn load(dir: &Path) -> Result<OpenVino, String> {
        let lib = open(dir)?;
        let api = Api {
            get_version: sym(&lib, "ov_get_openvino_version")?,
            version_free: sym(&lib, "ov_version_free")?,
            last_err: sym(&lib, "ov_get_last_err_msg").ok(),
            free: sym(&lib, "ov_free")?,
            core_create: sym(&lib, "ov_core_create")?,
            core_free: sym(&lib, "ov_core_free")?,
            core_devices: sym(&lib, "ov_core_get_available_devices")?,
            devices_free: sym(&lib, "ov_available_devices_free")?,
            core_get_property: sym(&lib, "ov_core_get_property")?,
            read_model: sym(&lib, "ov_core_read_model_from_memory_buffer")?,
            compile_model: sym(&lib, "ov_core_compile_model")?,
            model_free: sym(&lib, "ov_model_free")?,
            compiled_get_property: sym(&lib, "ov_compiled_model_get_property")?,
            create_request: sym(&lib, "ov_compiled_model_create_infer_request")?,
            compiled_free: sym(&lib, "ov_compiled_model_free")?,
            input_tensor: sym(&lib, "ov_infer_request_get_input_tensor_by_index")?,
            output_tensor: sym(&lib, "ov_infer_request_get_output_tensor_by_index")?,
            infer: sym(&lib, "ov_infer_request_infer")?,
            request_free: sym(&lib, "ov_infer_request_free")?,
            tensor_from_host: sym(&lib, "ov_tensor_create_from_host_ptr")?,
            tensor_data: sym(&lib, "ov_tensor_data")?,
            tensor_bytes: sym(&lib, "ov_tensor_get_byte_size")?,
            tensor_free: sym(&lib, "ov_tensor_free")?,
            shape_create: sym(&lib, "ov_shape_create")?,
            shape_free: sym(&lib, "ov_shape_free")?,
        };
        let mut v = Version { build_number: std::ptr::null(), description: std::ptr::null() };
        let version = if unsafe { (api.get_version)(&mut v) } == 0 && !v.build_number.is_null() {
            let s = unsafe { CStr::from_ptr(v.build_number) }.to_string_lossy().into_owned();
            unsafe { (api.version_free)(&mut v) };
            s
        } else {
            String::new()
        };
        Ok(OpenVino { api, dir: dir.to_path_buf(), version, _lib: lib })
    }

    fn check(&self, status: i32, what: &str) -> Result<(), String> {
        if status == 0 {
            return Ok(());
        }
        let msg = self.api.last_err.map(|f| unsafe { f() }).filter(|p| !p.is_null()).map(|p| unsafe { CStr::from_ptr(p) }.to_string_lossy().trim().to_string()).unwrap_or_default();
        Err(if msg.is_empty() { format!("{what} failed (OpenVINO status {status})") } else { format!("{what} failed: {msg}") })
    }

    fn take_string(&self, p: *mut c_char) -> String {
        if p.is_null() {
            return String::new();
        }
        let s = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
        unsafe { (self.api.free)(p) };
        s
    }

    pub fn core(&self) -> Result<Core<'_>, String> {
        let mut h = std::ptr::null_mut();
        self.check(unsafe { (self.api.core_create)(&mut h) }, "ov_core_create")?;
        Ok(Core { ov: self, h })
    }
}

pub struct Core<'a> {
    ov: &'a OpenVino,
    h: H,
}

impl Drop for Core<'_> {
    fn drop(&mut self) {
        unsafe { (self.ov.api.core_free)(self.h) }
    }
}

impl<'a> Core<'a> {
    pub fn devices(&self) -> Result<Vec<String>, String> {
        let mut d = Devices { devices: std::ptr::null_mut(), size: 0 };
        self.ov.check(unsafe { (self.ov.api.core_devices)(self.h, &mut d) }, "ov_core_get_available_devices")?;
        let out = (0..d.size).map(|i| unsafe { CStr::from_ptr(*d.devices.add(i)) }.to_string_lossy().into_owned()).collect();
        unsafe { (self.ov.api.devices_free)(&mut d) };
        Ok(out)
    }

    pub fn property(&self, device: &str, key: &str) -> Result<String, String> {
        let (d, k) = (CString::new(device).unwrap(), CString::new(key).unwrap());
        let mut p = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.core_get_property)(self.h, d.as_ptr(), k.as_ptr(), &mut p) }, key)?;
        Ok(self.ov.take_string(p))
    }

    /// Reads an IR model whose weights are in `weights` (kept alive by the caller until compiled).
    pub fn read_model(&self, xml: &str, weights: &mut [u8]) -> Result<Model<'a>, String> {
        let mut dim = weights.len() as i64;
        let mut shape = Shape { rank: 0, dims: std::ptr::null_mut() };
        self.ov.check(unsafe { (self.ov.api.shape_create)(1, &mut dim, &mut shape) }, "ov_shape_create")?;
        let mut t = std::ptr::null_mut();
        let r = unsafe { (self.ov.api.tensor_from_host)(ELEMENT_U8, shape, weights.as_mut_ptr() as *mut c_void, &mut t) };
        unsafe { (self.ov.api.shape_free)(&mut shape) };
        self.ov.check(r, "ov_tensor_create_from_host_ptr")?;
        let tensor = Tensor { ov: self.ov, h: t };
        if tensor.bytes()? != weights.len() {
            return Err(format!("OpenVINO {} numbers its element types differently from the 2025.3 and later C API; install a newer OpenVINO.", self.ov.version));
        }
        let x = CString::new(xml).unwrap();
        let mut m = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.read_model)(self.h, x.as_ptr(), xml.len(), tensor.h, &mut m) }, "ov_core_read_model_from_memory_buffer")?;
        Ok(Model { ov: self.ov, h: m, _weights: tensor })
    }

    /// Compiles for `device` with string properties, as `ov_core_compile_model(..., "KEY", "VALUE")`.
    pub fn compile(&self, model: &Model, device: &str, props: &[(&str, &str)]) -> Result<Compiled<'a>, String> {
        let d = CString::new(device).unwrap();
        let kv: Vec<CString> = props.iter().flat_map(|(k, v)| [CString::new(*k).unwrap(), CString::new(*v).unwrap()]).collect();
        let mut h = std::ptr::null_mut();
        let f = self.ov.api.compile_model;
        let r = unsafe {
            match kv.as_slice() {
                [] => f(self.h, model.h, d.as_ptr(), 0, &mut h),
                [k, v] => f(self.h, model.h, d.as_ptr(), 2, &mut h, k.as_ptr(), v.as_ptr()),
                [k1, v1, k2, v2] => f(self.h, model.h, d.as_ptr(), 4, &mut h, k1.as_ptr(), v1.as_ptr(), k2.as_ptr(), v2.as_ptr()),
                _ => return Err("at most two compile properties are supported".into()),
            }
        };
        self.ov.check(r, "compiling the model")?;
        Ok(Compiled { ov: self.ov, h })
    }
}

pub struct Model<'a> {
    ov: &'a OpenVino,
    h: H,
    _weights: Tensor<'a>,
}

impl Drop for Model<'_> {
    fn drop(&mut self) {
        unsafe { (self.ov.api.model_free)(self.h) }
    }
}

pub struct Compiled<'a> {
    ov: &'a OpenVino,
    h: H,
}

impl Drop for Compiled<'_> {
    fn drop(&mut self) {
        unsafe { (self.ov.api.compiled_free)(self.h) }
    }
}

impl<'a> Compiled<'a> {
    pub fn property(&self, key: &str) -> Result<String, String> {
        let k = CString::new(key).unwrap();
        let mut p = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.compiled_get_property)(self.h, k.as_ptr(), &mut p) }, key)?;
        Ok(self.ov.take_string(p))
    }

    pub fn request(&self) -> Result<Request<'a>, String> {
        let mut h = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.create_request)(self.h, &mut h) }, "ov_compiled_model_create_infer_request")?;
        Ok(Request { ov: self.ov, h })
    }
}

pub struct Request<'a> {
    ov: &'a OpenVino,
    h: H,
}

impl Drop for Request<'_> {
    fn drop(&mut self) {
        unsafe { (self.ov.api.request_free)(self.h) }
    }
}

impl<'a> Request<'a> {
    pub fn input(&self, i: usize) -> Result<Tensor<'a>, String> {
        let mut h = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.input_tensor)(self.h, i, &mut h) }, "getting the input tensor")?;
        Ok(Tensor { ov: self.ov, h })
    }

    pub fn output(&self, i: usize) -> Result<Tensor<'a>, String> {
        let mut h = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.output_tensor)(self.h, i, &mut h) }, "getting the output tensor")?;
        Ok(Tensor { ov: self.ov, h })
    }

    pub fn infer(&self) -> Result<(), String> {
        self.ov.check(unsafe { (self.ov.api.infer)(self.h) }, "inference")
    }
}

pub struct Tensor<'a> {
    ov: &'a OpenVino,
    h: H,
}

impl Drop for Tensor<'_> {
    fn drop(&mut self) {
        unsafe { (self.ov.api.tensor_free)(self.h) }
    }
}

impl Tensor<'_> {
    pub fn bytes(&self) -> Result<usize, String> {
        let mut n = 0usize;
        self.ov.check(unsafe { (self.ov.api.tensor_bytes)(self.h, &mut n) }, "ov_tensor_get_byte_size")?;
        Ok(n)
    }

    /// The tensor's memory as f16 values (OpenVINO owns it; valid while the tensor lives).
    pub fn f16_mut(&mut self, expected: usize) -> Result<&mut [u16], String> {
        let n = self.bytes()?;
        if n != expected * 2 {
            return Err(format!("tensor holds {n} bytes, expected {} f16 values", expected));
        }
        let mut p = std::ptr::null_mut();
        self.ov.check(unsafe { (self.ov.api.tensor_data)(self.h, &mut p) }, "ov_tensor_data")?;
        Ok(unsafe { std::slice::from_raw_parts_mut(p as *mut u16, expected) })
    }
}

/// OpenVINO writes DEVICE_LUID as the LUID's 8 bytes in hex, low part first ("7afd000000000000").
pub fn luid_key_from_hex(hex: &str) -> Option<String> {
    let b: Vec<u8> = (0..hex.len() / 2).map(|i| u8::from_str_radix(hex.get(2 * i..2 * i + 2)?, 16).ok()).collect::<Option<_>>()?;
    if b.len() != 8 {
        return None;
    }
    let low = u32::from_le_bytes(b[0..4].try_into().ok()?);
    let high = i32::from_le_bytes(b[4..8].try_into().ok()?);
    Some(crate::hardware::luid_key(high, low))
}

/// DEVICE_GOPS as OpenVINO's C API prints it, "{bf16:0,f16:6553.6,f32:0,i8:13107.2,u8:13107.2}";
/// returns the (precision, GOPS) pairs with a non-zero value.
pub fn parse_gops(s: &str) -> Vec<(String, f64)> {
    s.trim()
        .trim_matches(|c| c == '{' || c == '}')
        .split(',')
        .filter_map(|kv| {
            let (k, v) = kv.split_once(':')?;
            let v: f64 = v.trim().parse().ok()?;
            (v > 0.0).then(|| (k.trim().to_string(), v))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn luid_from_openvino_hex() {
        assert_eq!(luid_key_from_hex("7afd000000000000").as_deref(), Some("luid_0x00000000_0x0000fd7a"));
        assert_eq!(luid_key_from_hex("7afd"), None);
    }

    #[cfg(windows)]
    #[test]
    fn candidates_hold_the_library_once_each() {
        // Whatever this PC has installed: every folder returned holds openvino_c.dll, and none twice.
        let found = candidates();
        let dirs: Vec<PathBuf> = found.dirs.iter().chain(&found.skipped).cloned().collect();
        assert!(dirs.iter().all(|d| d.join("openvino_c.dll").is_file()), "{dirs:?}");
        let mut keys: Vec<String> = dirs.iter().map(|d| d.to_string_lossy().trim_end_matches('\\').to_lowercase()).collect();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), dirs.len(), "{dirs:?}");
        // The registry walk runs, and keeps only absolute folders, even where no Python is registered.
        assert!(registered_pythons().iter().all(|p| p.is_absolute()));
    }

    #[cfg(windows)]
    #[test]
    fn only_folders_other_accounts_cannot_change_are_trusted() {
        // The user's own folders and Windows' own are trusted; ProgramData, which every account can
        // add to, is not; nor is a path that climbs out of the profile, or one that does not exist.
        assert!(trusted(&std::env::temp_dir()));
        if let Some(sys) = std::env::var_os("SystemRoot") {
            assert!(trusted(&Path::new(&sys).join("System32")));
        }
        if let Some(pd) = std::env::var_os("ProgramData") {
            assert!(!trusted(Path::new(&pd)));
            if let Some(home) = std::env::var_os("USERPROFILE") {
                let climb = Path::new(&home).join("..").join("..").join(Path::new(&pd).strip_prefix(r"C:\").unwrap_or(Path::new("ProgramData")));
                assert!(!trusted(&climb), "{climb:?}");
            }
        }
        assert!(!trusted(Path::new(r"C:\no\such\folder")));
    }

    #[test]
    fn gops_map() {
        // As OpenVINO 2026.4's C API prints it for the Intel AI Boost.
        let g = parse_gops("{bf16:0,f16:6553.6,f32:0,i8:13107.2,u8:13107.2}");
        assert_eq!(g, vec![("f16".to_string(), 6553.6), ("i8".to_string(), 13107.2), ("u8".to_string(), 13107.2)]);
        assert_eq!(parse_gops("{f16: 1.5, i8: 3}"), vec![("f16".to_string(), 1.5), ("i8".to_string(), 3.0)]);
        assert!(parse_gops("").is_empty());
    }

    /// A scratch folder outside /tmp (which every account can write to, so nothing under it is
    /// trusted): under the crate's target folder, removed when dropped.
    #[cfg(target_os = "linux")]
    struct Scratch(PathBuf);

    #[cfg(target_os = "linux")]
    impl Scratch {
        fn new(name: &str) -> Scratch {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(format!("openvino-test-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }
        fn file(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"").unwrap();
            p
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_library_is_the_plain_name_or_the_highest_version() {
        let t = Scratch::new("library");
        assert_eq!(library_in(&t.0), None);
        t.file("libopenvino_c.so.2540");
        let newest = t.file("libopenvino_c.so.2610");
        t.file("libopenvino_c.so.notaversion");
        t.file("libopenvino.so.2610");
        assert_eq!(library_in(&t.0), Some(newest), "pip's wheels: the highest version");
        let plain = t.file("libopenvino_c.so");
        assert_eq!(library_in(&t.0), Some(plain), "the unversioned name when there is one");
        assert_eq!(numbers("_2025.4.0"), vec![2025, 4, 0]);
        assert_eq!(numbers("13t"), vec![13]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_search_covers_named_archive_user_and_system_installs() {
        let t = Scratch::new("search");
        let root = &t.0;
        let lib = "libopenvino_c.so.2540";
        t.file(&format!("named/{lib}"));
        t.file(&format!("opt/intel/openvino_2024.6.0/runtime/lib/intel64/{lib}"));
        t.file(&format!("opt/intel/openvino_2025.4.0/runtime/lib/intel64/{lib}"));
        t.file(&format!("home/u/.local/lib/python3.12/site-packages/openvino/libs/{lib}"));
        t.file(&format!("home/u/.pyenv/versions/3.11.9/lib/python3.11/site-packages/openvino/libs/{lib}"));
        t.file(&format!("venv/lib/python3.13/site-packages/openvino/libs/{lib}"));
        t.file("venv/bin/python3");
        t.file(&format!("usr/lib/x86_64-linux-gnu/{lib}"));
        let search = Search {
            named: Some(root.join("named")),
            intel_dir: None,
            home: Some(root.join("home/u")),
            virtual_env: None,
            path: vec![root.join("venv/bin"), PathBuf::from("relative/bin")],
            root: root.clone(),
        };
        let (dirs, named) = search.folders();
        assert_eq!(named, 1);
        let found = sort_found(dirs, named, |_| true);
        let rel: Vec<String> = found.dirs.iter().map(|d| d.strip_prefix(std::fs::canonicalize(root).unwrap()).unwrap().display().to_string()).collect();
        let mut expected = vec![
            "named",
            "opt/intel/openvino_2025.4.0/runtime/lib/intel64",
            "opt/intel/openvino_2024.6.0/runtime/lib/intel64",
            "home/u/.local/lib/python3.12/site-packages/openvino/libs",
            "home/u/.pyenv/versions/3.11.9/lib/python3.11/site-packages/openvino/libs",
            "venv/lib/python3.13/site-packages/openvino/libs",
        ];
        if MULTIARCH_LIB == "usr/lib/x86_64-linux-gnu" {
            expected.push("usr/lib/x86_64-linux-gnu");
        }
        assert_eq!(rel, expected);
        assert!(found.skipped.is_empty());
        // What the trust check refuses is kept apart, except the folder the user named.
        let found = sort_found(search.folders().0, 1, |_| false);
        assert_eq!(found.dirs.len(), 1, "only the named folder");
        assert_eq!(found.skipped.len(), expected.len() - 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_folder_any_account_can_change_is_not_trusted() {
        use std::os::unix::fs::PermissionsExt;
        let t = Scratch::new("trust");
        // Whatever this machine says of the scratch folder's parents, a private child adds no doubt...
        let parent = untrusted_reason(&t.0);
        let private = t.0.join("private");
        std::fs::create_dir(&private).unwrap();
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(untrusted_reason(&private).is_none(), parent.is_none(), "{:?}", untrusted_reason(&private));
        // ...and a world-writable one, or a library in it, is refused.
        let open = t.0.join("open");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o777)).unwrap();
        let why = untrusted_reason(&open).expect("a world-writable folder is not trusted");
        assert!(why.contains("every account") || parent.is_some(), "{why}");
        let lib = private.join("libopenvino_c.so");
        std::fs::write(&lib, b"").unwrap();
        std::fs::set_permissions(&lib, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(untrusted_reason(&private).is_some(), "a library any account can rewrite");
        assert!(untrusted_reason(Path::new("/definitely/not/here")).is_some());
        // /tmp's sticky bit does not make it safe.
        assert!(untrusted_reason(Path::new("/tmp")).is_some());
    }

    /// Whatever this PC has installed: every folder returned holds the library, and none twice.
    #[cfg(target_os = "linux")]
    #[test]
    fn candidates_on_this_machine_hold_the_library_once_each() {
        let found = candidates();
        let dirs: Vec<PathBuf> = found.dirs.iter().chain(&found.skipped).cloned().collect();
        assert!(dirs.iter().all(|d| library_in(d).is_some()), "{dirs:?}");
        let unique: std::collections::BTreeSet<&PathBuf> = dirs.iter().collect();
        assert_eq!(unique.len(), dirs.len(), "{dirs:?}");
    }
}
