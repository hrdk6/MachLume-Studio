//! The main window shows only the app. A link to anywhere else opens in the default browser,
//! whether it would have replaced the app (a plain link) or opened a window (`target="_blank"`).
//! Left to WebView2, the first would leave the app with no way back and the second does nothing.

use tauri::Url;

/// The app's own pages: its origin in the window (`http://tauri.localhost`), and the development
/// server in a debug build.
pub fn is_app(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => {
            let host = url.host_str();
            host == Some("tauri.localhost") || (cfg!(debug_assertions) && matches!(host, Some("localhost" | "127.0.0.1")))
        }
        "tauri" => true,
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

/// A page that may open in the browser: http or https with a host, never a file or another scheme.
pub fn is_web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(|h| !h.is_empty()) && !is_app(url)
}

/// Whether the main window may load `url`. The app's pages load there; a web page opens in the
/// default browser instead, and anything else is refused.
pub fn may_navigate(url: &Url) -> bool {
    if is_app(url) {
        return true;
    }
    open_in_browser(url);
    false
}

/// Opens a web page in the default browser, off the window's thread. Anything else is ignored.
pub fn open_in_browser(url: &Url) {
    if !is_web(url) {
        return;
    }
    #[cfg(windows)]
    {
        let target = windows::core::HSTRING::from(url.as_str());
        let _ = std::thread::Builder::new().name("machlume-open-link".into()).spawn(move || {
            use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx};
            use windows::Win32::UI::Shell::ShellExecuteW;
            use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
            use windows::core::{PCWSTR, w};
            // ShellExecute may hand the address to a shell extension, which needs COM on this thread.
            unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                ShellExecuteW(None, w!("open"), &target, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
            }
        });
    }
    #[cfg(target_os = "linux")]
    {
        let target = url.as_str().to_string();
        let _ = std::thread::Builder::new().name("machlume-open-link".into()).spawn(move || {
            use std::process::Stdio;
            // xdg-open hands the address to the desktop's default browser; GLib's gio is the fallback
            // where xdg-utils is not installed. Each is run by its full path with the address as its
            // only argument (after gio's "open"), and waited for, so it leaves no zombie.
            for (program, args) in [("/usr/bin/xdg-open", &[][..]), ("/usr/bin/gio", &["open"][..])] {
                let started = crate::linux::host_command(std::path::Path::new(program)).args(args).arg(&target).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
                if let Ok(mut child) = started {
                    let _ = child.wait();
                    return;
                }
            }
        });
    }
}

/// The WebKitGTK setting `main` makes before anything else runs, if any. With NVIDIA's proprietary
/// driver loaded, WebKitGTK's DMA-BUF renderer shows a blank window on many systems (tauri-apps/tauri
/// issue 9394), so it is turned off, unless the variable is already set either way.
pub fn webkit_env(nvidia: bool, already_set: bool) -> Option<(&'static str, &'static str)> {
    (nvidia && !already_set).then_some(("WEBKIT_DISABLE_DMABUF_RENDERER", "1"))
}

/// Creates the main window from its entry in tauri.conf.json (where `create` is false, so it opens
/// only once the app's state is in place), with the link rules above.
pub fn open_main(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app.config().app.windows.iter().find(|w| w.label == "main").cloned().ok_or("tauri.conf.json has no main window")?;
    tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
        .on_navigation(may_navigate)
        .on_new_window(|url, _| {
            open_in_browser(&url);
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        s.parse().unwrap()
    }

    #[test]
    fn the_window_keeps_to_the_app() {
        for app in ["http://tauri.localhost/", "http://tauri.localhost/index.html#/monitor", "https://tauri.localhost/", "tauri://localhost/", "about:blank"] {
            assert!(is_app(&url(app)), "{app}");
            assert!(!is_web(&url(app)), "{app}");
        }
        // The development server only in a debug build: a release build has no reason to load it.
        assert_eq!(is_app(&url("http://localhost:5173/")), cfg!(debug_assertions));
        for web in ["https://github.com/hrdk6/MachLume-Studio/issues/new?title=x", "http://example.com/", "https://huggingface.co/x"] {
            assert!(!is_app(&url(web)), "{web}");
            assert!(is_web(&url(web)), "{web}");
        }
        // Never handed to the shell: files, scripts, other protocols.
        for other in ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:privacy", "data:text/html,x", "about:config"] {
            assert!(!is_app(&url(other)), "{other}");
            assert!(!is_web(&url(other)), "{other}");
            assert!(!may_navigate(&url(other)), "{other}");
        }
    }

    #[test]
    fn dmabuf_renderer_is_turned_off_only_for_nvidia() {
        assert_eq!(webkit_env(true, false), Some(("WEBKIT_DISABLE_DMABUF_RENDERER", "1")));
        assert_eq!(webkit_env(true, true), None, "a value the user set stays");
        assert_eq!(webkit_env(false, false), None);
        assert_eq!(webkit_env(false, true), None);
    }
}
