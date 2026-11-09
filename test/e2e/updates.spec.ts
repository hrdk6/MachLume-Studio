import { expect, test, type Page } from "@playwright/test";
import { mockNative, SCENARIOS, type UpdateAnswer } from "./desktop-fixtures";

/**
 * The update check in the window, against a feed the test controls: the updater plugin's answers, as
 * the app receives them. The real check, download, signature check and installer ran against a local
 * feed on the development PC (PLAN.md, 2026-11-09 status notes).
 */
const UPDATE: UpdateAnswer = {
  rid: 7,
  currentVersion: "0.3.0",
  version: "0.4.0",
  date: "2026-11-20T10:00:00Z",
  body: "## New\n- **Updates in the app.** Check on the About screen.",
  rawJson: {},
};

/** The updater commands the window has called, in order. */
const asked = (page: Page) => page.evaluate(() => (window as unknown as { mockInvoked: string[] }).mockInvoked.filter((c) => c.startsWith("plugin:updater")));

/** Stored state as if the app had last asked `agoMs` ago, so a test decides when the daily check runs. */
const lastChecked = (page: Page, agoMs: number, updateCheck = true) =>
  page.addInitScript(
    ([ago, on]) => localStorage.setItem("machlume-studio:v1", JSON.stringify({ v: 1, settings: { updateCheck: on }, updateCheckedMs: Date.now() - ago })),
    [agoMs, updateCheck] as const,
  );

test.describe("updates", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "the desktop app's WebView2 is Chromium");

  test("a check shows the new version and its notes, and downloads only on a second click", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS[0]!, { update: UPDATE });
    await lastChecked(page, 60_000);
    await page.goto("/#/about?focus=updates");
    const panel = page.locator("#updates");
    await expect(panel).toBeInViewport();
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await expect(panel.getByRole("heading", { name: "MachLume Studio 0.4.0 is out" })).toBeVisible();
    await expect(panel.locator(".release-notes")).toHaveText("New\n• Updates in the app. Check on the About screen.");
    // The top bar offers it on every screen from now on.
    await expect(page.getByRole("link", { name: /0\.4\.0 is out/ })).toBeVisible();
    expect(await asked(page)).toEqual(["plugin:updater|check"]);

    await panel.getByRole("button", { name: "Download and install 0.4.0" }).click();
    await expect(panel).toContainText("Checking the signature and starting the installer");
    expect(await asked(page)).toEqual(["plugin:updater|check", "plugin:updater|download_and_install"]);
  });

  test("with no newer version, the check says so", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS[0]!);
    await lastChecked(page, 60_000);
    await page.goto("/#/about");
    await page.locator("#updates").getByRole("button", { name: "Check for updates" }).click();
    await expect(page.locator("#updates")).toContainText(/\d+\.\d+\.\d+ is the newest version\. Checked /);
    await expect(page.locator(".update-key")).toHaveCount(0);
  });

  test("the daily check asks once soon after start, and what it finds opens the Updates panel", async ({ page }) => {
    // Both widths: the key must fit the narrowest window's top bar too.
    await mockNative(page, SCENARIOS[0]!, { update: UPDATE });
    await page.goto("/");
    const key = page.getByRole("link", { name: /0\.4\.0 is out/ });
    await expect(key).toBeVisible({ timeout: 10_000 });
    expect(await asked(page)).toEqual(["plugin:updater|check"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await key.click();
    await expect(page).toHaveURL(/#\/about\?focus=updates$/);
    await expect(page.locator("#updates")).toBeInViewport();
  });

  test("the daily check asks nothing when it is off, or when the app asked less than a day ago", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS[0]!, { update: UPDATE });
    await lastChecked(page, 23 * 3_600_000);
    await page.goto("/");
    await page.waitForTimeout(6_500);
    expect(await asked(page)).toEqual([]);

    const off = await page.context().newPage();
    await mockNative(off, SCENARIOS[0]!, { update: UPDATE });
    await lastChecked(off, 30 * 86_400_000, false);
    await off.goto("/#/about");
    await off.waitForTimeout(6_500);
    expect(await asked(off)).toEqual([]);
    await expect(off.locator("#updates").getByRole("checkbox", { name: "Check once a day" })).not.toBeChecked();
  });
});
