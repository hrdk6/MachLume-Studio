import { describe, expect, it } from "vitest";
import { advance, Batch, type Kind, layout, type Layout, type Motion, render, SHAPE, still, STREAMS, surge, type View } from "../../src/ui/particles/engine";
import { DISK_FULL, heat, NET_FULL, share, throughput, withinRange } from "../../src/ui/particles/load";

const W = 390;
const H = 250;
const KINDS = Object.keys(STREAMS) as Kind[];
const view = (over: Partial<View> = {}): View => ({ w: W, h: H, dpr: 1.5, quiet: [], dark: true, shutter: 0.02, ...over });

interface Shape {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  r: number;
  a: number;
  glow: number;
  halo: number;
  heat: number;
}

function shapesOf(b: Batch): Shape[] {
  const out: Shape[] = [];
  for (let i = 0; i < b.n; i++) {
    const [x0, y0, x1, y1, r, a, glow, halo, h] = b.data.subarray(i * SHAPE, (i + 1) * SHAPE);
    out.push({ x0: x0!, y0: y0!, x1: x1!, y1: y1!, r: r!, a: a!, glow: glow!, halo: halo!, heat: h! });
  }
  return out;
}

/** Particles only: the soft light where the stream enters has no core. */
const particles = (s: Shape[]) => s.filter((x) => x.r > 0);
const length = (s: Shape) => Math.hypot(s.x1 - s.x0, s.y1 - s.y0);
/** The light a shape puts on the tile: its alpha over its area, a dot's or a streak's. */
const light = (s: Shape) => s.a * (Math.PI * s.r * s.r + 2 * s.r * length(s));

const layouts = new Map<string, Layout>();
const lay = (kind: Kind, seed: string = kind) => {
  const key = `${kind}/${seed}`;
  if (!layouts.has(key)) layouts.set(key, layout(seed, STREAMS[kind]));
  return layouts.get(key)!;
};

/** One frame of a part's stream at a load, at moment k. */
function frame(kind: Kind, load: number, k: number, v: View = view(), m?: Motion, seed?: string): Shape[] {
  const b = new Batch();
  render(lay(kind, seed), STREAMS[kind], m ?? { ...still(load), phase: 0.7 + k * 0.37, flow: 0.6 + k * 0.23 }, v, b);
  return shapesOf(b);
}

/** Every particle over many moments, so no single moment's pattern decides a comparison. */
function moments(kind: Kind, load: number, v: View = view(), seed?: string): Shape[] {
  const all: Shape[] = [];
  for (let k = 0; k < 40; k++) all.push(...particles(frame(kind, load, k, v, undefined, seed)));
  return all;
}

const totalLight = (s: Shape[]) => s.reduce((t, x) => t + light(x), 0);
/** Light-weighted mean of a measure over shapes. */
function mean(s: Shape[], f: (x: Shape) => number): number {
  let sum = 0;
  let wt = 0;
  for (const x of s) {
    sum += f(x) * light(x);
    wt += light(x);
  }
  return sum / wt;
}
/** Light-weighted spread (standard deviation) of the particles' heights. */
function spreadOf(s: Shape[]): number {
  const m = mean(s, (x) => x.y1);
  return Math.sqrt(mean(s, (x) => (x.y1 - m) ** 2));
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

describe("energy stream", () => {
  it("lays out the same pattern for the same seed, and another for another seed", () => {
    expect(layout("cpu", STREAMS.cpu).pts).toHaveLength(STREAMS.cpu.count);
    expect(layout("cpu", STREAMS.cpu)).toEqual(layout("cpu", STREAMS.cpu));
    expect(layout("cpu", STREAMS.cpu).pts[3]).not.toEqual(layout("memory", STREAMS.cpu).pts[3]);
  });

  it("draws only what lands on the tile, at every load and moment", () => {
    const bad: string[] = [];
    for (const kind of KINDS)
      for (const load of [0, 0.3, 0.6, 1])
        for (let k = 0; k < 12; k++)
          for (const s of frame(kind, load, k * 1.7)) {
            const reach = s.r + (s.glow > 0 ? 3 * s.halo : 0) + 1;
            const ok =
              Object.values(s).every(Number.isFinite) &&
              s.r >= 0 &&
              s.a > 0 &&
              s.a <= 1 &&
              // particles move rightward, their heads ahead of their streaks (the light where the stream enters has no head)
              (s.r === 0 || s.x1 >= s.x0 - 1) &&
              s.x1 + reach >= 0 &&
              s.x1 - reach <= W &&
              s.y1 + reach >= 0 &&
              s.y1 - reach <= H;
            if (!ok && bad.length < 5) bad.push(`${kind} at ${load}: ${JSON.stringify(s)}`);
          }
    expect(bad).toEqual([]);
  });

  it("is sparse and dim when calm, and builds with use: more, brighter, further", () => {
    for (const kind of KINDS) {
      const levels = [0, 0.25, 0.5, 0.75, 1].map((l) => totalLight(moments(kind, l)));
      expect(levels[0], kind).toBeGreaterThan(0);
      // calm is almost imperceptible: a small share of the light the stream carries under full load
      expect(levels[0]! / levels[4]!, kind).toBeLessThan(0.12);
      for (let k = 1; k < levels.length; k++) expect(levels[k]!, `${kind} at ${k / 4}`).toBeGreaterThan(levels[k - 1]! * 1.2);
    }
  });

  it("comes in from the left edge as a narrow stream and disperses toward the right", () => {
    const s = moments("cpu", 0.8);
    const left = s.filter((x) => x.x1 < W * 0.2);
    const right = s.filter((x) => x.x1 > W * 0.65);
    expect(left.length).toBeGreaterThan(50);
    expect(right.length).toBeGreaterThan(50);
    expect(spreadOf(right)).toBeGreaterThan(2.5 * spreadOf(left));
    // concentrated: more light per unit of width near the edge than across the far side
    expect(totalLight(left) / 0.2).toBeGreaterThan(totalLight(right) / 0.35);
  });

  it("reaches further across, the busier the part", () => {
    const furthest = (s: Shape[]) => Math.max(...s.filter((x) => x.a > 0.1).map((x) => x.x1));
    const calm = moments("gpu", 0.1);
    const busy = moments("gpu", 1);
    expect(mean(calm, (x) => x.x1)).toBeLessThan(W * 0.3);
    expect(mean(busy, (x) => x.x1)).toBeGreaterThan(mean(calm, (x) => x.x1) + W * 0.1);
    expect(furthest(calm)).toBeLessThan(W * 0.65);
    expect(furthest(busy)).toBeGreaterThan(W * 0.8);
  });

  it("runs below the text, and passes behind it faintly", () => {
    // a reading's text at the tile's top left, as Particles measures it (device pixels)
    const text = [24, 21, 300, 160];
    const s = moments("memory", 0.9, view({ quiet: text }));
    expect(mean(s, (x) => x.y1)).toBeGreaterThan(text[3]!);
    const inside = s.filter((x) => x.x1 > 40 && x.x1 < 280 && x.y1 > 30 && x.y1 < 150);
    const below = s.filter((x) => x.x1 > 40 && x.x1 < 280 && x.y1 > 175);
    const alpha = (g: Shape[]) => g.reduce((t, x) => t + x.a, 0) / g.length;
    expect(inside.length).toBeGreaterThan(20);
    expect(alpha(inside)).toBeLessThan(0.4 * alpha(below));
  });

  it("gives every part its own character on one shared stream", () => {
    const at = Object.fromEntries(KINDS.map((k) => [k, moments(k, 0.6)])) as Record<Kind, Shape[]>;
    const cpu = at.cpu;
    for (const kind of KINDS) {
      // one identity: the same flow across the tile, and comparable light
      expect(Math.abs(mean(at[kind], (x) => x.x1) - mean(cpu, (x) => x.x1)), kind).toBeLessThan(W * 0.15);
      const ratio = totalLight(at[kind]) / totalLight(cpu);
      expect(ratio, kind).toBeGreaterThan(0.2);
      expect(ratio, kind).toBeLessThan(2.5);
    }
    // memory: a denser field of finer particles than the GPU's
    expect(at.memory.length).toBeGreaterThan(1.3 * at.gpu.length);
    expect(mean(at.memory, (x) => x.r)).toBeLessThan(mean(at.gpu, (x) => x.r));
    // the NPU restrained and the heat delicate, beside the processor
    expect(totalLight(at.npu)).toBeLessThan(0.75 * totalLight(cpu));
    expect(totalLight(at.thermal)).toBeLessThan(0.75 * totalLight(cpu));
    // the NPU's paths wander least: its particles hold their height better across the tile
    const wobble = (kind: Kind) => {
      const a = frame(kind, 0.6, 3);
      const b = frame(kind, 0.6, 3.1);
      return Math.abs(spreadOf(particles(a)) - spreadOf(particles(b)));
    };
    expect(wobble("npu")).toBeLessThan(wobble("thermal") + 1);
  });

  it("sends sparks ahead as streaks under load, white-hot only on dark surfaces", () => {
    const busy = moments("cpu", 1, view({ shutter: 1 / 48 }));
    expect(busy.some((x) => x.heat > 0)).toBe(true);
    expect(busy.filter((x) => length(x) > 2).length).toBeGreaterThan(busy.length * 0.3);
    // the GPU's streaks run longest
    const longest = (kind: Kind) => Math.max(...moments(kind, 1, view({ shutter: 1 / 48 })).map(length));
    expect(longest("gpu")).toBeGreaterThan(longest("cpu"));
    // calm: no sparks
    expect(moments("cpu", 0).some((x) => x.heat > 0)).toBe(false);
    // a still frame has nothing moving, so no streaks
    expect(moments("cpu", 1, view({ shutter: 0 })).every((x) => length(x) === 0)).toBe(true);
    // on white, particles cover like ink: no glow, no white-hot cores
    const onWhite = moments("cpu", 1, view({ dark: false }));
    expect(onWhite.every((x) => x.glow === 0 && x.heat === 0)).toBe(true);
  });

  it("builds up gradually, settles more gently, and moves faster under load", () => {
    const c = STREAMS.cpu;
    const m = still(0);
    advance(m, 1 / 30, 1, c);
    expect(m.load).toBeGreaterThan(0);
    expect(m.load).toBeLessThan(0.02);
    for (let k = 1; k < 30; k++) advance(m, 1 / 30, 1, c);
    const rose = m.load;
    expect(rose).toBeGreaterThan(0.2);
    expect(rose).toBeLessThan(0.75);
    for (let k = 0; k < 90; k++) advance(m, 1 / 30, 1, c);
    expect(m.load).toBeGreaterThan(0.9);
    const top = still(1);
    for (let k = 0; k < 30; k++) advance(top, 1 / 30, 0, c);
    // a second after the load goes, less of the energy has drained than had built up a second after it came
    expect(1 - top.load).toBeLessThan(rose);
    expect(top.load).toBeLessThan(1);
    const slow = still(0);
    const fast = still(1);
    advance(slow, 0.5, 0, c);
    advance(fast, 0.5, 1, c);
    expect(fast.phase - still().phase).toBeGreaterThan(8 * (slow.phase - still().phase));
  });

  it("sends a brief surge through the disk and network streams when activity jumps", () => {
    const io = STREAMS.io;
    const m = still(0.3);
    surge(m, 0.4, io);
    expect(m.surges).toHaveLength(2);
    // other streams build up instead
    const cpu = still(0.3);
    surge(cpu, 0.4, STREAMS.cpu);
    expect(cpu.surges).toHaveLength(0);
    // a small change is no surge
    surge(m, 0.02, io);
    expect(m.surges).toHaveLength(2);
    // while it crosses, the stream carries more light; then it is gone
    advance(m, 0.4, 0.3, io);
    const calm = { ...m, surges: [] };
    expect(totalLight(particles(frame("io", 0.3, 0, view(), m)))).toBeGreaterThan(1.2 * totalLight(particles(frame("io", 0.3, 0, view(), calm))));
    for (let k = 0; k < 30; k++) advance(m, 0.1, 0.3, io);
    expect(m.surges).toHaveLength(0);
  });

  it("draws a dense frame in well under a millisecond or two", () => {
    const b = new Batch();
    const v = view({ w: 600, h: 360, dpr: 2, shutter: 1 / 48, quiet: [24, 21, 300, 160] });
    for (const kind of ["memory", "cpu"] as const) {
      const l = layout("speed", STREAMS[kind]);
      const t0 = performance.now();
      for (let k = 0; k < 200; k++) render(l, STREAMS[kind], { ...still(1), phase: k * 0.1, flow: k * 0.05 }, v, b);
      // a busy field at full load: the budget is the rendering thread's, shared with the readings
      expect((performance.now() - t0) / 200, kind).toBeLessThan(2);
    }
  });

  it("draws nothing on a tile with no size yet", () => {
    const b = new Batch();
    b.n = 5;
    render(lay("cpu"), STREAMS.cpu, still(1), view({ w: 0, h: 0 }), b);
    expect(b.n).toBe(0);
  });
});
