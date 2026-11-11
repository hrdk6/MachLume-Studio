/**
 * Which OS the app runs on, for its wording and for what it offers. The native side says so with
 * authority (HardwareInfo.platform); until its answer arrives, and outside the app, the user agent
 * stands in: WebView2's names Windows and WebKitGTK's names Linux. The helpers that build sentences
 * take the OS as a parameter, so unit tests cover every OS (test/unit/desktop-platform.test.ts).
 *
 * The native side exists for Windows and Linux. Sentences about the system say "Windows" unless the OS
 * is Linux: that is the wording the app shipped with, and no other OS reaches those sentences.
 */
import { useEffect, useState } from "preact/hooks";
import { parseUserAgent } from "../bench/capabilities";
import { isDesktop } from "./native";

export type Os = "windows" | "linux" | "macos" | "other";

/** The OS the native side names: "windows", "linux" or "macos"; any other name is "other", and none at all is null (unknown). */
export function osFromPlatform(platform: string | null | undefined): Os | null {
  const p = platform?.trim().toLowerCase();
  if (!p) return null;
  if (p === "windows") return "windows";
  if (p === "linux") return "linux";
  if (p === "macos" || p === "darwin") return "macos";
  return "other";
}

/**
 * The OS a user agent names. Android and ChromeOS run a Linux kernel, but they are not the desktop
 * Linux this app supports, so they count as other.
 */
export function osFromUserAgent(ua: string): Os {
  if (/Android|CrOS|iPhone|iPad|iPod/.test(ua)) return "other";
  if (/Windows/.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/.test(ua)) return "macos";
  if (/Linux/.test(ua)) return "linux";
  return "other";
}

/** The native side's answer when known, else the user agent's. */
export function osOf(platform: string | null | undefined, ua: string): Os {
  return osFromPlatform(platform) ?? osFromUserAgent(ua);
}

let reported: Os | null = null;
const listeners = new Set<() => void>();

/** Records the OS the native side reported (hardware_info's platform). */
export function setPlatform(platform: string | null | undefined): void {
  const os = osFromPlatform(platform);
  if (os === null || os === reported) return;
  reported = os;
  for (const l of listeners) l();
}

const userAgent = (): string => (typeof navigator === "undefined" ? "" : (navigator.userAgent ?? ""));

/** The OS now: the native side's answer once it has come, else the user agent's. Usable outside components. */
export function currentOs(): Os {
  return reported ?? osFromUserAgent(userAgent());
}

/** The OS, for a component: it renders again when the native side's answer arrives. */
export function useOs(): Os {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return currentOs();
}

/**
 * The web engine that runs the app's window: WebView2 on Windows, WebKitGTK on Linux, WKWebView on
 * macOS. Outside the app (a browser, the end-to-end tests without the native stand-in) it is the browser.
 */
export function engineName(os: Os = currentOs(), desktop: boolean = isDesktop(), ua: string = userAgent()): string {
  if (desktop && os === "windows") return "WebView2";
  if (desktop && os === "linux") return "WebKitGTK";
  if (desktop && os === "macos") return "WKWebView";
  const browser = parseUserAgent(ua).browser;
  return browser === "Unknown" ? "this browser" : browser;
}

/** The OS by name, for sentences. */
export function osName(os: Os): string {
  return os === "windows" ? "Windows" : os === "linux" ? "Linux" : os === "macos" ? "macOS" : "this OS";
}

/**
 * Where the native side appends internal errors (src-tauri/src/crash.rs): in the app's local data
 * folder on Windows, in the XDG data folder on Linux. Null where the app does not write one.
 */
export function crashLogPath(os: Os): string | null {
  if (os === "windows") return "%LOCALAPPDATA%\\app.machlumestudio.desktop\\logs\\crash.log";
  if (os === "linux") return "~/.local/share/app.machlumestudio.desktop/logs/crash.log";
  return null;
}

/**
 * Why this window has no WebGPU, when the reason is the engine itself: WebKitGTK, which runs the app
 * on Linux, does not offer it. Null when the engine is not the reason (or not known to be).
 */
export function noWebGpuReason(os: Os, desktop: boolean = isDesktop()): string | null {
  return desktop && os === "linux" ? "WebKitGTK, the web engine this app runs in on Linux, does not offer WebGPU." : null;
}

/**
 * Why WebAssembly runs on one thread here, when it does: without cross-origin isolation the page has no
 * shared memory, so the CPU benchmark and llama.cpp in the window use a single thread. Null when isolated.
 */
export function singleThreadReason(isolated: boolean = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated, engine: string = engineName()): string | null {
  return isolated ? null : `${engine} runs this page without cross-origin isolation, so WebAssembly has no shared memory and runs on one thread.`;
}
