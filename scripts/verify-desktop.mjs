// Runs Measure (once) and then Verify for the given models in a local Chrome via Playwright, and
// saves the resulting profile and verified runs as evidence. A persistent profile directory keeps
// downloaded model weights between invocations.
// Usage:
//   npm run build && npm run preview &
//   node scripts/verify-desktop.mjs --models smollm2-360m,qwen2.5-0.5b --out docs/evidence/verify-desktop.json
//   node scripts/verify-desktop.mjs --backend cpu --engine firefox --models smollm2-135m --out docs/evidence/verify-cpu-firefox.json
import { chromium, firefox, webkit } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const models = arg("models", "smollm2-360m").split(",");
const out = arg("out", "docs/evidence/verify-desktop.json");
const url = arg("url", "http://localhost:4173");
const backend = arg("backend", "webgpu");
const engine = arg("engine", "chromium");
const channel = arg("channel", engine === "chromium" ? "chrome" : undefined);
const profileDir = arg("profile-dir", join(tmpdir(), `machlume-studio-pw-${engine}`));
const buckets = arg("buckets", "all");
const quant = arg("quant", "");

const types = { chromium, firefox, webkit };
const ctx = await types[engine].launchPersistentContext(profileDir, { channel, headless: true, args: engine === "chromium" ? ["--enable-unsafe-webgpu"] : [] });
const page = ctx.pages()[0] ?? (await ctx.newPage());
// --safari-like: hide JSPI and 64-bit WebAssembly memory, which Safari 26 lacks, so the CPU engine takes
// the compatibility build Safari users get (Playwright's WebKit on Windows reports both features).
if (process.argv.includes("--safari-like"))
  await ctx.addInitScript(() => {
    Object.defineProperty(WebAssembly, "Suspending", { value: undefined, configurable: true });
    const Memory = WebAssembly.Memory;
    WebAssembly.Memory = function (d) {
      if (d && d.address === "i64") throw new TypeError("Memory64 unsupported");
      return new Memory(d);
    };
    WebAssembly.Memory.prototype = Memory.prototype;
  });
page.on("console", (m) => {
  if (m.type() === "error") console.error("[page]", m.text());
});
const state = () => page.evaluate(() => JSON.parse(localStorage.getItem("machlume-studio:v1") || "{}"));

// 1. Measure once (fresh ceilings for this browser).
await page.addInitScript(() => localStorage.setItem("machlume-studio:intro", "seen"));
await page.goto(`${url}/#/measure`);
await page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ }).waitFor();
// Start from an empty run list so the evidence file holds only this invocation's runs
// (downloaded model weights stay cached in the profile).
await page.evaluate(() => {
  const s = JSON.parse(localStorage.getItem("machlume-studio:v1") || "null");
  if (s) localStorage.setItem("machlume-studio:v1", JSON.stringify({ ...s, runs: [], profiles: [], activeProfileId: null }));
});
await page.reload();
await page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ }).waitFor();
const before = (await state()).profiles?.[0]?.id ?? null;
if (backend === "cpu") await page.getByRole("button", { name: "CPU (WebAssembly)" }).click();
await page.getByRole("button", { name: /^Measure the (GPU|CPU)/ }).click();
await page.waitForFunction((prev) => (JSON.parse(localStorage.getItem("machlume-studio:v1") || "{}").profiles?.[0]?.id ?? null) !== prev, before, { timeout: 300_000 });
const profile = (await state()).profiles[0];
const c = profile.ceilings;
console.log(
  backend === "cpu"
    ? `measured CPU (${c.threads} threads): dot q4 ${c.dotQ4?.toFixed(0)} GFLOP/s, gemv q4 ${c.bwGemvQ4?.toFixed(1)} GB/s, read ${c.bwRead.toFixed(1)} GB/s`
    : `measured: gemm ${c.gemmF16?.toFixed(0) ?? c.gemmF32.toFixed(0)} GFLOP/s, gemv ${c.bwGemvF32.toFixed(1)} GB/s, sync ${c.syncUs} µs`,
);

// 2. Verify each model.
for (const id of models) {
  await page.goto(`${url}/#/verify`);
  await page.locator("#vmodel").selectOption(id);
  if (quant) await page.locator("#vquant").selectOption(quant);
  if (buckets === "all") {
    for (const box of await page.locator('fieldset input[type="checkbox"]').all()) if (!(await box.isChecked()) && (await box.isEnabled())) await box.check();
  }
  const n = (await state()).runs?.length ?? 0;
  await page.getByRole("button", { name: /^Run \d prompt/ }).click();
  const confirm = page.getByRole("button", { name: "Download and run" });
  if (await confirm.isVisible().catch(() => false)) await confirm.click();
  const t0 = Date.now();
  const result = await Promise.race([
    page.waitForFunction((k) => (JSON.parse(localStorage.getItem("machlume-studio:v1") || "{}").runs?.length ?? 0) > k, n, { timeout: 900_000 }).then(() => "ok"),
    page.getByText(/Run failed|Run stopped/).waitFor({ timeout: 900_000 }).then(() => "failed"),
  ]);
  if (result !== "ok") {
    console.error(`${id}: ${result}\n${(await page.locator("main").innerText()).slice(0, 1500)}`);
    continue;
  }
  const runs = (await state()).runs.slice(0, (await state()).runs.length - n);
  for (const r of runs)
    console.log(
      `${r.engineModelId} P=${r.promptTokens}: TTFT ${(r.ttft.median * 1e3).toFixed(1)} ms (pred ${(r.predicted.ttftS * 1e3).toFixed(1)}), ` +
        `decode ${r.decodeTps.median.toFixed(1)} tok/s (pred ${r.predicted.decodeTps.toFixed(1)}), per token: ${r.dispatch?.perDecodeToken.dispatches.toFixed(0)} dispatches, ` +
        `${r.dispatch?.perDecodeToken.submits.toFixed(1)} submits, wait ${r.dispatch?.perDecodeToken.waitMs.toFixed(2)} ms  [${((Date.now() - t0) / 1e3).toFixed(0)} s]`,
    );
  for (const r of runs)
    if (r.kernels)
      console.log(
        `  GPU per token: busy ${(r.kernels.busyUs / 1e3).toFixed(2)} ms, span ${(r.kernels.spanUs / 1e3).toFixed(2)} ms; ` +
          r.kernels.categories.map((c) => `${c.category} ${(c.usPerToken / 1e3).toFixed(2)} ms/${c.passesPerToken.toFixed(0)}`).join(', '),
        `
  top: ${r.kernels.top.slice(0, 5).map((k) => `${k.name} ${(k.usPerToken / 1e3).toFixed(2)}ms x${k.passesPerToken.toFixed(0)}`).join('; ')}`,
      );
}

const final = await state();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ browser: `${engine} ${ctx.browser()?.version() ?? ""}`, backend, date: new Date().toISOString(), profile: final.profiles[0], runs: final.runs }, null, 1));
console.log(`saved ${final.runs.length} runs to ${out}`);
await ctx.close();
