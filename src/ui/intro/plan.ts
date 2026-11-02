/**
 * The first-run intro's decisions, as pure functions: whether it shows, which version of it, which
 * size of the film, and where the film's frame sits on any window. The maths is unit-tested in
 * test/unit/intro.test.ts; the film and the logo stage are in Intro.tsx and stage.ts.
 */

/** Kept apart from the app's saved state: "clear my data" should not replay the film. */
const KEY = "machlume-studio:intro";

export function introSeen(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    // Storage blocked: there is no way to remember, so the film must not replay on every visit.
    return true;
  }
}

export function markIntroSeen(): void {
  try {
    localStorage.setItem(KEY, "seen");
  } catch {
    // Storage full or blocked: nothing to keep it in.
  }
}

/** The film's frame in its own pixels; everything else in the intro is measured on it. */
export const FRAME = { w: 1920, h: 1080 };
/** The logo's box on that frame. */
export const LOGO = { x0: 305, y0: 52, x1: 1613, y1: 355 };
/** The whole picture, the logo and the hardware below it. On any window it stays whole. */
export const PICTURE = { x0: 285, y0: 30, x1: 1635, y1: 1040 };
const MARGIN = 1.02;

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Window pixels per frame pixel. */
  scale: number;
}

/**
 * Fits the picture, hardware and logo together, to the window. The frame's own edges are plain
 * cream, the same cream as the page, so where they show they simply melt away. A phone sees all of
 * it in a band across the middle.
 */
export function fitFrame(vw: number, vh: number): Box {
  const scale = Math.min(vw / ((PICTURE.x1 - PICTURE.x0) * MARGIN), vh / ((PICTURE.y1 - PICTURE.y0) * MARGIN));
  const width = FRAME.w * scale;
  const height = FRAME.h * scale;
  const left = vw / 2 - ((PICTURE.x0 + PICTURE.x1) / 2) * scale;
  const top = vh / 2 - ((PICTURE.y0 + PICTURE.y1) / 2) * scale;
  return { left, top, width, height, scale };
}

/** A window position to the film's frame. */
export function toFrame(box: Box, x: number, y: number): { x: number; y: number } {
  return { x: (x - box.left) / box.scale, y: (y - box.top) / box.scale };
}

export type Variant = "film" | "still";

/** The moving film unless the visitor asked for less motion or less data. */
export function chooseVariant(env: { reducedMotion: boolean; saveData: boolean; slowNetwork: boolean }): Variant {
  return env.reducedMotion || env.saveData || env.slowNetwork ? "still" : "film";
}

export interface FilmSize {
  /** The frame's height in pixels, which names the file. */
  height: number;
  src: string;
}

/** Smallest first. */
export const FILMS: FilmSize[] = [
  { height: 720, src: "/intro/film-720.mp4" },
  { height: 1080, src: "/intro/film-1080.mp4" },
  { height: 1440, src: "/intro/film-1440.mp4" },
];

/** The smallest film that fills the frame's size on screen, or the largest. */
export function chooseFilm(frameHeightOnScreen: number, dpr: number, films: FilmSize[] = FILMS): FilmSize {
  const need = frameHeightOnScreen * Math.min(dpr, 2);
  return films.find((f) => f.height >= need * 0.92) ?? films[films.length - 1]!;
}

/**
 * The logo's level field as served: little-endian 16-bit integers, each row's first value absolute
 * and the rest as differences from their left neighbour, gzipped. Differences make a smooth field
 * very small, and raw integers skip any colour handling an image would be put through.
 */
export interface FieldShape {
  width: number;
  height: number;
  /** What the integer 0 and the integer 65535 stand for, in square frame pixels. */
  lo: number;
  hi: number;
}

export function decodeField(bytes: ArrayBuffer, shape: FieldShape): Float32Array {
  const { width, height, lo, hi } = shape;
  const view = new DataView(bytes);
  const out = new Float32Array(width * height);
  const scale = (hi - lo) / 65535;
  for (let y = 0, i = 0; y < height; y++) {
    let v = 0;
    for (let x = 0; x < width; x++, i++) {
      // Wraps at 16 bits, which is how the differences were taken.
      v = (v + view.getUint16(i * 2, true)) & 0xffff;
      out[i] = lo + v * scale;
    }
  }
  return out;
}

export interface Shore {
  /** x, y pairs in frame pixels: spots just inside the logo's edge. */
  points: Float32Array;
}

/** Where the liquid can reach from: every `step`-th cell just inside the logo's edge. */
export function findShore(field: Float32Array, width: number, height: number, box: { x0: number; y0: number; x1: number; y1: number }, step = 4): Shore {
  const out: number[] = [];
  const cw = (box.x1 - box.x0) / width;
  const ch = (box.y1 - box.y0) / height;
  const at = (x: number, y: number) => field[y * width + x]!;
  for (let y = step; y < height - step; y += step)
    for (let x = step; x < width - step; x += step) {
      if (at(x, y) <= 0) continue;
      if (at(x - step, y) > 0 && at(x + step, y) > 0 && at(x, y - step) > 0 && at(x, y + step) > 0) continue;
      out.push(box.x0 + (x + 0.5) * cw, box.y0 + (y + 0.5) * ch);
    }
  return { points: new Float32Array(out) };
}

/** Up to `count` shore points nearest (x, y), at least `apart` frame pixels from each other. */
export function nearestShore(shore: Shore, x: number, y: number, count: number, apart: number, reach: number): { x: number; y: number; d: number }[] {
  const p = shore.points;
  const found: { x: number; y: number; d: number }[] = [];
  const list: { i: number; d: number }[] = [];
  for (let i = 0; i < p.length; i += 2) {
    const d = Math.hypot(p[i]! - x, p[i + 1]! - y);
    if (d <= reach) list.push({ i, d });
  }
  list.sort((a, b) => a.d - b.d);
  for (const c of list) {
    const px = p[c.i]!;
    const py = p[c.i + 1]!;
    if (found.every((f) => Math.hypot(f.x - px, f.y - py) >= apart)) {
      found.push({ x: px, y: py, d: c.d });
      if (found.length === count) break;
    }
  }
  return found;
}
