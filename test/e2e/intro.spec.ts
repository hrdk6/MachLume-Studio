import { expect, test } from "@playwright/test";

const KEY = "machlume-studio:intro";

test("a first visit opens on the intro, and the first click goes to the app", async ({ page }) => {
  await page.goto("/");
  const enter = page.getByRole("button", { name: "Enter MachLume Studio" });
  await expect(enter).toBeVisible();
  // The app waits behind it, out of reach of the keyboard.
  await expect(page.locator(".shell")).toHaveJSProperty("inert", true);
  await enter.click();
  await expect(page.locator(".intro")).toHaveCount(0, { timeout: 5000 });
  await expect(page.getByRole("navigation", { name: "Steps" })).toBeVisible();
  await expect(page.locator(".shell")).toHaveJSProperty("inert", false);
  expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBe("seen");
});

test("the intro does not come back", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Enter MachLume Studio" }).click();
  await expect(page.locator(".intro")).toHaveCount(0, { timeout: 5000 });
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator(".intro")).toHaveCount(0);
});

test("Escape skips the intro", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Enter MachLume Studio" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".intro")).toHaveCount(0, { timeout: 5000 });
});

test("reduced motion gets the logo, still", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.locator(".intro[data-phase=logo]")).toBeVisible();
  await expect(page.locator(".intro video")).toHaveCount(0);
  await page.getByRole("button", { name: "Enter MachLume Studio" }).click();
  await expect(page.locator(".intro")).toHaveCount(0, { timeout: 5000 });
});

test("a demo link goes straight to the demo", async ({ page }) => {
  await page.goto("/#/demo");
  await expect(page.locator(".intro")).toHaveCount(0);
});

test("the intro can be played again from the command palette", async ({ page }) => {
  await page.addInitScript((k) => localStorage.setItem(k, "seen"), KEY);
  await page.goto("/");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").or(page.getByRole("textbox")).first().fill("intro");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Enter MachLume Studio" })).toBeVisible();
});
