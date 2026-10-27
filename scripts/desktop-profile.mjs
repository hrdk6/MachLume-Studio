// Runs the AI profiler in the running desktop app (see scripts/desktop-smoke.mjs for how to start it
// with a debug port), saves the session, and writes it out as an evidence file.
//   node scripts/desktop-profile.mjs --port 9347 --model llama3:latest --bucket 128 --gen 64 --out docs/evidence/desktop-ollama-llama3.json
// --threads N runs llama.cpp on N threads (Ollama's num_thread); without it Ollama chooses.
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const port = arg("port", "9347");
const model = arg("model", "");
const bucket = arg("bucket", "128");
const gen = arg("gen", "64");
const cold = arg("cold", "true") === "true";
const threads = arg("threads", "");
const out = arg("out", "");
const shots = arg("shots", "");

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => /localhost:5173|tauri\.localhost/.test(p.url()));
if (!page) {
  console.error("MachLume Studio window not found on this debug port.");
  process.exit(2);
}
await page.evaluate(() => (location.hash = "#/profiler"));
await page.getByRole("heading", { name: "AI profiler" }).waitFor();
await page.locator("#pmodel").waitFor({ timeout: 20_000 });
if (model) await page.locator("#pmodel").selectOption(model);
await page.getByRole("group", { name: "Prompt length" }).getByRole("button", { name: new RegExp(`^≈${bucket}( tokens)?$`) }).click();
await page.getByRole("group", { name: "Tokens to generate" }).getByRole("button", { name: gen, exact: true }).click();
const box = page.getByLabel(/Cold start/);
if ((await box.isChecked()) !== cold) await box.click();
await page.locator("#pthreads").selectOption(threads);
const t0 = Date.now();
await page.getByRole("button", { name: "Run and record" }).click();
await page.getByRole("heading", { name: "What the measurements show" }).or(page.getByText("The run failed")).first().waitFor({ timeout: 900_000 });
console.log(`finished in ${((Date.now() - t0) / 1e3).toFixed(1)} s`);
const failed = await page.getByText("The run failed").count();
if (failed) {
  console.error(await page.locator("main").innerText());
  process.exit(1);
}
const tiles = await page.locator("#res-h ~ .tiles .tile").allInnerTexts();
console.log(tiles.map((t) => t.replace(/\s+/g, " ")).join("\n"));
const pred = await page.locator("table.pred-compare tbody tr").allInnerTexts();
if (pred.length) {
  console.log(`\nprediction (phase | pure | calibrated | this run):\n${pred.map((t) => "  " + t.replace(/\t/g, " | ").replace(/\s+\|/g, " |")).join("\n")}`);
  console.log(`  ${(await page.locator("#pred-h ~ p.small").nth(1).innerText()).replace(/\s+/g, " ")}`);
} else console.log("\nno prediction panel (measure the CPU natively first)");
const obs = await page.locator("section[aria-labelledby=obs-h] .notice").allInnerTexts();
console.log(`\nobservations:\n${obs.map((o) => "- " + o.replace(/\s+/g, " ")).join("\n")}`);
if (shots) {
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: `${shots}/profiler-result.png` });
  await page.locator("#tl-h").scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/profiler-timeline.png` });
  if (pred.length) {
    await page.locator("#pred-h").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/profiler-prediction.png` });
  }
}
await page.getByRole("button", { name: "Save this session" }).click();
await page.getByText(/Stored on this PC as/).waitFor();
const session = await page.evaluate(async () => {
  const inv = window.__TAURI_INTERNALS__.invoke;
  const list = await inv("sessions_list");
  return inv("session_load", { id: list[0].id });
});
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(session, null, 1));
  console.log(`saved ${out} (${session.result.samples.length} samples)`);
}
await browser.close().catch(() => {});
