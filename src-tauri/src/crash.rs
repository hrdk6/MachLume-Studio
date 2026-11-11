//! A record of internal errors, for support. A release build has no console, so a panic would
//! otherwise leave no trace: the hook appends what panicked, where, and on which thread to
//! `crash.log` in the app's local data folder. The file stays on this PC; nothing is sent.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Past this size the log starts over, so a fault that repeats cannot fill the disk.
const MAX_BYTES: u64 = 1 << 20;

static LOG: OnceLock<PathBuf> = OnceLock::new();

/// `crash.log` in the app's log folder, where Tauri keeps its logs: `%LOCALAPPDATA%\<identifier>\logs`
/// on Windows, `$XDG_DATA_HOME/<identifier>/logs` (by default `~/.local/share/<identifier>/logs`) on Linux.
pub fn log_path(identifier: &str) -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    let base = data_home(std::env::var_os("XDG_DATA_HOME"), std::env::var_os("HOME"))?;
    #[cfg(not(target_os = "linux"))]
    let base = PathBuf::from(std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty())?);
    Some(base.join(identifier).join("logs").join("crash.log"))
}

/// The user's data folder: $XDG_DATA_HOME when it is an absolute path (the XDG specification ignores a
/// relative one), else $HOME/.local/share.
#[cfg(target_os = "linux")]
fn data_home(xdg_data_home: Option<std::ffi::OsString>, home: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let absolute = |v: std::ffi::OsString| Some(PathBuf::from(v)).filter(|p| p.is_absolute());
    xdg_data_home.and_then(absolute).or_else(|| home.and_then(absolute).map(|h| h.join(".local").join("share")))
}

/// Where panics are recorded, once `install` has run.
pub fn path() -> Option<&'static Path> {
    LOG.get().map(PathBuf::as_path)
}

/// Records every panic in `path`, then runs the default hook (which prints it in a debug build).
pub fn install(path: PathBuf) {
    if LOG.set(path).is_err() {
        return;
    }
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(path) = LOG.get() {
            let thread = std::thread::current();
            let _ = append(path, &entry(crate::telemetry::wall_ms(), thread.name().unwrap_or("unnamed"), &info.to_string()));
        }
        default(info);
    }));
}

/// The message of a panic payload: `panic!` with a literal, or with a formatted string.
pub fn message(payload: &(dyn std::any::Any + Send)) -> String {
    payload.downcast_ref::<&str>().map(|s| (*s).to_string()).or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_else(|| "an unknown error".into())
}

/// What the app says when it stopped while starting: the error, and where the details were saved.
fn startup_failure_text(what: &str) -> String {
    let saved = path().map(|p| format!("\n\nThe details were saved in:\n{}\n\nPlease include that file if you report the problem.", p.display())).unwrap_or_default();
    format!("MachLume Studio stopped because of an internal error:\n\n{what}{saved}")
}

/// Says, in a message box, that the app stopped while starting, and where the details were saved.
#[cfg(windows)]
pub fn report_startup_failure(what: &str) {
    use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    use windows::core::{HSTRING, w};
    let text = HSTRING::from(startup_failure_text(what));
    unsafe {
        MessageBoxW(None, &text, w!("MachLume Studio"), MB_OK | MB_ICONERROR);
    }
}

/// Says, on standard error and in an error dialog, that the app stopped while starting, and where the
/// details were saved. Without a display GTK cannot start, and standard error is all there is.
#[cfg(target_os = "linux")]
pub fn report_startup_failure(what: &str) {
    let text = startup_failure_text(what);
    eprintln!("{text}");
    // The dialog is a courtesy: a fault while showing it must not replace the message above.
    let _ = std::panic::catch_unwind(|| {
        use gtk::prelude::*;
        if gtk::init().is_err() {
            return;
        }
        let (headline, details) = text.split_once("\n\n").unwrap_or((&text, ""));
        let dialog = gtk::MessageDialog::new(None::<&gtk::Window>, gtk::DialogFlags::MODAL, gtk::MessageType::Error, gtk::ButtonsType::Ok, headline);
        dialog.set_title("MachLume Studio");
        dialog.set_secondary_text(Some(details));
        dialog.run();
    });
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn report_startup_failure(what: &str) {
    eprintln!("{}", startup_failure_text(what));
}

/// One record: the UTC time, the app's version, the thread, and the panic with its location.
fn entry(wall_ms: f64, thread: &str, what: &str) -> String {
    format!("{} MachLume Studio {} thread '{thread}': {what}\n", utc(wall_ms), env!("CARGO_PKG_VERSION"))
}

fn append(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if std::fs::metadata(path).is_ok_and(|m| m.len() > MAX_BYTES) {
        std::fs::remove_file(path)?;
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path)?.write_all(text.as_bytes())
}

/// "2026-11-09T14:03:07Z" from Unix milliseconds (civil-from-days, H. Hinnant).
fn utc(ms: f64) -> String {
    let secs = (ms / 1e3).floor() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_dates() {
        assert_eq!(utc(0.0), "1970-01-01T00:00:00Z");
        assert_eq!(utc(951_782_400_000.0), "2000-02-29T00:00:00Z");
        assert_eq!(utc(1_794_232_987_000.0), "2026-11-09T14:03:07Z");
    }

    #[test]
    fn records_append_and_start_over_when_large() {
        let dir = std::env::temp_dir().join(format!("machlume-crash-test-{}", std::process::id()));
        let path = dir.join("logs").join("crash.log");
        append(&path, &entry(0.0, "main", "panicked at src/x.rs:1:1:\nboom")).unwrap();
        append(&path, "second\n").unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("1970-01-01T00:00:00Z MachLume Studio "), "{text}");
        assert!(text.contains("thread 'main': panicked at src/x.rs:1:1:\nboom\nsecond\n"), "{text}");
        std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        append(&path, "fresh\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "fresh\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn panic_messages() {
        assert_eq!(message(std::panic::catch_unwind(|| panic!("plain")).unwrap_err().as_ref()), "plain");
        let n = 3;
        assert_eq!(message(std::panic::catch_unwind(|| panic!("formatted {n}")).unwrap_err().as_ref()), "formatted 3");
        assert_eq!(message(std::panic::catch_unwind(|| std::panic::panic_any(7u8)).unwrap_err().as_ref()), "an unknown error");
    }

    #[test]
    fn startup_failure_message() {
        assert!(startup_failure_text("boom").starts_with("MachLume Studio stopped because of an internal error:\n\nboom"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_log_folder() {
        let os = |s: &str| Some(std::ffi::OsString::from(s));
        assert_eq!(data_home(os("/data"), os("/home/u")), Some(PathBuf::from("/data")));
        assert_eq!(data_home(os("relative/data"), os("/home/u")), Some(PathBuf::from("/home/u/.local/share")), "a relative XDG_DATA_HOME is ignored");
        assert_eq!(data_home(None, os("/home/u")), Some(PathBuf::from("/home/u/.local/share")));
        assert_eq!(data_home(os(""), os("")), None);
        assert_eq!(data_home(None, None), None);
        // Tauri's app log folder on Linux, <data folder>/<identifier>/logs, holds the file.
        if let Some(p) = log_path("app.machlumestudio.desktop") {
            assert!(p.is_absolute() && p.ends_with("app.machlumestudio.desktop/logs/crash.log"), "{}", p.display());
        }
    }
}
