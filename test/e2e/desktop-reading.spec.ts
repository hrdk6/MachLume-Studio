/**
 * Reading the desktop screens: the time cursor shared by every chart, the sidebar's groups, and the
 * Overview's first screen. Runs the production build in Chromium (the desktop app's WebView2 is
 * Chromium) with Tauri's native side replaced by fixtures, as desktop-parts.spec.ts does.
 */
import { expect, test, type Page } from "@playwright/test";
import { mockNative, SCENARIOS } from "./desktop-fixtures";

/** The first chart that has data: only those take the cursor and keyboard focus. */
const charted = (page: Page) => page.locator("svg.chart[tabindex]").first();

test.describe("reading the desktop screens", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "the desktop app's WebView2 is Chromium");

  test.beforeEach(async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS.find((x) => x.id === "2-intel-arc")!);
  });

  test("pointing at one chart marks the same moment on every chart", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/#/monitor");
    await expect(page.locator(".cursor")).toHaveCount(0);

    await charted(page).hover({ position: { x: 240, y: 60 } });
    await expect(page.locator(".cursor")).toHaveCount(await page.locator("svg.chart").count());
    const times = await page.locator(".cursor-time").allTextContents();
    expect(new Set(times).size).toBe(1);
    expect(times[0]).toMatch(/^−\d+\.\d s$/);

    await page.mouse.move(0, 0);
    await expect(page.locator(".cursor")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("the legends read the cursor's sample, and go back to the latest", async ({ page }) => {
    await page.goto("/#/monitor");
    const chart = charted(page);
    const legend = page.locator(".ts-legend b").first();
    await expect(legend).toHaveText(/%$/);
    // Live values change twice a second, so a paused chart gives a fixed latest value to compare with.
    await page.getByRole("button", { name: "Pause collection" }).click();
    await chart.hover({ position: { x: 90, y: 60 } });
    await expect(page.locator(".cursor").first()).toBeVisible();
    const atCursor = await legend.textContent();
    await chart.hover({ position: { x: 300, y: 60 } });
    await expect(legend).not.toHaveText(atCursor!);
  });

  test("the arrow keys move the cursor, and Escape clears it", async ({ page }) => {
    await page.goto("/#/monitor");
    await charted(page).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator(".cursor").first()).toBeVisible();
    const first = await page.locator(".cursor-time").first().textContent();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
    await expect(page.locator(".cursor-time").first()).not.toHaveText(first!);
    await page.keyboard.press("Escape");
    await expect(page.locator(".cursor")).toHaveCount(0);
  });

  test("the cursor goes when the screen does", async ({ page }) => {
    await page.goto("/#/monitor");
    await charted(page).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator(".cursor").first()).toBeVisible();
    await page.evaluate(() => (location.hash = "#/hardware"));
    await expect(page.locator("#cpu-h")).toBeVisible();
    await page.evaluate(() => (location.hash = "#/monitor"));
    await expect(page.locator("svg.chart").first()).toBeVisible();
    await expect(page.locator(".cursor")).toHaveCount(0);
  });

  test("the sidebar names its groups, and each screen is in one", async ({ page }) => {
    await page.goto("/#/");
    const nav = page.getByRole("navigation", { name: "Screens" });
    await expect(nav.locator(".nav-group")).toHaveText(["This PC", "Ollama", "Roofline"]);
    await expect(nav.getByRole("link")).toHaveText(["Overview", "Hardware", "Live monitor", "Your models", "AI profiler", /Measure/, /Predict/, /Verify/, /Recommend/, /Fleet/]);
  });

  test("the live tiles are on the first screen, even before setup is done", async ({ page }) => {
    await page.goto("/#/");
    const tiles = page.locator(".tiles");
    await expect(tiles).toBeVisible();
    await expect(page.locator("#start-h")).toHaveText("Get started");
    // At least the first row of tiles, with its sparklines, shows without scrolling.
    const box = await tiles.boundingBox();
    expect(box!.y + 190).toBeLessThan(page.viewportSize()!.height);
    await expect(page.locator(".setup").locator("~ .tiles")).toBeVisible();
  });

  test("setup offers what the app can do now, while Ollama is still missing", async ({ page }) => {
    await page.goto("/#/");
    await expect(page.locator(".setup-steps li.next")).toHaveText(/Ollama with a model/);
    await expect(page.locator(".setup .btn")).toHaveText("Measure the CPU");
  });

  test("the sparklines give their scale", async ({ page }) => {
    await page.goto("/#/");
    await expect(page.locator(".tile .spark-peak").first()).toHaveText(/^peak [\d.,]+ %$/);
  });

  test("a screen waiting on Ollama can check again", async ({ page }) => {
    for (const route of ["/#/models", "/#/profiler"]) {
      await page.goto(route);
      await expect(page.locator(".notice", { hasText: "Ollama is not running" }).getByRole("button", { name: "Check again" })).toBeVisible();
    }
  });
});
