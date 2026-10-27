// Measures the CPU natively in the running desktop app (see scripts/desktop-smoke.mjs for how to
// start it with a debug port) and prints the ceilings; optionally saves the profile and screenshots.
//   node scripts/desktop-measure.mjs --port 9347 [--threads 7] [--out docs/evidence/native-cpu.json] [--shots docs/screenshots/desktop]
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const port = arg("port", "9347");
const threads = arg("threads", "");
const out = arg("out", "");
const shots = arg("shots", "");

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => /localhost:5173|tauri\.localhost/.test(p.url()));
if (!page) {
  console.error("MachLume Studio window not found on this debug port.");
  process.exit(2);
}
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
await page.evaluate(() => (location.hash = "#/measure"));
await page.getByRole("heading", { name: "Measure this device" }).waitFor();
await page.getByRole("button", { name: "CPU (native)" }).click();
if (threads) await page.locator("#nthreads").selectOption(threads);
const t0 = Date.now();
await page.getByRole("button", { name: /^Measure the CPU/ }).click();
await page.getByText("Saved as this device's profile").or(page.getByText("Benchmark stopped")).first().waitFor({ timeout: 300_000 });
console.log(`finished in ${((Date.now() - t0) / 1e3).toFixed(1)} s`);
const readouts = await page.locator("#ceil-h ~ .readouts .readout").allInnerTexts();
console.log(readouts.map((t) => t.replace(/\s+/g, " ")).join("\n"));
const profile = await page.evaluate(() => {
  const s = JSON.parse(localStorage.getItem("machlume-studio:v1") ?? "{}");
  return s.profiles?.find((p) => p.id === s.activeProfileId) ?? null;
});
console.log(`\nprofile: ${profile?.label}`);
if (errors.length) console.log(`console errors:\n${errors.join("\n")}`);
if (shots) {
  mkdirSync(shots, { recursive: true });
  await page.locator("#ceil-h").scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/measure-native.png` });
}
if (out && profile) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(profile, null, 2));
  console.log(`wrote ${out}`);
}
await browser.close();
