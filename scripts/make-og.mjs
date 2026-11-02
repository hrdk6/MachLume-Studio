// Renders public/og.png (1200 x 630), the link-preview image, from the real home screen showing the
// development laptop's measured roofline (docs/evidence). Usage: node scripts/make-og.mjs --url http://localhost:4173
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const url = arg("url", "http://localhost:4173");
const evidence = JSON.parse(readFileSync(new URL("../docs/evidence/verify-arc130t-chrome155.json", import.meta.url), "utf8"));

const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1, colorScheme: "dark", reducedMotion: "reduce" });
await page.addInitScript(() => localStorage.setItem("machlume-studio:intro", "seen"));
await page.goto(url);
await page.evaluate((profile) => {
  const state = { v: 1, profiles: [profile], activeProfileId: profile.id, runs: [], settings: { theme: "dark", ramGB: null, benchReps: 7, benchBudgetS: 45 }, submissions: [], inFlightRun: null };
  localStorage.setItem("machlume-studio:v1", JSON.stringify(state));
}, evidence.profile);
await page.reload();
await page.locator(".hero-plot svg").first().waitFor();
await page.waitForTimeout(500);
await page.screenshot({ path: fileURLToPath(new URL("../public/og.png", import.meta.url)) });
await browser.close();
console.log("wrote public/og.png");
