// Full-page screenshots of every screen for visual review (and the README), at phone and desktop
// sizes, in light and dark. State is seeded from the real evidence files in docs/evidence (a measured
// profile and verified runs from the development laptop), so screens show real data.
// Usage: node scripts/screenshots.mjs --url http://localhost:5173 --out <dir> [--routes home,measure] [--themes light,dark]
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const url = arg("url", "http://localhost:5173");
const out = arg("out", "docs/screenshots");
const routes = arg("routes", "home,measure,predict,verify,recommend,fleet,demo").split(",");
const themes = arg("themes", "light,dark").split(",");
const sizes = arg("sizes", "phone,desktop").split(",");
const wait = Number(arg("wait", "2600"));
mkdirSync(out, { recursive: true });

const ev = JSON.parse(readFileSync(new URL("../docs/evidence/verify-arc130t-chrome155.json", import.meta.url), "utf8"));
const state = {
  v: 1,
  profiles: [ev.profile],
  activeProfileId: ev.profile.id,
  runs: ev.runs,
  settings: { theme: "system", ramGB: null, benchReps: 7, benchBudgetS: 45 },
  submissions: [],
  inFlightRun: null,
};
const VIEW = {
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 },
};

const browser = await chromium.launch({ channel: arg("channel", "chrome"), headless: true, args: ["--enable-unsafe-webgpu"] });
for (const size of sizes)
  for (const theme of themes) {
    const ctx = await browser.newContext({ ...VIEW[size], colorScheme: theme });
    await ctx.addInitScript((s) => localStorage.setItem("machlume-studio:v1", JSON.stringify(s)), state);
    await ctx.addInitScript(() => localStorage.setItem("machlume-studio:intro", "seen"));
    const page = await ctx.newPage();
    for (const r of routes) {
      await page.goto(`${url}/#/${r === "home" ? "" : r}`);
      await page.waitForTimeout(wait);
      const scrolls = arg("scrolls", "");
      if (!scrolls) {
        const file = join(out, `${r}-${size}-${theme}.png`);
        await page.screenshot({ path: file, fullPage: true });
        console.log(file);
      } else
        for (const y of scrolls.split(",").map(Number)) {
          await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), y);
          await page.waitForTimeout(400);
          const file = join(out, `${r}-${size}-${theme}-at${y}.png`);
          await page.screenshot({ path: file });
          console.log(file);
        }
    }
    await ctx.close();
  }
await browser.close();
