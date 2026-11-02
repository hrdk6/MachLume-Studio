import { describe, expect, it } from "vitest";
import { chooseFilm, chooseVariant, decodeField, findShore, fitFrame, FRAME, LOGO, nearestShore, PICTURE, toFrame, type FilmSize } from "../../src/ui/intro/plan";

describe("fitting the film's frame to a window", () => {
  const onScreen = (r: typeof LOGO, vw: number, vh: number) => {
    const b = fitFrame(vw, vh);
    return { left: b.left + r.x0 * b.scale, right: b.left + r.x1 * b.scale, top: b.top + r.y0 * b.scale, bottom: b.top + r.y1 * b.scale, box: b };
  };

  it("fills a window of the film's own shape", () => {
    const b = fitFrame(1920, 1080);
    expect(b.left).toBeLessThanOrEqual(0);
    expect(b.top).toBeLessThanOrEqual(0);
    expect(b.left + b.width).toBeGreaterThanOrEqual(1920);
    expect(b.top + b.height).toBeGreaterThanOrEqual(1080);
  });

  it("keeps the hardware and the logo whole on any window", () => {
    for (const [vw, vh] of [[1920, 1080], [1320, 880], [3440, 1440], [1024, 1366], [390, 844], [380, 560], [844, 390]] as const) {
      const l = onScreen(PICTURE, vw, vh);
      expect(l.left).toBeGreaterThanOrEqual(0);
      expect(l.right).toBeLessThanOrEqual(vw);
      expect(l.top).toBeGreaterThanOrEqual(0);
      expect(l.bottom).toBeLessThanOrEqual(vh);
    }
  });

  it("centres the picture", () => {
    const l = onScreen(PICTURE, 390, 844);
    expect((l.left + l.right) / 2).toBeCloseTo(195, 6);
    expect((l.top + l.bottom) / 2).toBeCloseTo(422, 6);
  });

  it("lets a phone keep the logo large by cropping the frame's plain sides", () => {
    const l = onScreen(LOGO, 390, 844);
    expect(l.right - l.left).toBeGreaterThan(340);
    expect(l.box.width).toBeGreaterThan(390);
  });

  it("maps window positions back onto the frame", () => {
    const b = fitFrame(1320, 880);
    const p = toFrame(b, b.left + 960 * b.scale, b.top + 540 * b.scale);
    expect(p.x).toBeCloseTo(960, 6);
    expect(p.y).toBeCloseTo(540, 6);
  });
});

describe("choosing what to show", () => {
  it("plays the film by default", () => {
    expect(chooseVariant({ reducedMotion: false, saveData: false, slowNetwork: false })).toBe("film");
  });

  it("holds still for anyone who asked for less motion or less data", () => {
    expect(chooseVariant({ reducedMotion: true, saveData: false, slowNetwork: false })).toBe("still");
    expect(chooseVariant({ reducedMotion: false, saveData: true, slowNetwork: false })).toBe("still");
    expect(chooseVariant({ reducedMotion: false, saveData: false, slowNetwork: true })).toBe("still");
  });

  const films: FilmSize[] = [
    { height: 720, src: "a" },
    { height: 1080, src: "b" },
    { height: 1440, src: "c" },
  ];

  it("picks the smallest film that fills the frame", () => {
    expect(chooseFilm(500, 1, films).height).toBe(720);
    expect(chooseFilm(1080, 1, films).height).toBe(1080);
    expect(chooseFilm(800, 2, films).height).toBe(1440);
  });

  it("settles for the largest on very large displays, and caps the density it pays for", () => {
    expect(chooseFilm(2160, 2, films).height).toBe(1440);
    // 380 at a density of 3 would want 1140 lines; at the capped 2, 760 is near enough to 720.
    expect(chooseFilm(380, 3, films).height).toBe(720);
  });
});

describe("the logo's level field", () => {
  /** The encoder in scripts/intro/bake.py, in miniature. */
  function encode(values: number[][], lo: number, hi: number): ArrayBuffer {
    const out = new DataView(new ArrayBuffer(values.length * values[0]!.length * 2));
    let i = 0;
    for (const row of values) {
      let prev = 0;
      for (const v of row) {
        const q = Math.round(((v - lo) / (hi - lo)) * 65535);
        out.setUint16(i * 2, (q - prev) & 0xffff, true);
        prev = q;
        i++;
      }
    }
    return out.buffer;
  }

  it("decodes the served integers back to levels", () => {
    const rows = [
      [-60, -10, 0, 12.5],
      [100, 170, 7, -60],
    ];
    const f = decodeField(encode(rows, -60, 170), { width: 4, height: 2, lo: -60, hi: 170 });
    rows.flat().forEach((v, i) => expect(f[i]).toBeCloseTo(v, 2));
  });

  it("finds the logo's edge and spaces tendril roots along it", () => {
    // A disc of radius 20 in a 64 by 64 field that spans the frame's first 64 pixels.
    const n = 64;
    const f = new Float32Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) f[y * n + x] = 400 - (x - 32) ** 2 - (y - 32) ** 2;
    const shore = findShore(f, n, n, { x0: 0, y0: 0, x1: 64, y1: 64 }, 2);
    expect(shore.points.length).toBeGreaterThan(20);
    for (let i = 0; i < shore.points.length; i += 2) {
      const r = Math.hypot(shore.points[i]! - 32, shore.points[i + 1]! - 32);
      expect(r).toBeGreaterThan(14);
      expect(r).toBeLessThan(21);
    }
    const near = nearestShore(shore, 70, 32, 3, 8, 60);
    expect(near.length).toBeGreaterThan(1);
    expect(near[0]!.x).toBeGreaterThan(44);
    for (let i = 1; i < near.length; i++) expect(Math.hypot(near[i]!.x - near[0]!.x, near[i]!.y - near[0]!.y)).toBeGreaterThanOrEqual(8);
    expect(nearestShore(shore, 200, 200, 3, 8, 60)).toEqual([]);
  });
});

describe("the frame", () => {
  it("holds the logo", () => {
    expect(LOGO.x0).toBeGreaterThan(0);
    expect(LOGO.x1).toBeLessThan(FRAME.w);
    expect(LOGO.y1).toBeLessThan(FRAME.h);
  });
});
