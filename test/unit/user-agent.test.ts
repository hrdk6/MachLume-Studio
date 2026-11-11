import { describe, expect, it } from "vitest";
import { parseUserAgent } from "../../src/bench/capabilities";

/** User agents as each engine sends them; the WebKitGTK one is the app's window on Linux (WebKitGTK 2.52). */
const WEBKITGTK = "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15";
const WEBVIEW2 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 Edg/155.0.0.0";
const CHROME_LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36";

describe("parseUserAgent", () => {
  it("names WebKitGTK as itself, not as Safari 60", () => {
    expect(parseUserAgent(WEBKITGTK)).toMatchObject({ browser: "WebKitGTK", browserMajor: null, os: "Linux" });
  });

  it("keeps the other engines as they were", () => {
    expect(parseUserAgent(WEBVIEW2)).toMatchObject({ browser: "Edge", browserMajor: 155, os: "Windows" });
    expect(parseUserAgent(CHROME_LINUX)).toMatchObject({ browser: "Chrome", browserMajor: 150, os: "Linux" });
    expect(parseUserAgent(SAFARI)).toMatchObject({ browser: "Safari", browserMajor: 18 });
    expect(parseUserAgent(ANDROID_CHROME)).toMatchObject({ browser: "Chrome", os: "Android" });
  });
});
