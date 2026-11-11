import { describe, expect, it } from "vitest";
import { crashLogPath, currentOs, engineName, noWebGpuReason, osFromPlatform, osFromUserAgent, osName, osOf, setPlatform, singleThreadReason } from "../../src/desktop/platform";

/** The user agents of the app's window: WebView2 on Windows 11, WebKitGTK 2.46 on Ubuntu. */
const WEBVIEW2 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0";
const WEBKITGTK = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";

describe("which OS", () => {
  it("takes the native side's answer when it gives one", () => {
    expect(osFromPlatform("windows")).toBe("windows");
    expect(osFromPlatform("linux")).toBe("linux");
    expect(osFromPlatform("macos")).toBe("macos");
    expect(osFromPlatform(" Linux ")).toBe("linux");
    expect(osFromPlatform("freebsd")).toBe("other");
    expect(osFromPlatform(undefined)).toBeNull();
    expect(osFromPlatform("")).toBeNull();
  });

  it("reads the user agent until then; Android and ChromeOS are not desktop Linux", () => {
    expect(osFromUserAgent(WEBVIEW2)).toBe("windows");
    expect(osFromUserAgent(WEBKITGTK)).toBe("linux");
    expect(osFromUserAgent(FIREFOX_LINUX)).toBe("linux");
    expect(osFromUserAgent(ANDROID)).toBe("other");
    expect(osFromUserAgent("Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36")).toBe("other");
    expect(osFromUserAgent(MAC)).toBe("macos");
    expect(osFromUserAgent("Node.js/24")).toBe("other");
  });

  it("prefers the native side over the user agent", () => {
    expect(osOf("linux", WEBVIEW2)).toBe("linux");
    expect(osOf(undefined, WEBKITGTK)).toBe("linux");
    expect(osOf(null, WEBVIEW2)).toBe("windows");
  });

  it("keeps the native side's answer once it came", () => {
    setPlatform("linux");
    expect(currentOs()).toBe("linux");
    // An absent platform (an older native side) leaves the answer as it was.
    setPlatform(undefined);
    expect(currentOs()).toBe("linux");
    setPlatform("windows");
    expect(currentOs()).toBe("windows");
  });
});

describe("wording by OS", () => {
  it("names the web engine of the app's window, or the browser outside it", () => {
    expect(engineName("windows", true)).toBe("WebView2");
    expect(engineName("linux", true)).toBe("WebKitGTK");
    expect(engineName("macos", true)).toBe("WKWebView");
    expect(engineName("linux", false, FIREFOX_LINUX)).toBe("Firefox");
    expect(engineName("windows", false, WEBVIEW2)).toBe("Edge");
    expect(engineName("other", false, "curl/8")).toBe("this browser");
  });

  it("names the OS and where the crash log is", () => {
    expect(osName("windows")).toBe("Windows");
    expect(osName("linux")).toBe("Linux");
    expect(crashLogPath("windows")).toBe("%LOCALAPPDATA%\\app.machlumestudio.desktop\\logs\\crash.log");
    expect(crashLogPath("linux")).toBe("~/.local/share/app.machlumestudio.desktop/logs/crash.log");
    expect(crashLogPath("macos")).toBeNull();
  });

  it("says why WebGPU is missing only where the engine is the reason", () => {
    expect(noWebGpuReason("linux", true)).toMatch(/^WebKitGTK, the web engine this app runs in on Linux, does not offer WebGPU\.$/);
    expect(noWebGpuReason("windows", true)).toBeNull();
    // In a browser on Linux the browser decides, not WebKitGTK.
    expect(noWebGpuReason("linux", false)).toBeNull();
  });

  it("says why WebAssembly runs on one thread when the page is not isolated", () => {
    expect(singleThreadReason(true, "WebKitGTK")).toBeNull();
    expect(singleThreadReason(false, "WebKitGTK")).toBe("WebKitGTK runs this page without cross-origin isolation, so WebAssembly has no shared memory and runs on one thread.");
  });
});
