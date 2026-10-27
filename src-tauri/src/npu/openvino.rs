//! OpenVINO's C API (openvino/c/openvino.h), loaded at run time from an OpenVINO the user installed,
//! for example with `pip install openvino`. Nothing of OpenVINO ships with MachLume Studio. Only the
//! functions below are used; their signatures follow the 2026.4 headers, and the element-type
//! numbers used (F16 = 3, U8 = 16) are the same from 2025.3 on. A tensor's byte size is checked
//! after creation, so an OpenVINO that numbers them differently fails cleanly instead of misreading.

use std::ffi::{CStr, CString, c_char, c_void};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LoadLibraryExW};
use windows::core::{HSTRING, PCSTR};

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
    _lib: HMODULE,
}

// The handles are only used from one thread at a time; OpenVINO's C API is thread-safe for that.
unsafe impl Send for OpenVino {}
unsafe impl Sync for OpenVino {}

/// Folders that may hold openvino_c.dll, most specific first: ROOFLINE_OPENVINO (a folder), an
/// OpenVINO archive install (INTEL_OPENVINO_DIR or Program Files), then pip installs of every
/// Python layout Windows has (python.org per user and system wide, the Python install manager, the
/// Microsoft Store build, and `pip install --user`).
pub fn candidates() -> Vec<PathBuf> {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let mut out = Vec::new();
    if let Some(p) = env("ROOFLINE_OPENVINO") {
        out.push(p);
    }
    if let Some(p) = env("INTEL_OPENVINO_DIR") {
        out.push(p.join(r"runtime\bin\intel64\Release"));
    }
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
    out.into_iter().filter(|d| d.join("openvino_c.dll").is_file()).collect()
}

fn sym<T>(lib: HMODULE, name: &str) -> Result<T, String> {
    let c = CString::new(name).unwrap();
    let p = unsafe { GetProcAddress(lib, PCSTR(c.as_ptr() as *const u8)) }.ok_or_else(|| format!("openvino_c.dll has no {name}"))?;
    Ok(unsafe { std::mem::transmute_copy::<unsafe extern "system" fn() -> isize, T>(&p) })
}

impl OpenVino {
    /// Loads openvino_c.dll from `dir`; its own dependencies (openvino.dll, TBB, the plugins) load
    /// from the same folder.
    pub fn load(dir: &Path) -> Result<OpenVino, String> {
        let dll = dir.join("openvino_c.dll");
        let lib = unsafe { LoadLibraryExW(&HSTRING::from(dll.as_os_str()), None, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) }
            .map_err(|e| format!("could not load {}: {e}", dll.display()))?;
        let api = Api {
            get_version: sym(lib, "ov_get_openvino_version")?,
            version_free: sym(lib, "ov_version_free")?,
            last_err: sym(lib, "ov_get_last_err_msg").ok(),
            free: sym(lib, "ov_free")?,
            core_create: sym(lib, "ov_core_create")?,
            core_free: sym(lib, "ov_core_free")?,
            core_devices: sym(lib, "ov_core_get_available_devices")?,
            devices_free: sym(lib, "ov_available_devices_free")?,
            core_get_property: sym(lib, "ov_core_get_property")?,
            read_model: sym(lib, "ov_core_read_model_from_memory_buffer")?,
            compile_model: sym(lib, "ov_core_compile_model")?,
            model_free: sym(lib, "ov_model_free")?,
            compiled_get_property: sym(lib, "ov_compiled_model_get_property")?,
            create_request: sym(lib, "ov_compiled_model_create_infer_request")?,
            compiled_free: sym(lib, "ov_compiled_model_free")?,
            input_tensor: sym(lib, "ov_infer_request_get_input_tensor_by_index")?,
            output_tensor: sym(lib, "ov_infer_request_get_output_tensor_by_index")?,
            infer: sym(lib, "ov_infer_request_infer")?,
            request_free: sym(lib, "ov_infer_request_free")?,
            tensor_from_host: sym(lib, "ov_tensor_create_from_host_ptr")?,
            tensor_data: sym(lib, "ov_tensor_data")?,
            tensor_bytes: sym(lib, "ov_tensor_get_byte_size")?,
            tensor_free: sym(lib, "ov_tensor_free")?,
            shape_create: sym(lib, "ov_shape_create")?,
            shape_free: sym(lib, "ov_shape_free")?,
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

    #[test]
    fn gops_map() {
        // As OpenVINO 2026.4's C API prints it for the Intel AI Boost.
        let g = parse_gops("{bf16:0,f16:6553.6,f32:0,i8:13107.2,u8:13107.2}");
        assert_eq!(g, vec![("f16".to_string(), 6553.6), ("i8".to_string(), 13107.2), ("u8".to_string(), 13107.2)]);
        assert_eq!(parse_gops("{f16: 1.5, i8: 3}"), vec![("f16".to_string(), 1.5), ("i8".to_string(), 3.0)]);
        assert!(parse_gops("").is_empty());
    }
}
