import { expect, test } from "@playwright/test";

test("home loads with the roofline hero and step navigation", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("How fast will an LLM run");
  await expect(page.getByRole("navigation", { name: "Steps" })).toBeVisible();
  // WebGPU state resolves to one of the two explicit states, never stays "checking".
  await expect(page.getByRole("status").filter({ hasText: /WebGPU ready|No WebGPU/ })).toBeVisible();
  for (const name of ["Measure", "Predict", "Verify", "Recommend", "Fleet"]) {
    await page.getByRole("navigation", { name: "Steps" }).getByRole("link", { name }).click();
    await expect(page).toHaveURL(new RegExp(`#/${name.toLowerCase()}`));
  }
  expect(errors, errors.join("\n")).toEqual([]);
});

test("no horizontal scroll at phone width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
