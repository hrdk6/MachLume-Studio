// Runs the Measure screen N times in a real local Chrome/Edge (Playwright channel) and saves the
// resulting profiles as evidence. Usage:
//   npm run build && npm run preview &   (serves http://localhost:4173)
//   node scripts/bench-desktop.mjs --runs 3 --channel chrome --out docs/evidence/measure-desktop.json
import { chromium } from "@playwright/test";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const runs = Number(arg("runs", "3"));
const channel = arg("channel", "chrome");
const out = arg("out", "docs/evidence/measure-desktop.json");
const url = arg("url", "http://localhost:4173");
const headless = arg("headless", "true") === "true";

const browser = await chromium.launch({ channel, headless, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] });
const page = await browser.newPage();
const version = browser.version();
await page.goto(`${url}/#/measure`);
await page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ }).waitFor();
const gpuState = await page.getByRole("status").filter({ hasText: /WebGPU/ }).textContent();
if (!/ready/.test(gpuState ?? "")) {
  console.error(`WebGPU not available in ${channel} ${version} (${headless ? "headless" : "headed"}): ${gpuState}`);
  await browser.close();
  process.exit(2);
}
const profiles = [];
for (let i = 0; i < runs; i++) {
  const before = await page.evaluate(() => JSON.parse(localStorage.getItem("roofline-lab:v1") || "{}").profiles?.[0]?.id ?? null);
  const btn = page.getByRole("button", { name: /Start measuring|Measure again/ });
  await btn.click();
  // Wait until a new profile is stored, or the run reports a problem.
  const outcome = await Promise.race([
    page.waitForFunction((prev) => (JSON.parse(localStorage.getItem("roofline-lab:v1") || "{}").profiles?.[0]?.id ?? null) !== prev, before, { timeout: 180_000 }).then(() => "ok"),
    page.getByText(/Benchmark stopped|Incomplete measurement/).waitFor({ timeout: 180_000 }).then(() => "failed"),
  ]).catch((e) => `timeout: ${e.message}`);
  if (outcome !== "ok") {
    console.error(`run ${i + 1} ${outcome}\n${(await page.locator("main").innerText()).slice(0, 2000)}`);
    break;
  }
  const p = await page.evaluate(() => JSON.parse(localStorage.getItem("roofline-lab:v1")).profiles[0]);
  profiles.push(p);
  console.log(
    `run ${i + 1}: ${(p.totalMs / 1e3).toFixed(1)} s, gemmF32 ${p.ceilings.gemmF32.toFixed(0)} GFLOP/s, read ${p.ceilings.bwRead.toFixed(1)} GB/s, ` +
      `gemvF16 ${p.ceilings.bwGemvF16?.toFixed(1)} GB/s, dispatch ${p.ceilings.dispatchUs.toFixed(2)} µs, sync ${p.ceilings.syncUs.toFixed(0)} µs, thermal drop ${(p.thermal.dropPct * 100).toFixed(1)}%`,
  );
  // Let the GPU cool between runs so each run starts from a similar state.
  await page.waitForTimeout(20_000);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ browser: `${channel} ${version}`, headless, date: new Date().toISOString(), profiles }, null, 1));
console.log(`saved ${profiles.length} profiles to ${out}`);
await browser.close();
