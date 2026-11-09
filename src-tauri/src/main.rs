// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
  // A failure while starting (hardware discovery, a driver, the window) would otherwise end the app
  // without a word: say so, and where the details were saved.
  if let Err(payload) = std::panic::catch_unwind(machlume_studio_lib::run) {
    machlume_studio_lib::crash::report_startup_failure(&machlume_studio_lib::crash::message(payload.as_ref()));
    std::process::exit(1);
  }
}
