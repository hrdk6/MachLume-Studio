// Renders public/icons/icon.svg to the PNG sizes the manifest needs.
// Usage: node scripts/make-icons.mjs  (uses an installed Chrome or Edge through Playwright)
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const svg = readFileSync(new URL("../public/icons/icon.svg", import.meta.url), "utf8");
const channel = process.env.PW_CHANNEL || "msedge";
const browser = await chromium.launch({ channel });
const page = await browser.newPage();

async function render(size, out, maskable = false) {
  await page.setViewportSize({ width: size, height: size });
  // Maskable icons need the motif inside the central 80% safe zone, on a full-bleed background.
  const inner = maskable ? `<div style="width:${size}px;height:${size}px;background:#000000;display:grid;place-items:center">
      <div style="width:${size * 0.8}px;height:${size * 0.8}px">${svg.replace("<svg ", '<svg width="100%" height="100%" ')}</div></div>`
    : svg.replace("<svg ", `<svg width="${size}" height="${size}" `);
  await page.setContent(`<html><body style="margin:0;background:transparent">${inner}</body></html>`);
  await page.screenshot({ path: fileURLToPath(new URL(`../public/icons/${out}`, import.meta.url)), omitBackground: !maskable });
}

await render(192, "icon-192.png");
await render(512, "icon-512.png");
await render(512, "icon-maskable-512.png", true);
// The desktop app's icons come from this one: npx tauri icon public/icons/icon-1024.png
await render(1024, "icon-1024.png");
await browser.close();
console.log("icons written");
