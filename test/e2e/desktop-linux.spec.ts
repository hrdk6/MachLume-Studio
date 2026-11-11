import { expect, test, type Page } from "@playwright/test";
import { LINUX, mockNative, type UpdateAnswer } from "./desktop-fixtures";

/**
 * The desktop screens on a Linux PC, as the native side reports it there (desktop-fixtures.ts, LINUX):
 * PCI addresses as adapter keys, the kernel's GPU engines, package power unavailable because RAPL is
 * root-only, and updates by installation type. In the app these screens run in WebKitGTK; here they run
 * in Chromium against the same native answers.
 */

/** Words that belong to the Windows build and must not appear on a Linux PC's screens. */
const WINDOWS_WORDS = /\b(Windows|WebView2|DXCore|Device Manager|Task Manager|LOCALAPPDATA|SmartScreen)\b/;

const text = (page: Page) => page.locator("main").innerText();

const UPDATE: UpdateAnswer = { rid: 9, currentVersion: "0.3.0", version: "0.4.0", date: "2026-11-20T10:00:00Z", body: "Linux support.", rawJson: {} };

test.describe("Linux", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "the screens are checked in Chromium; the app runs them in WebKitGTK");

  test("the live screens show Linux's devices, keys and reasons, and nothing of Windows", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, LINUX);

    await page.goto("/#/");
    await expect(page.getByRole("heading", { name: "This PC, live" })).toBeVisible();
    await expect(page.locator("main")).toContainText("Ubuntu 24.04.1 LTS");
    // Package power is root-only on Linux: the Overview says why, and the top bar does not show an empty cell.
    await expect(page.locator("main")).toContainText("CVE-2020-8694");
    await expect(page.locator(".ticker")).toContainText("CPU");
    await expect(page.locator(".ticker")).not.toContainText("Power");
    // Both GPUs appear, keyed by their PCI addresses.
    for (const name of ["Intel Arc Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"]) await expect(page.locator("main")).toContainText(name);
    expect(await text(page)).not.toMatch(WINDOWS_WORDS);

    await page.goto("/#/hardware");
    await expect(page.getByRole("heading", { name: "Hardware" })).toBeVisible();
    await expect(page.locator("main")).toContainText("PCI 0000:00:02.0");
    await expect(page.locator("main")).toContainText("driver i915");
    await expect(page.locator("main")).toContainText("Linux");
    // The NPU, found through /sys/class/accel, with its Linux runtime checks and no DirectML.
    await expect(page.locator("main")).toContainText("Intel AI Boost");
    await expect(page.locator("main")).toContainText("PCI 0000:00:0b.0");
    await expect(page.locator("main")).not.toContainText("DirectML");
    expect(await text(page)).not.toMatch(WINDOWS_WORDS);

    await page.goto("/#/monitor");
    await expect(page.getByText("Processor power (RAPL)", { exact: true })).toBeVisible();
    await expect(page.locator("main")).toContainText("CVE-2020-8694");
    expect(await text(page)).not.toMatch(WINDOWS_WORDS);

    await page.goto("/#/about");
    await expect(page.locator("main")).toContainText("~/.local/share/app.machlumestudio.desktop/logs/crash.log");
    expect(await text(page)).not.toMatch(WINDOWS_WORDS);
  });

  test("an AppImage installs a new version in place, then restarts to finish", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, LINUX, { update: UPDATE });
    await page.goto("/#/about?focus=updates");
    const panel = page.locator("#updates");
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await expect(panel.getByRole("heading", { name: "MachLume Studio 0.4.0 is out" })).toBeVisible();
    await expect(panel).toContainText("The new AppImage replaces this one");
    await panel.getByRole("button", { name: "Download and install 0.4.0" }).click();
    await expect(panel.getByRole("button", { name: "Restart to finish" })).toBeVisible();
    await panel.getByRole("button", { name: "Restart to finish" }).click();
    const invoked = await page.evaluate(() => (window as unknown as { mockInvoked: string[] }).mockInvoked);
    expect(invoked).toContain("plugin:updater|download_and_install");
    expect(invoked).toContain("restart_app");
  });

  test("a .deb installation is shown the release page and the command, and installs nothing itself", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, { ...LINUX, bundle: "deb" }, { update: UPDATE });
    await page.goto("/#/about?focus=updates");
    const panel = page.locator("#updates");
    await panel.getByRole("button", { name: "Check for updates" }).click();
    await expect(panel.getByRole("heading", { name: "MachLume Studio 0.4.0 is out" })).toBeVisible();
    await expect(panel).toContainText("sudo apt install ./machlume-studio_0.4.0_amd64.deb");
    await expect(panel.getByRole("link", { name: "release page" })).toHaveAttribute("href", "https://github.com/hrdk6/MachLume-Studio-releases/releases/tag/desktop-v0.4.0");
    await expect(panel.getByRole("button", { name: /Download and install/ })).toHaveCount(0);
    const invoked = await page.evaluate(() => (window as unknown as { mockInvoked: string[] }).mockInvoked);
    expect(invoked).not.toContain("plugin:updater|download_and_install");
  });
});
