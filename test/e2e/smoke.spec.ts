import { expect, test, type Page } from "@playwright/test";
import { mockNative, SCENARIOS } from "./desktop-fixtures";

/**
 * The app shell and every screen, with the native side replaced by a fixture PC. These tests are about
 * the window: the intro in front of it has its own, in intro.spec.ts, and each screen's readings have
 * theirs in desktop-parts.spec.ts and desktop-reading.spec.ts.
 */
const ROUTES = ["/", "/#/hardware", "/#/monitor", "/#/models", "/#/profiler", "/#/measure", "/#/predict", "/#/verify", "/#/recommend", "/#/about"];

/** Collects page errors and console errors, so a test can assert the page stayed clean. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    // The mock answers only the commands the screens need on load; an unanswered one is its own error.
    if (m.type() === "error" && !/is not available in this test|Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  return errors;
}

test.beforeEach(async ({ page }) => {
  await mockNative(page, SCENARIOS[0]!);
});

test("the shell lists every screen, and each opens without an error", async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("This PC, live");
  const nav = page.getByRole("navigation", { name: "Screens" });
  await expect(nav).toBeVisible();
  // WebGPU state resolves to one of the two explicit states, never stays "checking".
  await expect(page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ })).toBeVisible();
  for (const name of ["Hardware", "Live monitor", "Your models", "AI profiler", "Measure", "Predict", "Verify", "Recommend"]) {
    await nav.getByRole("link", { name: new RegExp(name) }).click();
    await expect(page.locator("main h1")).toBeVisible();
  }
  expect(errors, errors.join("\n")).toEqual([]);
});

test("no horizontal scroll at the narrowest window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const route of ROUTES) {
    await page.goto(route);
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `horizontal overflow on ${route}`).toBeLessThanOrEqual(0);
  }
});

test("the window is cross-origin isolated (the CPU engine needs it for threads)", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
});

test("the CPU benchmarks run to completion and feed Predict and Recommend", async ({ page }) => {
  test.setTimeout(180_000);
  const errors = trackErrors(page);
  await page.goto("/");
  // Short settings keep the test quick; the measurement itself is the real one.
  await page.evaluate(() => {
    const s = JSON.parse(localStorage.getItem("machlume-studio:v1") ?? "null") ?? { v: 1, profiles: [], activeProfileId: null, runs: [], inFlightRun: null };
    s.settings = { theme: "system", ramGB: null, benchReps: 3, benchBudgetS: 20 };
    localStorage.setItem("machlume-studio:v1", JSON.stringify(s));
  });
  await page.goto("/#/measure");
  await page.getByRole("button", { name: "CPU (WebAssembly)" }).click();
  await page.getByRole("button", { name: /^Measure the CPU/ }).click();
  await expect(page.getByText("Saved as this device's profile")).toBeVisible({ timeout: 150_000 });
  await expect(page.getByRole("heading", { name: /CPU ceilings measured on this device/ })).toBeVisible();
  // Every kernel passed its check against the JavaScript reference.
  await expect(page.getByText(/FAILED/)).toHaveCount(0);

  await page.goto("/#/predict");
  await expect(page.getByRole("button", { name: "4-bit (llama.cpp Q4_0)" })).toBeVisible();
  await expect(page.locator(".readout").filter({ hasText: "Decode speed" })).toBeVisible();

  await page.goto("/#/recommend");
  await expect(page.getByText(/Q4_0|Q8_0/).first()).toBeVisible();
  expect(errors, errors.join("\n")).toEqual([]);
});

test("a screen error is contained and offers recovery", async ({ page }) => {
  await page.goto("/");
  // A corrupted saved profile must not take the whole app down.
  await page.evaluate(() => {
    localStorage.setItem(
      "machlume-studio:v1",
      JSON.stringify({ v: 1, profiles: [{ id: "x", source: "measured", label: "broken" }], activeProfileId: "x", runs: [], settings: {}, inFlightRun: null }),
    );
  });
  await page.goto("/#/predict");
  const nav = page.getByRole("navigation", { name: "Screens" });
  await expect(nav).toBeVisible();
  const boundary = page.getByRole("alert").filter({ hasText: "stopped with an error" });
  if (await boundary.count()) await expect(boundary.getByRole("button", { name: "Reload the page" })).toBeVisible();
  await nav.getByRole("link", { name: /Verify/ }).click();
  await expect(page.locator("main h1")).toBeVisible();
});
