// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // Linux: WebKitGTK reads its settings from the environment when it starts, so they are made first
  // (window.rs, webkit_env).
  #[cfg(target_os = "linux")]
  {
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    if let Some((name, value)) = machlume_studio_lib::window::webkit_env(nvidia, std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some()) {
      // SAFETY: the first thing main does, before any thread exists, so nothing else reads or writes
      // the environment while it changes.
      unsafe { std::env::set_var(name, value) };
    }
  }
  // A failure while starting (hardware discovery, a driver, the window) would otherwise end the app
  // without a word: say so, and where the details were saved.
  if let Err(payload) = std::panic::catch_unwind(machlume_studio_lib::run) {
    machlume_studio_lib::crash::report_startup_failure(&machlume_studio_lib::crash::message(payload.as_ref()));
    std::process::exit(1);
  }
}
