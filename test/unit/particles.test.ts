import { describe, expect, it } from "vitest";
import { advance, COUNT, layout, LEVELS, render, still } from "../../src/ui/particles/engine";
import { DISK_FULL, heat, NET_FULL, share, throughput, withinRange } from "../../src/ui/particles/load";

const W = 300;
const H = 180;
const buckets = () => Array.from({ length: LEVELS }, () => [] as number[]);

/** Alpha-weighted dot area: how much light a frame puts on the tile. */
function intensity(b: number[][]): number {
  let sum = 0;
  b.forEach((r, k) => {
    for (let j = 0; j < r.length; j += 4) sum += ((k + 0.5) / LEVELS) * r[j + 2]! * r[j + 3]!;
  });
  return sum;
}

/** Mean intensity over many moments, so a single moment's pattern cannot decide a comparison. */
function meanIntensity(load: number, seed = "test"): number {
  const pts = layout(seed);
  const b = buckets();
  let total = 0;
  for (let k = 0; k < 40; k++) {
    render(pts, { ...still(load), phase: k * 0.37, spin: k * 0.23 }, W, H, 1, b);
    total += intensity(b);
  }
  return total / 40;
}

describe("activity load scales", () => {
  it("turns readings into 0 to 1, and a missing reading into calm", () => {
    expect(share(42)).toBeCloseTo(0.42);
    expect(share(140)).toBe(1);
    expect(share(null)).toBe(0);
    expect(share(NaN)).toBe(0);
    expect(heat(30)).toBe(0);
    expect(heat(65)).toBeCloseTo(0.5);
    expect(heat(120)).toBe(1);
    expect(heat(undefined)).toBe(0);
  });

  it("puts rates on a log scale, so slow and fast traffic both register", () => {
    expect(throughput(0, DISK_FULL)).toBe(0);
    expect(throughput(DISK_FULL, DISK_FULL)).toBeCloseTo(1);
    const kb = throughput(0.05, NET_FULL);
    const mb = throughput(5, NET_FULL);
    expect(kb).toBeGreaterThan(0);
    expect(mb).toBeGreaterThan(kb);
    expect(mb).toBeLessThan(1);
  });

  it("scales power against the recent range, with a minimum span", () => {
    // an idle desktop at 20 W with nothing else seen yet is calm, not full
    expect(withinRange(20, 20, 20, 10)).toBe(0);
    expect(withinRange(45, 3, 45, 10)).toBe(1);
    expect(withinRange(24, 3, 45, 10)).toBeCloseTo(0.5);
    expect(withinRange(8, 3, 6, 10)).toBeCloseTo(0.5);
    expect(withinRange(null, 3, 45, 10)).toBe(0);
  });
});

describe("activity particles", () => {
  it("lays out the same pattern for the same seed, and another for another seed", () => {
    expect(layout("cpu")).toHaveLength(COUNT);
    expect(layout("cpu")).toEqual(layout("cpu"));
    expect(layout("cpu")[3]).not.toEqual(layout("memory")[3]);
  });

  it("draws round dots, and only what lands on the tile, at every load and moment", () => {
    const b = buckets();
    const bad: string[] = [];
    for (const load of [0, 0.25, 0.5, 0.75, 1])
      for (let k = 0; k < 60; k++) {
        render(layout("bounds"), { ...still(load), phase: k * 0.71, spin: k * 0.29 }, W, H, 2, b);
        for (const r of b)
          for (let j = 0; j < r.length; j += 4) {
            const [x, y, w, h] = [r[j]!, r[j + 1]!, r[j + 2]!, r[j + 3]!];
            // dots enter across the left edge, so they may start partly off it, never wholly
            const ok = Number.isFinite(x + y + w + h) && w === h && w >= 1.5 && x + w > 0 && x < W && y > -8 && y + h < H + 8;
            if (!ok && bad.length < 5) bad.push(`load ${load}: ${[x, y, w, h].map((v) => v.toFixed(1)).join(", ")}`);
          }
      }
    expect(bad).toEqual([]);
  });

  it("intensifies with use: more, larger and brighter dots, the busier the part", () => {
    const levels = [0, 0.25, 0.5, 0.75, 1].map((l) => meanIntensity(l));
    expect(levels[0]).toBeGreaterThan(0);
    for (let k = 1; k < levels.length; k++) expect(levels[k]!, `load ${k / 4}`).toBeGreaterThan(levels[k - 1]! * 1.2);
  });

  it("comes in from the left edge, and reaches further across the busier the part", () => {
    /** Light-weighted mean x, and the furthest clearly lit dot, over many moments. */
    const spread = (load: number) => {
      const pts = layout("left");
      const b = buckets();
      let sum = 0;
      let weight = 0;
      let far = 0;
      for (let k = 0; k < 40; k++) {
        render(pts, { ...still(load), phase: k * 0.37, spin: k * 0.23 }, W, H, 1, b);
        b.forEach((r, lv) => {
          for (let j = 0; j < r.length; j += 4) {
            const x = r[j]! + r[j + 2]! / 2;
            const wgt = (lv + 0.5) / LEVELS;
            sum += x * wgt;
            weight += wgt;
            if (lv >= 2) far = Math.max(far, x);
          }
        });
      }
      return { mean: sum / weight, far };
    };
    const calm = spread(0.1);
    const busy = spread(1);
    expect(calm.mean).toBeLessThan(W * 0.35);
    expect(calm.far).toBeLessThan(W * 0.6);
    expect(busy.mean).toBeGreaterThan(calm.mean + W * 0.1);
    expect(busy.far).toBeGreaterThan(W * 0.8);
  });

  it("looks the same on every tile: at one load, fields differ only in their random pattern", () => {
    const parts = ["cpu", "memory", "gpu.a", "npu.a", "disk", "network", "power", "thermal.tz00.temp"].map((seed) => meanIntensity(0.6, seed));
    const mean = parts.reduce((s, v) => s + v, 0) / parts.length;
    for (const v of parts) expect(Math.abs(v / mean - 1)).toBeLessThan(0.15);
  });

  it("leaves a dotted trail when moving fast, and none when it barely moves", () => {
    const count = (load: number) => {
      const b = buckets();
      render(layout("trail"), { ...still(load), phase: 5 }, W, H, 2, b);
      return b.reduce((s, r) => s + r.length / 4, 0);
    };
    // at full load nearly every lit particle draws itself and three trail dots
    expect(count(1)).toBeGreaterThan(COUNT * 2.5);
    // calm: few particles out, and too slow for their trails to separate from them
    expect(count(0)).toBeLessThan(COUNT * 0.2);
  });

  it("eases toward a new reading instead of jumping, and moves faster under load", () => {
    const m = still(0);
    advance(m, 1 / 30, 1);
    expect(m.load).toBeGreaterThan(0);
    expect(m.load).toBeLessThan(0.1);
    for (let k = 0; k < 90; k++) advance(m, 1 / 30, 1);
    expect(m.load).toBeGreaterThan(0.98);
    const slow = still(0);
    const fast = still(1);
    advance(slow, 0.5, 0);
    advance(fast, 0.5, 1);
    expect(fast.phase - still().phase).toBeGreaterThan(3 * (slow.phase - still().phase));
  });

  it("draws a dense frame in well under a millisecond or two", () => {
    const b = buckets();
    const pts = layout("speed");
    const t0 = performance.now();
    for (let k = 0; k < 200; k++) render(pts, { ...still(1), phase: k * 0.1 }, 600, 360, 2, b);
    // a busy field at full load, with its trails: the budget is the rendering thread's, shared with the readings
    expect((performance.now() - t0) / 200).toBeLessThan(2);
  });

  it("draws nothing on a tile with no size yet", () => {
    const b = Array.from({ length: LEVELS }, () => [1, 2, 3, 4]);
    render(layout("x"), still(1), 0, 0, 1, b);
    expect(b.every((r) => r.length === 0)).toBe(true);
  });
});
