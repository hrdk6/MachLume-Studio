// Declaring the commands makes Tauri generate one permission per command ("allow-hardware-info", ...);
// a command the window's capability file does not grant cannot be called from the UI.
const COMMANDS: &[&str] = &[
    "hardware_info",
    "telemetry_catalog",
    "telemetry_subscribe",
    "telemetry_history",
    "telemetry_set_interval",
    "telemetry_pause",
    "ollama_status",
    "ollama_model",
    "profile_ollama",
    "bench_cpu",
    "bench_cancel",
    "npu_runtimes",
    "bench_npu",
    "session_save",
    "sessions_list",
    "session_load",
    "session_delete",
    "report_save",
    "restart_app",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))).expect("failed to run tauri-build");
}
