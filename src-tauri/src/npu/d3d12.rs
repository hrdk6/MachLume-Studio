//! Whether Direct3D 12, and so DirectML, can open the NPU. D3D12CreateDevice is called on the NPU's
//! DXCore adapter with no output pointer, which only tests: it returns S_FALSE when a device could
//! be created. Compute-only NPUs use the 1_0_CORE or 1_0_GENERIC feature levels. When it fails, the
//! driver's registered Direct3D user-mode driver is looked up, to say why.

use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
use windows::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_MULTI_SZ, RegGetValueW};
use windows::core::{GUID, HRESULT, HSTRING, Interface, s, w};

const IID_ID3D12_DEVICE: GUID = GUID::from_u128(0x189819f1_1db6_4b57_be54_1821339b85f7);
const LEVELS: [(i32, &str); 2] = [(0x1000, "1_0_CORE"), (0x100, "1_0_GENERIC")];

/// Ok(feature level) when a Direct3D 12 device can be created on the adapter, Err(reason) otherwise.
pub fn check(luid: &str, driver_key: Option<&str>) -> Result<String, String> {
    type Create = unsafe extern "system" fn(*mut core::ffi::c_void, i32, *const GUID, *mut *mut core::ffi::c_void) -> HRESULT;
    let adapter = crate::telemetry::dxcore::adapter(luid).ok_or("DXCore does not list this NPU.")?;
    let lib = unsafe { LoadLibraryExW(w!("d3d12.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) }.map_err(|_| "Direct3D 12 is not installed.".to_string())?;
    let f = unsafe { GetProcAddress(lib, s!("D3D12CreateDevice")) }.ok_or("d3d12.dll has no D3D12CreateDevice.")?;
    // SAFETY: the signature of D3D12CreateDevice (d3d12.h).
    let create: Create = unsafe { std::mem::transmute(f) };
    let mut last = HRESULT(0);
    for (level, name) in LEVELS {
        let hr = unsafe { create(adapter.as_raw(), level, &IID_ID3D12_DEVICE, std::ptr::null_mut()) };
        if hr.is_ok() {
            return Ok(name.to_string());
        }
        last = hr;
    }
    let what = windows::core::Error::from(last).message();
    let why = match driver_key.map(user_mode_driver) {
        Some(None) => "The NPU's driver registers no Direct3D 12 user-mode driver, so DirectML cannot use it.".to_string(),
        Some(Some(files)) if !files.is_empty() && files.iter().all(|f| !std::path::Path::new(f).exists()) => format!(
            "The driver's registry entry names a Direct3D 12 user-mode driver that does not exist ({}), probably left by an earlier driver version.",
            files[0]
        ),
        _ => "The driver did not accept a Direct3D 12 device at either compute feature level.".to_string(),
    };
    Err(format!("Direct3D 12 cannot open this NPU ({what}, {:#010x}). {why}", last.0 as u32))
}

/// The files in the driver key's UserModeDriverName value, or None when it has none.
fn user_mode_driver(driver_key: &str) -> Option<Vec<String>> {
    let sub = HSTRING::from(format!(r"SYSTEM\CurrentControlSet\Control\Class\{driver_key}"));
    let name = w!("UserModeDriverName");
    let mut size = 0u32;
    unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, &sub, name, RRF_RT_REG_MULTI_SZ, None, None, Some(&mut size)) }.ok().ok()?;
    let mut buf = vec![0u16; (size as usize).div_ceil(2)];
    unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, &sub, name, RRF_RT_REG_MULTI_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size)) }.ok().ok()?;
    Some(parse_multi_sz(&buf))
}

/// A REG_MULTI_SZ's strings, without the "<>" placeholders display drivers put first.
pub fn parse_multi_sz(buf: &[u16]) -> Vec<String> {
    buf.split(|&c| c == 0).filter(|s| !s.is_empty()).map(String::from_utf16_lossy).filter(|s| s != "<>").collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multi_sz_without_placeholders() {
        let w: Vec<u16> = "<>\0C:\\a.dll\0C:\\a.dll\0\0".encode_utf16().collect();
        assert_eq!(parse_multi_sz(&w), vec![r"C:\a.dll".to_string(), r"C:\a.dll".to_string()]);
    }
}
