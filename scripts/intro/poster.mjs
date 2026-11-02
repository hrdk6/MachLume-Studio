/**
 * Writes the film's first frame as a WebP, shown while the film itself loads.
 *
 *   node scripts/intro/poster.mjs <frame.png> public/intro/poster.webp
 */
import { chromium } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";

const [src, out] = process.argv.slice(2);
if (!src || !out) throw new Error("usage: node scripts/intro/poster.mjs <frame.png> <out.webp>");

const browser = await chromium.launch();
const page = await browser.newPage();
const data = await page.evaluate(async (url) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.getContext("2d").drawImage(img, 0, 0);
  return canvas.toDataURL("image/webp", 0.92).split(",")[1];
}, `data:image/png;base64,${readFileSync(src).toString("base64")}`);
writeFileSync(out, Buffer.from(data, "base64"));
await browser.close();
