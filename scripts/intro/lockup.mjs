/**
 * Rasterises the MachLume Studio lockup with the app's own type and mark, so the logo the liquid
 * forms is the real one: Archivo at the top bar's settings (.brand in src/styles.css) beside the
 * spider M (public/icons/mark.svg). Everything is laid out on a 1920 by 1080 frame and captured at
 * 4x, which keeps the mask in the film's own coordinates.
 *
 *   node scripts/intro/lockup.mjs <output dir>
 *
 * Writes lockup-all.png (white shapes on black) and lockup.json (the logo's box, in frame pixels).
 */
import { chromium } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2];
if (!out) throw new Error("usage: node scripts/intro/lockup.mjs <output dir>");
mkdirSync(out, { recursive: true });

const FRAME = { width: 1920, height: 1080 };
const SCALE = 4;
/** The wordmark's width, the mark's box, and where the lockup's centre sits, in frame pixels. */
const WORDMARK_W = 1040;
const MARK_BOX = 320;
const GAP = 8;
const CENTRE_Y = 190;

const font = readFileSync(new URL("../../public/fonts/archivo-var.woff2", import.meta.url)).toString("base64");
const mark = readFileSync(new URL("../../public/icons/mark.svg", import.meta.url), "utf8");

const page = `<!doctype html><html><head><style>
  @font-face { font-family: "Archivo"; src: url(data:font/woff2;base64,${font}) format("woff2"); font-weight: 100 900; font-stretch: 62% 125%; }
  html, body { margin: 0; width: ${FRAME.width}px; height: ${FRAME.height}px; background: #000; overflow: hidden; }
  .lockup { position: absolute; left: 50%; top: ${CENTRE_Y}px; transform: translate(-50%, -50%); display: flex; align-items: center; gap: ${GAP}px; color: #fff; }
  .word { font-family: "Archivo"; font-weight: 800; font-stretch: 122%; letter-spacing: -0.02em; white-space: nowrap; line-height: 1; font-kerning: normal; text-rendering: geometricPrecision; -webkit-font-smoothing: antialiased; }
  /* The M, not the legs, sits level with the word: the legs hang above and below the line. */
  svg { display: block; width: ${MARK_BOX}px; height: ${MARK_BOX}px; margin: ${-MARK_BOX / 2}px ${(-MARK_BOX * 55) / 620}px; transform: translateY(${(MARK_BOX * 28) / 620}px); }
  </style></head><body><div class="lockup">
    ${mark}
    <div class="word" style="font-size:100px">MachLume Studio</div>
  </div></body></html>`;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: FRAME, deviceScaleFactor: SCALE });
const tab = await ctx.newPage();
await tab.setContent(page);
await tab.evaluate(() => document.fonts.load('800 100px "Archivo"').then(() => document.fonts.ready));
const size = await tab.evaluate((w) => {
  const word = document.querySelector(".word");
  const s = (100 * w) / word.getBoundingClientRect().width;
  word.style.fontSize = `${s}px`;
  return s;
}, WORDMARK_W);
const box = await tab.evaluate(() => {
  const b = document.querySelector(".lockup").getBoundingClientRect();
  return { x0: b.x, y0: b.y, x1: b.right, y1: b.bottom };
});
await tab.screenshot({ path: join(out, "lockup-all.png") });
writeFileSync(join(out, "lockup.json"), JSON.stringify({ frame: FRAME, scale: SCALE, fontSize: size, logo: box }, null, 2));
await browser.close();
console.log(JSON.stringify({ fontSize: size, logo: box }));
