/**
 * Each part of the PC on the desktop screens, for PCs other than the one running the tests. The
 * production build runs in Chromium (the desktop app's WebView2 is Chromium) with Tauri's native
 * side replaced by fixtures: each scenario is what hardware discovery and telemetry would report on
 * that PC, so the real Overview, Hardware and Live monitor render it. Every part shows its icon and
 * its exact name, and nothing else stands for it: no images, and nothing animated behind a reading.
 * PART_SHOTS=dir also saves a screenshot of every screen, for review.
 */
import { expect, test, type Page } from "@playwright/test";
import { mockNative, SCENARIOS } from "./desktop-fixtures";

const shots = process.env.PART_SHOTS;

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
}

/** The screen draws parts with the icon set alone. */
async function plainIcons(page: Page) {
  await expect(page.locator("main img, main canvas")).toHaveCount(0);
}

test.describe("hardware parts on the desktop screens", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "the desktop app's WebView2 is Chromium");

  for (const s of SCENARIOS) {
    test(`${s.id}: each part shows its icon and its exact name`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop-chromium", "one viewport is enough for the assertions");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await mockNative(page, s);
      const shownGpus = s.names.gpus.filter((_, i) => !s.gpus[i]!.software);
      const npus = s.names.npus ?? [];
      const realNpus = npus.filter((_, i) => (s.npus![i]!.kind ?? "npu") === "npu");

      // Overview: the sentence naming the parts, and the live tiles
      await page.goto("/#/");
      await expect(page.locator("main h1")).toHaveText("This PC, live");
      await expect(page.locator(".page-head .part").first()).toBeVisible();
      await settle(page);
      await expect(page.locator(".page-head .part .glyph")).toHaveCount(1 + shownGpus.length + realNpus.length);
      await expect(page.locator(".tiles .tile").first().locator(".tile-label")).toHaveText(s.cpuLabel);
      await expect(page.locator(".tiles .tile-label .glyph").first()).toBeVisible();
      await plainIcons(page);
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-overview.png` });

      // Hardware: the processor's section, every adapter, every NPU card
      await page.goto("/#/hardware");
      await expect(page.locator("#cpu-h")).toHaveText(s.names.cpu);
      await settle(page);
      await expect(page.locator("section[aria-labelledby=cpu-h] .hw-kind .glyph")).toHaveCount(1);
      await expect(page.locator("section[aria-labelledby=gpu-h] tbody .icon-cell .glyph")).toHaveCount(s.gpus.length);
      expect(await page.locator("section[aria-labelledby=gpu-h] tbody th[scope=row]").evaluateAll((ths) => ths.map((th) => th.firstChild?.textContent ?? ""))).toEqual(s.names.gpus);
      await expect(page.locator("section[aria-labelledby=gpu-h] .tile-label .glyph")).toHaveCount(shownGpus.length);
      await expect(page.locator("#npu .hw-kind .glyph")).toHaveCount(npus.length);
      await expect(page.locator("#npu h2")).toHaveText(npus.length ? npus : ["Neural processor (NPU)"]);
      await plainIcons(page);
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-hardware.png`, fullPage: true });

      // Live monitor: every chart caption carries the part's icon
      await page.goto("/#/monitor");
      await expect(page.locator("main h1")).toHaveText("Live monitor");
      await settle(page);
      await expect(page.locator(".charts-grid .caption-title")).toHaveCount(await page.locator(".charts-grid .caption-title .glyph").count());
      await plainIcons(page);
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-monitor.png` });

      expect(errors).toEqual([]);
    });
  }

  test("the notice on the Hardware screen names each maker, and only as text", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS.find((x) => x.id === "3-amd-nvidia")!);
    await page.goto("/#/hardware");
    await expect(page.locator("#cpu-h")).toBeVisible();
    const notice = page.locator("main p", { hasText: "not affiliated" });
    await expect(notice).toContainText("Advanced Micro Devices");
    await expect(notice).toContainText("NVIDIA Corporation");
    await expect(notice).not.toContainText("logo");
  });

  test("the desktop screens fit a narrow window too", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "sets its own viewport");
    await page.setViewportSize({ width: 560, height: 900 });
    await mockNative(page, SCENARIOS.find((x) => x.id === "8-several-gpus")!);
    for (const route of ["/#/", "/#/hardware"]) {
      await page.goto(route);
      await expect(page.locator("main h1")).toBeVisible();
      await settle(page);
      // nothing pushes the page wider than the window
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(560);
      if (shots) await page.screenshot({ path: `${shots}/narrow-${route.replace(/\W/g, "") || "overview"}.png`, fullPage: route !== "/#/" });
    }
  });
});
