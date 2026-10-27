/**
 * Hardware branding on the desktop screens, for PCs other than the one running the tests. The
 * production build runs in Chromium (the desktop app's WebView2 is Chromium) with Tauri's native
 * side replaced by fixtures: each scenario is what hardware discovery and telemetry would report on
 * that PC, so the real Overview, Hardware and Live monitor render it. Each part's mark says which
 * artwork it shows (data-logo) and how specific it is (data-level), or that it fell back to the glyph.
 * BRAND_SHOTS=dir also saves a screenshot of every screen, for review.
 */
import { expect, test, type Page } from "@playwright/test";
import { mockNative, SCENARIOS } from "./desktop-fixtures";

/** The artwork a mark shows: its logo key, or "glyph". */
async function marks(page: Page, selector: string): Promise<string[]> {
  return page.locator(selector).evaluateAll((els) => els.map((e) => (e.getAttribute("data-level") === "generic" ? "glyph" : (e.getAttribute("data-logo") ?? "?"))));
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  // every logo image decoded, so screenshots and sizes are final
  await page.evaluate(() => Promise.all([...document.images].map((i) => (i.complete ? null : i.decode().catch(() => null)))));
}

const shots = process.env.BRAND_SHOTS;

test.describe("hardware branding on the desktop screens", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "the desktop app's WebView2 is Chromium");

  for (const s of SCENARIOS) {
    test(`${s.id}: each part gets its own artwork, or the glyph`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop-chromium", "one viewport is enough for the assertions");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await mockNative(page, s);
      const hardwareGpus = s.gpus.filter((g) => !g.software);
      const shownGpus = s.marks.gpus.filter((_, i) => !s.gpus[i]!.software);
      const npus = s.marks.npus ?? [];
      const realNpus = (s.npus ?? []).map((n, i) => ({ n, mark: npus[i]! })).filter(({ n }) => (n.kind ?? "npu") === "npu");

      // Overview: the sentence naming the parts, and the live tiles
      await page.goto("/#/");
      await expect(page.locator("main h1")).toHaveText("This PC, live");
      await expect(page.locator(".page-head .part").first()).toBeVisible();
      await settle(page);
      expect(await marks(page, ".page-head .part .mark")).toEqual([s.marks.cpu, ...shownGpus, ...realNpus.map((x) => x.mark)]);
      // the tiles have room for the processor's badge, the sticker on the PC, when it has one
      expect(await marks(page, ".tiles .tile-label .mark")).toEqual([s.marks.cpuBadge ?? s.marks.cpu, ...shownGpus, ...realNpus.map((x) => x.mark)]);
      // the processor's tile is named after it
      await expect(page.locator(".tiles .tile").first().locator(".tile-label")).toHaveText(s.cpuLabel);
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-overview.png` });

      // Hardware: the processor's section, every adapter, every NPU card
      await page.goto("/#/hardware");
      await expect(page.locator("#cpu-h")).toBeVisible();
      await settle(page);
      expect(await marks(page, "section[aria-labelledby=cpu-h] .hw-brand .mark")).toEqual([s.marks.cpuBadge ?? s.marks.cpu]);
      expect(await marks(page, "section[aria-labelledby=gpu-h] tbody .mark-cell .mark")).toEqual(s.marks.gpus);
      expect(await marks(page, "section[aria-labelledby=gpu-h] .tile-label .mark")).toEqual(shownGpus);
      expect(await marks(page, "#npu .hw-brand .mark")).toEqual(npus);
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-hardware.png`, fullPage: true });

      // Live monitor: the processor's logo once, then each GPU's and NPU's on its first chart
      await page.goto("/#/monitor");
      await expect(page.locator("main h1")).toHaveText("Live monitor");
      await settle(page);
      const logos = (await marks(page, ".charts-grid .caption-title .mark")).filter((k) => k !== "glyph");
      expect(logos).toEqual([s.marks.cpu, ...shownGpus, ...realNpus.map((x) => x.mark)].filter((k) => k !== "glyph"));
      if (shots) await page.screenshot({ path: `${shots}/${s.id}-monitor.png` });

      expect(hardwareGpus.length).toBe(shownGpus.length);
      expect(errors).toEqual([]);
    });
  }

  test("a logo file that fails to load falls back to the part's glyph", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    const s = SCENARIOS.find((x) => x.id === "3-amd-nvidia")!;
    await mockNative(page, s);
    // The GeForce badge is the one logo large enough to be its own file rather than inlined in the bundle.
    await page.route(/geforce[^/]*\.svg$/, (r) => r.fulfill({ status: 404, body: "" }));
    await page.goto("/#/hardware");
    await expect(page.locator("#cpu-h")).toBeVisible();
    await settle(page);
    await expect(page.locator("section[aria-labelledby=gpu-h] tbody .mark-cell .mark")).toHaveAttribute("data-level", "generic");
    await expect(page.locator("section[aria-labelledby=gpu-h] tbody .mark-cell .mark svg.glyph")).toBeVisible();
    // the processor's logo is unaffected
    expect(await marks(page, "section[aria-labelledby=cpu-h] .hw-brand .mark")).toEqual(["amd"]);
  });

  test("logos keep their proportions, fit their slot, and switch to the dark-surface version on charts", async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-chromium", "one viewport is enough");
    await mockNative(page, SCENARIOS.find((x) => x.id === "8-several-gpus")!);
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/#/monitor");
    await expect(page.locator("main h1")).toHaveText("Live monitor");
    await settle(page);
    const faces = await page.locator(".logo").evaluateAll((els) =>
      els.map((l) => {
        const shown = [...l.querySelectorAll<HTMLElement>(".face")].filter((f) => getComputedStyle(f).display !== "none");
        const svg = shown[0]?.querySelector("img")?.getAttribute("src") ?? "";
        return {
          onChart: Boolean(l.closest(".screen")),
          shown: shown.map((f) => f.className),
          h: shown[0]?.getBoundingClientRect().height ?? 0,
          markH: l.closest(".mark")!.getBoundingClientRect().height,
          // an SVG image only distorts if its file says preserveAspectRatio="none"
          stretched: /preserveAspectRatio\W+none/i.test(decodeURIComponent(svg)),
        };
      }),
    );
    expect(faces.length).toBeGreaterThan(0);
    for (const f of faces) {
      // one version shown; on a chart (black in both themes) always the dark-surface one
      expect(f.shown).toHaveLength(1);
      if (f.onChart) expect(f.shown[0]).toContain("on-dark");
      // not taller than its slot, and never stretched
      expect(f.h).toBeGreaterThan(6);
      expect(f.h).toBeLessThanOrEqual(f.markH + 0.5);
      expect(f.stretched).toBe(false);
    }
  });

  test("the desktop screens brand parts at a narrow window width too", async ({ page }, info) => {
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
