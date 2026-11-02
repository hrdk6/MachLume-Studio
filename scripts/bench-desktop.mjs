// Runs the Measure screen N times in a real browser (Playwright) and saves the resulting profiles as
// evidence. Usage:
//   npm run build && npm run preview &   (serves http://localhost:4173)
//   node scripts/bench-desktop.mjs --runs 3 --channel chrome --out docs/evidence/measure-desktop.json
//   node scripts/bench-desktop.mjs --backend cpu --engine firefox --out docs/evidence/measure-cpu-firefox.json
import { chromium, firefox, webkit } from "@playwright/test";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const runs = Number(arg("runs", "3"));
const backend = arg("backend", "webgpu");
const engine = arg("engine", "chromium");
const channel = arg("channel", engine === "chromium" ? "chrome" : undefined);
const out = arg("out", `docs/evidence/measure-${backend}-desktop.json`);
const url = arg("url", "http://localhost:4173");
const headless = arg("headless", "true") === "true";
const cooldownMs = Number(arg("cooldown", "20000"));

const types = { chromium, firefox, webkit };
const browser = await types[engine].launch({
  channel,
  headless,
  args: engine === "chromium" ? ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] : [],
});
const page = await browser.newPage();
const version = browser.version();
await page.addInitScript(() => localStorage.setItem("machlume-studio:intro", "seen"));
await page.goto(`${url}/#/measure`);
if (backend === "webgpu") {
  await page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ }).waitFor();
  const gpuState = await page.getByRole("status").filter({ hasText: /WebGPU/ }).textContent();
  if (!/ready/.test(gpuState ?? "")) {
    console.error(`WebGPU not available in ${engine} ${version} (${headless ? "headless" : "headed"}): ${gpuState}`);
    await browser.close();
    process.exit(2);
  }
} else {
  const cpu = page.getByRole("button", { name: "CPU (WebAssembly)" });
  await cpu.waitFor();
  if (await cpu.isDisabled()) {
    console.error(`WebAssembly SIMD not available in ${engine} ${version}`);
    await browser.close();
    process.exit(2);
  }
  await cpu.click();
}
const env = await page.evaluate(() => ({ isolated: crossOriginIsolated, cores: navigator.hardwareConcurrency, ua: navigator.userAgent }));
console.log(`${engine} ${version}: cross-origin isolated ${env.isolated}, ${env.cores} logical cores`);
const profiles = [];
for (let i = 0; i < runs; i++) {
  const before = await page.evaluate(() => JSON.parse(localStorage.getItem("machlume-studio:v1") || "{}").profiles?.[0]?.id ?? null);
  await page.getByRole("button", { name: /^Measure the (GPU|CPU)/ }).click();
  // Wait until a new profile is stored, or the run reports a problem.
  const outcome = await Promise.race([
    page.waitForFunction((prev) => (JSON.parse(localStorage.getItem("machlume-studio:v1") || "{}").profiles?.[0]?.id ?? null) !== prev, before, { timeout: 300_000 }).then(() => "ok"),
    page.getByText(/Benchmark stopped|Incomplete measurement/).waitFor({ timeout: 300_000 }).then(() => "failed"),
  ]).catch((e) => `timeout: ${e.message}`);
  if (outcome !== "ok") {
    console.error(`run ${i + 1} ${outcome}\n${(await page.locator("main").innerText()).slice(0, 2000)}`);
    break;
  }
  const p = await page.evaluate(() => JSON.parse(localStorage.getItem("machlume-studio:v1")).profiles[0]);
  profiles.push(p);
  const c = p.ceilings;
  const f = (x, d = 1) => (x === undefined ? "n/a" : x.toFixed(d));
  console.log(
    backend === "cpu"
      ? `run ${i + 1}: ${(p.totalMs / 1e3).toFixed(1)} s, ${c.threads} threads, peak ${f(c.peakF32, 0)} GFLOP/s, dot f32/q8/q4 ${f(c.gemmF32, 0)}/${f(c.dotQ8, 0)}/${f(c.dotQ4, 0)} GFLOP/s, ` +
          `read ${f(c.bwRead)} GB/s, gemv f32/q8/q4 ${f(c.bwGemvF32)}/${f(c.bwGemvQ8)}/${f(c.bwGemvQ4)} GB/s, thermal drop ${(p.thermal.dropPct * 100).toFixed(1)}%`
      : `run ${i + 1}: ${(p.totalMs / 1e3).toFixed(1)} s, gemmF32 ${f(c.gemmF32, 0)} GFLOP/s, read ${f(c.bwRead)} GB/s, ` +
          `gemvF16 ${f(c.bwGemvF16)} GB/s, dispatch ${f(c.dispatchUs, 2)} µs, sync ${f(c.syncUs, 0)} µs, thermal drop ${(p.thermal.dropPct * 100).toFixed(1)}%`,
  );
  // Let the device cool between runs so each run starts from a similar state.
  if (i < runs - 1) await page.waitForTimeout(cooldownMs);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ browser: `${engine} ${version}`, backend, headless, crossOriginIsolated: env.isolated, date: new Date().toISOString(), profiles }, null, 1));
console.log(`saved ${profiles.length} profiles to ${out}`);
await browser.close();
