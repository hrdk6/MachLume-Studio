// Drives the running desktop app (Tauri + WebView2) through Playwright's CDP connection: visits each
// screen, reports console errors, checks the runtime, and saves screenshots. Start the app with
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9347 npx tauri dev
// then:  node scripts/desktop-smoke.mjs --port 9347 --out docs/screenshots/desktop
import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const port = arg("port", "9347");
const out = arg("out", "");
const routes = (arg("routes", "home,hardware,monitor,models,profiler,measure,predict,verify,recommend,fleet")).split(",");

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
// Only the MachLume Studio page: other WebView2 apps can share a debug port.
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => /localhost:5173|tauri\.localhost/.test(p.url()));
if (!page) {
  console.error("MachLume Studio window not found on this debug port.");
  process.exit(2);
}
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
page.on("pageerror", (e) => errors.push(e.message));
if (out) mkdirSync(out, { recursive: true });

const runtime = await page.evaluate(() => ({
  tauri: "__TAURI_INTERNALS__" in window,
  isolated: crossOriginIsolated,
  webgpu: Boolean(navigator.gpu),
  ua: navigator.userAgent.match(/Edg\/[\d.]+|Chrome\/[\d.]+/g)?.join(" "),
}));
console.log("runtime", JSON.stringify(runtime));

for (const r of routes) {
  await page.evaluate((h) => (location.hash = h), r === "home" ? "#/" : `#/${r}`);
  await page.waitForTimeout(r === "home" || r === "monitor" ? 3500 : 1500);
  const h1 = await page.locator("main h1").first().textContent().catch(() => null);
  const alerts = await page.locator("main [role=alert]").allTextContents();
  console.log(`${r.padEnd(10)} h1="${h1}"${alerts.length ? ` alerts=${JSON.stringify(alerts)}` : ""}`);
  if (out) await page.screenshot({ path: `${out}/${r}.png`, fullPage: false });
}
console.log(errors.length ? `console errors:\n  ${errors.join("\n  ")}` : "no console errors");
await browser.close().catch(() => {});
