/**
 * The energy stream: light flowing through each live reading's tile, on a canvas behind its text at
 * the display's own pixel density. It enters at the tile's left edge as a narrow stream below the
 * readings, then flows right and disperses, thinning out and fading toward the far edge. Particles
 * keep to smooth, nearly parallel lanes through one slowly undulating field, and a few drift above or
 * below it. Depth sets each one's size, brightness and speed (far ones small, faint and slow, the
 * in-focus ones crisp and the brightest, near ones larger and soft); each emerges from the dark at
 * the edge, may catch the light once on its way, and fades.
 *
 * The part's load (0 to 1) sets the stream's energy, which builds up and settles gradually. Calm,
 * the stream is sparse, dim and slow and dies out before mid-tile; busy, it is full, fast and bright
 * across the whole tile, with a few sparks running ahead as streaks and the odd burst travelling
 * through. Every part has this one stream with its own character (STREAMS): its meaning colour, how
 * dense, fine, fast and ordered its particles are, how much light they spill and, for disk and
 * network, brief surges when activity jumps.
 *
 * One animation loop serves every field, at 8 to 24 frames a second by load; a moving particle is
 * drawn as a streak as long as its travel during the frame, so motion stays continuous at those
 * rates. The loop stops while no field is on screen, while the window is hidden, under reduced
 * motion (fields then show a still frame that still follows the load), and while a measurement runs
 * (holdStill), so the animation never adds load to what MachLume Studio is measuring. The maths is
 * pure and unit-tested in test/unit/particles.test.ts.
 */

/** What sets one part's stream apart; the motion is the same for every part. */
export interface Character {
  /** The part's meaning colour, a theme token, and another token it leans toward, by a share. */
  color: string;
  tint?: readonly [string, number];
  /** Particles at full load. */
  count: number;
  /** Particle size, the light the brightest spill around them, and overall brightness (1 is full). */
  size: number;
  glow: number;
  gain: number;
  /** Travel speed, how far the stream disperses on its way across, and how much its paths wander. */
  speed: number;
  spread: number;
  wander: number;
  /** How strictly particles keep to evenly spaced lanes: 0 free, 1 strict. */
  order: number;
  /** How far the stream rises on its way across, as a share of the tile's height. */
  rise: number;
  /** The share of particles that are sparks, how long their streaks run, and how white-hot their cores. */
  sparks: number;
  streak: number;
  heat: number;
  /** How often a burst travels through under high load, and how strongly a jump in load sends a surge. */
  bursts: number;
  surges: number;
}

export type Kind = "cpu" | "power" | "memory" | "gpu" | "npu" | "thermal" | "io";

/**
 * Each part's stream. The colours are the parts' meaning colours everywhere else (the tiles'
 * sparklines): processor amber, memory teal, measured blue, heat red. Power leans toward red, a
 * richer orange; disk and network toward blue, a cyan; the NPU toward grey, a quieter blue.
 */
export const STREAMS: Record<Kind, Character> = {
  /** Fine golden particles, with the odd brighter spark. */
  cpu: { color: "var(--comp)", count: 1600, size: 0.85, glow: 0.7, gain: 1, speed: 1, spread: 1, wander: 0.8, order: 0, rise: 0, sparks: 0.008, streak: 0.9, heat: 0.55, bursts: 1, surges: 0 },
  /** Energy being spent: a denser, slower orange with a richer glow. */
  power: {
    color: "var(--comp)",
    tint: ["var(--bad)", 0.28],
    count: 1200,
    size: 0.9,
    glow: 1.1,
    gain: 0.9,
    speed: 0.85,
    spread: 0.85,
    wander: 0.7,
    order: 0,
    rise: 0.03,
    sparks: 0.005,
    streak: 0.7,
    heat: 0.35,
    bursts: 1.2,
    surges: 0,
  },
  /** A dense, flowing field of tiny particles. */
  memory: { color: "var(--mem)", count: 2400, size: 0.7, glow: 0.5, gain: 0.9, speed: 0.75, spread: 1.25, wander: 1, order: 0, rise: 0, sparks: 0.0015, streak: 0.6, heat: 0.2, bursts: 0.3, surges: 0 },
  /** Crisp particles, and the odd long, bright streak. */
  gpu: { color: "var(--meas)", count: 1600, size: 0.9, glow: 0.35, gain: 1, speed: 1.15, spread: 0.95, wander: 0.55, order: 0, rise: 0, sparks: 0.006, streak: 1.8, heat: 0.4, bursts: 1, surges: 0 },
  /** Restrained, smooth and precise: the particles keep to lanes. */
  npu: {
    color: "var(--meas)",
    tint: ["var(--ink-2)", 0.3],
    count: 1100,
    size: 0.8,
    glow: 0.25,
    gain: 0.75,
    speed: 0.95,
    spread: 0.7,
    wander: 0.2,
    order: 0.6,
    rise: 0,
    sparks: 0.002,
    streak: 1,
    heat: 0,
    bursts: 0.4,
    surges: 0,
  },
  /** Delicate, and subtle at normal temperatures; it rises a little, as heat does. */
  thermal: { color: "var(--bad)", count: 1100, size: 0.75, glow: 0.5, gain: 0.7, speed: 0.7, spread: 1.1, wander: 1.25, order: 0, rise: 0.14, sparks: 0.002, streak: 0.6, heat: 0, bursts: 0.4, surges: 0 },
  /** Disk and network: brief surges travel through when activity jumps. */
  io: {
    color: "var(--mem)",
    tint: ["var(--meas)", 0.3],
    count: 1400,
    size: 0.85,
    glow: 0.55,
    gain: 0.95,
    speed: 1.1,
    spread: 0.9,
    wander: 0.65,
    order: 0,
    rise: 0,
    sparks: 0.004,
    streak: 1.2,
    heat: 0.3,
    bursts: 0.3,
    surges: 1,
  },
};

/**
 * Frames a second, set by the busiest field on screen: 8 when everything is calm (the stream barely
 * moves), up to 24 under full load. Every visible field is drawn in the same frame, so the window
 * presents at this rate and no more. In the desktop app each presented frame has a fixed cost in the
 * browser's GPU process, about 1% of one CPU core per frame a second on the development PC whatever
 * is drawn, so frames are spent only where the motion needs them.
 */
const fpsFor = (busiest: number) => 8 + 16 * busiest;
/** Travel per second at a load, in tile widths for a mid-depth particle: about 40 s across when calm, 2.5 s at full load. */
export const speed = (load: number) => 0.025 + 0.38 * load ** 1.4;
/** Seconds a surge takes to cross the tile. */
const SURGE_S = 1.2;
/** Phase between the chances of a burst under high load. */
const BURST = 1.25;
/** Lanes per spread, for streams that keep to lanes. */
const LANES = 1.6;
/** How faint the stream gets behind text, and how far (CSS pixels) it takes to get there. */
const QUIET = 0.2;
const FEATHER = 9;
/** Floats per shape in a Batch. */
export const SHAPE = 9;

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const smooth = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/** A small seeded generator (mulberry32 over an FNV-1a hash), so each field keeps its own pattern across renders. */
function rng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A number in [0, 1) from two integers, the same for the same pair: which passes a spark shows on, when bursts come. */
function hash(a: number, b: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) + 0x9e3779b9, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** One particle's own, fixed traits. */
export interface Pt {
  /** Where along its way it starts (0 to 1), and how fast it travels. */
  at: number;
  rate: number;
  /** Its lane, in spreads from the stream's middle (most within one), and how far it drifts off it on the way across. */
  lane: number;
  drift: number;
  /** 0 far to 1 near. */
  depth: number;
  /** Its size (CSS pixels of radius at full load), its light, and how in focus it is (1 crisp) or out of it (soft, 1 blurred). */
  size: number;
  light: number;
  focus: number;
  soft: number;
  /** The share of the stream that must be lit for it to show. */
  rank: number;
  /** Where on its way it catches the light, and how brightly (0 for most). */
  glintAt: number;
  glint: number;
  /** Its own turn in the field's undulation. */
  swirl: number;
  /** Sparks run faster and brighter, and show on some passes only. */
  spark: boolean;
}

export interface Layout {
  pts: Pt[];
  /** The field's own turn in the undulation, and its gentle curve as a share of the tile's height. */
  turn: number;
  bend: number;
}

export function layout(seed: string, c: Character): Layout {
  const rand = rng(seed);
  const turn = rand() * 6.283;
  const bend = (rand() - 0.5) * 0.08;
  const pts: Pt[] = [];
  for (let i = 0; i < c.count; i++) {
    const spark = rand() < c.sparks;
    // Many far particles, fewer near ones.
    const depth = rand() ** 1.25;
    // Most near the stream's middle, a few far out: a normal distribution, cut at 2.6 spreads.
    let lane = Math.max(-2.6, Math.min(2.6, Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(6.283 * rand())));
    lane += (Math.round(lane * LANES) / LANES - lane) * c.order;
    const drift = rand() < 0.18 * (1 - c.order) ? (rand() - 0.5) * 3.2 : 0;
    const focus = Math.exp(-(((depth - 0.62) / 0.3) ** 2));
    pts.push({
      at: rand(),
      // Near particles cross faster than far ones (parallax), sparks faster still.
      rate: (0.85 + 0.3 * rand()) * (0.72 + 0.56 * depth) * (spark ? 2.1 + 0.7 * rand() : 1),
      lane,
      drift,
      depth,
      size: c.size * (0.42 + 0.85 * depth ** 1.8) * (spark ? 0.9 : 1),
      light: (0.65 + 0.35 * rand()) * (0.3 + 0.7 * focus),
      focus,
      soft: smooth((depth - 0.8) / 0.2),
      rank: rand(),
      glintAt: 0.12 + 0.7 * rand(),
      glint: rand() < 0.4 ? 0.8 + 1.6 * rand() : 0,
      swirl: (rand() - 0.5) * 1.2,
      spark,
    });
  }
  return { pts, turn, bend };
}

export interface Motion {
  /** The load on its way to the latest reading, and the load the stream shows: two easings in a row, so energy builds up rather than switching on. */
  charge: number;
  load: number;
  /** Accumulated travel: it advances faster under load, so a change of speed never jumps the picture. */
  phase: number;
  /** The field's slow undulation. */
  flow: number;
  /** Seconds the field has moved, and surges in flight as (started at, strength) pairs. */
  clock: number;
  surges: number[];
}

export function still(load = 0): Motion {
  return { charge: load, load, phase: 0.7, flow: 0.6, clock: 0, surges: [] };
}

/** Moves the motion on by dt seconds, easing toward the target load: it builds up in a few seconds and settles more gently. */
export function advance(m: Motion, dt: number, target: number, c: Character): void {
  m.charge += (target - m.charge) * (1 - Math.exp(-dt / 0.45));
  m.load += (m.charge - m.load) * (1 - Math.exp(-dt / (m.charge > m.load ? 0.8 : 2.2)));
  m.phase += dt * speed(m.load) * c.speed;
  m.flow += dt * (0.05 + 0.3 * m.load);
  m.clock += dt;
  while (m.surges.length && m.clock - m.surges[0]! > SURGE_S * 1.4) m.surges.splice(0, 2);
}

/** A jump in load (rise, 0 to 1) sends a surge through a stream that has them. */
export function surge(m: Motion, rise: number, c: Character): void {
  if (c.surges <= 0 || rise < 0.05) return;
  if (m.surges.length >= 6) m.surges.splice(0, 2);
  m.surges.push(m.clock, Math.min(1, rise * 3) * c.surges);
}

/** One frame's surface: its size, the text the stream passes behind, its theme, and its exposure. */
export interface View {
  w: number;
  h: number;
  dpr: number;
  /** Boxes (x0, y0, x1, y1 in device pixels) where the stream passes faintly: the text. */
  quiet: number[];
  /** On a dark surface light adds up, glows a little, and the brightest sparks run white-hot. */
  dark: boolean;
  /** Seconds of travel a moving particle's streak shows; 0 for a still frame. */
  shutter: number;
}

/**
 * Shapes to draw, SHAPE floats each: a streak from (x0, y0) to (x1, y1) in device pixels, its head
 * at the end (a round dot when the two meet), then its radius, alpha, glow (the share of its light
 * spilled around it), the glow's radius, and how white-hot its core is.
 */
export class Batch {
  data = new Float32Array(SHAPE * 2048);
  n = 0;

  push(x0: number, y0: number, x1: number, y1: number, r: number, a: number, glow: number, halo: number, heat: number): void {
    if ((this.n + 1) * SHAPE > this.data.length) {
      const grown = new Float32Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    const d = this.data;
    const o = this.n++ * SHAPE;
    d[o] = x0;
    d[o + 1] = y0;
    d[o + 2] = x1;
    d[o + 3] = y1;
    d[o + 4] = r;
    d[o + 5] = a;
    d[o + 6] = glow;
    d[o + 7] = halo;
    d[o + 8] = heat;
  }
}

/** The stream's middle line and spread at SPINE + 1 points across the tile, refilled each frame. */
const SPINE = 48;
const spineAt = new Float64Array(SPINE + 1);
const spreadAt = new Float64Array(SPINE + 1);
/** How far paths wander from their lanes, and the light the stream carries, at the same points. */
const wanderAt = new Float64Array(SPINE + 1);
const lightAt = new Float64Array(SPINE + 1);
/** Bursts and surges in flight this frame: front (0 to 1 across), lane, lane width, strength. */
const waves = new Float64Array(4 * 8);

/** One frame of the stream into `out`. */
export function render(lay: Layout, c: Character, m: Motion, v: View, out: Batch): void {
  out.n = 0;
  const { w, h, dpr, quiet, dark } = v;
  if (w <= 0 || h <= 0) return;
  const L = m.load;
  const f = m.flow;

  // Where the stream runs: in from the left edge below the text, through the space around the
  // sparkline, dispersing as far as there is room above and below (less below, near the foot).
  let foot = 0;
  let qTop = Infinity;
  for (let q = 0; q < quiet.length; q += 4) {
    foot = Math.max(foot, quiet[q + 3]!);
    qTop = Math.min(qTop, quiet[q + 1]!);
  }
  const y0 = foot > 0 ? Math.min(0.82 * h, Math.max(0.55 * h, foot + 0.4 * (h - foot))) : 0.66 * h;
  const up = Math.min(1, (y0 - 0.08 * h) / (0.42 * h));
  const down = Math.min(1, (0.97 * h - y0) / (0.42 * h));
  // Busy, a fuller stream.
  const fuller = 0.9 + 0.25 * L;
  // Energy: how many show, how bright, how far their light carries.
  const lit = 0.08 + 0.92 * L ** 0.85;
  const gain = c.gain * (0.36 + 0.6 * L ** 0.8) * (dark ? 1 : 1.15);
  const decay = 1.8 - 1.2 * L ** 0.7;
  const reach = 0.5 + 0.6 * L ** 0.7;
  const spreadOf = (X: number) => h * (0.035 + 0.15 * X ** 1.2) * c.spread * fuller;
  const crowd = spreadOf(0.3);
  for (let k = 0; k <= SPINE; k++) {
    const X = k / SPINE;
    const sway = 0.045 * Math.sin(4.6 * X - 0.8 * f + lay.turn) + 0.014 * Math.sin(10.5 * X - 1.5 * f + 2 * lay.turn);
    spineAt[k] = y0 + h * (X ** 0.9 * sway + lay.bend * X * X - c.rise * X ** 1.6);
    spreadAt[k] = spreadOf(X);
    // Paths keep to their lanes at the edge and wander more as the stream disperses.
    wanderAt[k] = c.wander * X ** 0.6 * spreadAt[k]!;
    // Out of the dark at the edge, brightest where it enters, fading as it disperses. The same
    // particles crowd where the stream is narrow: each is dimmer there, so the source stays a
    // concentrated light rather than a blown-out blob.
    lightAt[k] = smooth(X / 0.14) * (1 - X) ** decay * (1 - smooth((X / reach - 0.55) / 0.45)) * Math.min(1.25, (spreadAt[k]! / crowd) ** 0.6);
  }
  const xAt = (X: number) => (X * 1.06 - 0.06) * w;
  /** Height at sample k + t across, in lane l, with the field's wave there, its spread scaled by `near` (perspective). */
  const heightAt = (k: number, t: number, l: number, wave: number, near: number) => {
    const off = (l * (spreadAt[k]! + (spreadAt[k + 1]! - spreadAt[k]!) * t) + wave * (wanderAt[k]! + (wanderAt[k + 1]! - wanderAt[k]!) * t)) * near;
    return spineAt[k]! + (spineAt[k + 1]! - spineAt[k]!) * t + off * (off < 0 ? up : down);
  };
  const sparkOdds = 0.6 * smooth((L - 0.15) / 0.6);
  const glowOn = dark ? c.glow * smooth((L - 0.3) / 0.5) : 0;
  const grow = (0.9 + 0.25 * L) * dpr;
  // Travel during one exposure, per unit of a particle's rate.
  const exposure = speed(L) * c.speed * v.shutter;

  // Bursts under high load: a chance every BURST of phase, growing with the load, so one never pops in.
  let nw = 0;
  const odds = c.bursts * 0.75 * smooth((L - 0.55) / 0.35);
  if (odds > 0) {
    const slot = Math.floor(m.phase / BURST);
    for (let k = slot - 1; k <= slot; k++) {
      const s = smooth((odds - hash(k, 1)) / 0.15);
      const front = (m.phase - (k + 0.5 * hash(k, 2)) * BURST) * 1.6;
      if (s <= 0 || front < 0 || front > 1.25) continue;
      waves.set([front, (hash(k, 3) - 0.5) * 1.6, 0.9, s * (0.6 + 0.4 * hash(k, 4)) * smooth(front / 0.1) * (1 - smooth((front - 0.8) / 0.45))], 4 * nw++);
    }
  }
  // Surges (disk and network): through the middle of the stream, across the tile in SURGE_S seconds.
  for (let j = 0; j < m.surges.length && nw < 8; j += 2) {
    const front = (m.clock - m.surges[j]!) / SURGE_S;
    if (front < 0 || front > 1.3) continue;
    waves.set([front, 0, 1.5, m.surges[j + 1]! * smooth(front / 0.06) * (1 - smooth((front - 0.7) / 0.6))], 4 * nw++);
  }

  // The text the stream passes behind, eased in over FEATHER pixels so it never shows a box's edge.
  const feather = FEATHER * dpr;
  const quietAt = (x: number, y: number) => {
    if (y < qTop - feather || y > foot + feather) return 1;
    let at = 1;
    for (let q = 0; q < quiet.length; q += 4) {
      const d = Math.max(quiet[q]! - x, x - quiet[q + 2]!, quiet[q + 1]! - y, y - quiet[q + 3]!, 0);
      if (d < feather) at = Math.min(at, QUIET + (1 - QUIET) * smooth(d / feather));
    }
    return at;
  };

  // A faint light where the stream enters, widening as it goes: the air it lights, never a wash of colour.
  if (dark && c.glow > 0) {
    const haze = gain * c.glow * (0.01 + 0.025 * L);
    shine(out, xAt(0.14), spineAt[7]!, xAt(-0.06), y0, haze, 0.08 * h);
    shine(out, xAt(0.42), spineAt[20]!, xAt(0.14), spineAt[7]!, haze * 0.45, 0.12 * h);
  }

  const pts = lay.pts;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const along = p.at + m.phase * p.rate;
    const X = along - Math.floor(along);
    let boost = 0;
    for (let j = 0; j < nw; j++) {
      const dx = (X - waves[4 * j]!) / 0.08;
      const dl = (p.lane - waves[4 * j + 1]!) / waves[4 * j + 2]!;
      if (dx * dx + dl * dl < 9) boost += waves[4 * j + 3]! * Math.exp(-dx * dx - dl * dl);
    }
    // Sparks show on some passes only, more of them the busier the part; the rest by rank, so more come out under load.
    const show = p.spark ? (hash(i, Math.floor(along)) < sparkOdds + 0.6 * boost ? 1 : 0) : smooth((lit + 0.45 * boost - p.rank) / 0.05);
    if (show <= 0) continue;
    const xi = X * SPINE;
    const k = Math.min(SPINE - 1, xi | 0);
    const t = xi - k;
    const env = lightAt[k]! + (lightAt[k + 1]! - lightAt[k]!) * t;
    const glint = p.glint && Math.abs(X - p.glintAt) < 0.12 ? 1 + p.glint * Math.exp(-(((X - p.glintAt) / 0.035) ** 2)) : 1;
    let a = gain * show * p.light * env * glint * (1 + 1.8 * boost) * (p.spark ? 2.2 : 1);
    if (a < 0.008) continue;
    const near = 0.75 + 0.5 * p.depth;
    const l = p.lane + p.drift * X;
    // One field for every particle: neighbours move together, like a current, rather than each its own way.
    const wave = 0.45 * Math.sin(6.2 * X + 1.1 * l - 1.25 * f + p.swirl) + 0.2 * Math.sin(13.7 * X - 0.7 * l - 2.3 * f + 2 * p.swirl);
    const x = xAt(X);
    const y = heightAt(k, t, l, wave, near);
    const r = p.size * grow;
    let glow = 0;
    let heat = 0;
    if (dark) {
      glow = p.spark ? 0.2 + 0.6 * c.glow : glowOn * p.focus * 0.35;
      heat = p.spark ? c.heat * Math.min(1, a) : 0;
      // Near particles are out of focus: soft, their light spread a little around them.
      glow += p.soft * 0.2;
      a *= 1 - 0.55 * p.soft;
    } else a *= 1 - 0.6 * p.soft;
    const halo = 1.2 * dpr + 1.5 * r;
    const pad = r + (glow > 0 ? 3 * halo : 0) + 1;
    if (x < -pad || x - pad > w || y < -pad || y - pad > h) continue;
    const hush = quietAt(x, y);
    a *= hush;
    glow *= hush * hush;
    heat *= hush;
    // A streak back along its path as long as one exposure's travel; spreading its light over the
    // streak dims it a little, as motion blur does.
    let xt = x;
    let yt = y;
    if (exposure > 0) {
      const dX = p.rate * exposure * (p.spark ? c.streak : 1) * (1 + boost);
      const len = dX * 1.06 * w;
      if (len > 1.2) {
        const Xt = X - dX;
        const xs = Math.max(0, Xt) * SPINE;
        const kt = Math.min(SPINE - 1, xs | 0);
        xt = xAt(Xt);
        // The field's wave barely changes over one exposure: the head's serves the tail.
        yt = heightAt(kt, xs - kt, p.lane + p.drift * Xt, wave, near);
        a *= Math.sqrt((2 * r + 1) / (2 * r + 1 + len));
      }
    }
    if (a < 0.006) continue;
    out.push(xt, yt, x, y, r, Math.min(1, a), glow, halo, heat);
  }
}

/** A soft light along a segment, brightest at (x1, y1): no core, all glow. */
function shine(out: Batch, x0: number, y0: number, x1: number, y1: number, a: number, radius: number): void {
  out.push(x0, y0, x1, y1, 0, a, 1, radius, 0);
}

/* ---------- drawing ---------- */

// Each shape is a quad around its streak, wide enough for its glow; the fragment shader measures
// the distance to the streak's segment and cuts a round-capped streak out of it with a one-pixel
// anti-aliased edge, adds the glow as a Gaussian falloff, fades the streak toward its tail, and
// whitens the core of white-hot sparks. Shapes under a pixel wide keep their light, not their size.
const VERT = `#version 300 es
in vec2 corner;
in vec4 seg;
in vec4 look;
in float heat;
uniform vec2 size;
out vec2 vLocal;
out float vHalf;
out vec4 vLook;
out float vHeat;
void main() {
  vec2 d = seg.zw - seg.xy;
  float len = length(d);
  vec2 dir = len > 0.001 ? d / len : vec2(1.0, 0.0);
  float reach = look.x + 1.0 + (look.z > 0.0 ? 3.0 * look.w : 0.0);
  vec2 local = vec2((corner.x * 2.0 - 1.0) * (len * 0.5 + reach), (corner.y * 2.0 - 1.0) * reach);
  vec2 p = (seg.xy + seg.zw) * 0.5 + dir * local.x + vec2(-dir.y, dir.x) * local.y;
  gl_Position = vec4(p.x / size.x * 2.0 - 1.0, 1.0 - p.y / size.y * 2.0, 0.0, 1.0);
  vLocal = local;
  vHalf = len * 0.5;
  vLook = look;
  vHeat = heat;
}`;

const FRAG = `#version 300 es
precision highp float;
uniform vec3 color;
in vec2 vLocal;
in float vHalf;
in vec4 vLook;
in float vHeat;
out vec4 outColor;
void main() {
  float r = vLook.x;
  float d = length(vec2(vLocal.x - clamp(vLocal.x, -vHalf, vHalf), vLocal.y));
  float rr = max(r, 0.5);
  float core = clamp(rr - d + 0.5, 0.0, 1.0) * (r * r) / (rr * rr);
  float halo = vLook.z > 0.0 ? vLook.z * exp(-d * d / (2.0 * vLook.w * vLook.w)) : 0.0;
  float head = vHalf > 0.25 ? mix(0.15, 1.0, smoothstep(-vHalf, vHalf, vLocal.x)) : 1.0;
  float a = vLook.y * head * (core + halo * (1.0 - core));
  if (a <= 0.002) discard;
  outColor = vec4(mix(color, vec3(1.0), vHeat * core) * a, a);
}`;

/**
 * One WebGL2 context for every field: a field's shapes go to the GPU as one instanced draw, and the
 * frame is copied onto the field's own canvas (a GPU-side copy). On the development PC this measured
 * a little cheaper than drawing with the canvas's own API; most of the animation's cost is the
 * browser presenting each frame, which is why the frame rate follows load. Null where WebGL2 is
 * unavailable.
 */
class Painter {
  private readonly canvas = document.createElement("canvas");
  private readonly gl: WebGL2RenderingContext;
  private readonly sizeAt: WebGLUniformLocation;
  private readonly colorAt: WebGLUniformLocation;
  private capacity = SHAPE * 4096;
  lost = false;

  static create(): Painter | null {
    try {
      return new Painter();
    } catch {
      return null;
    }
  }

  private constructor() {
    const gl = this.canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error("no WebGL2");
    this.gl = gl;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "program");
    gl.useProgram(prog);
    this.sizeAt = gl.getUniformLocation(prog, "size")!;
    this.colorAt = gl.getUniformLocation(prog, "color")!;
    gl.bindVertexArray(gl.createVertexArray());
    // A unit square, drawn once per shape.
    const corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(prog, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    // Per shape: the streak's segment, its look (radius, alpha, glow, glow radius) and heat.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, this.capacity * 4, gl.DYNAMIC_DRAW);
    const stride = SHAPE * 4;
    for (const [name, n, at] of [
      ["seg", 4, 0],
      ["look", 4, 16],
      ["heat", 1, 32],
    ] as const) {
      const loc = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, n, gl.FLOAT, false, stride, at);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.enable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
    });
  }

  /** Draws `shapes` in `color` (r, g, b, 0 to 1) onto `target`, which is w × h device pixels. */
  paint(target: CanvasRenderingContext2D, w: number, h: number, shapes: Batch, color: [number, number, number], dark: boolean): void {
    const gl = this.gl;
    // The shared canvas only grows, so fields of different sizes never reallocate it each frame.
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(this.canvas.width, w);
      this.canvas.height = Math.max(this.canvas.height, h);
    }
    const n = shapes.n;
    if (n * SHAPE > this.capacity) {
      this.capacity = Math.ceil((n * SHAPE) / 16384) * 16384;
      gl.bufferData(gl.ARRAY_BUFFER, this.capacity * 4, gl.DYNAMIC_DRAW);
    }
    // Draw into the top-left w × h of the shared canvas (GL counts rows from the bottom).
    const y0 = this.canvas.height - h;
    gl.viewport(0, y0, w, h);
    gl.scissor(0, y0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (n) {
      // On black, light adds up where particles cross; on white, they cover like ink.
      gl.blendFunc(gl.ONE, dark ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, shapes.data, 0, n * SHAPE);
      gl.uniform2f(this.sizeAt, w, h);
      gl.uniform3f(this.colorAt, color[0], color[1], color[2]);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    }
    target.clearRect(0, 0, w, h);
    target.drawImage(this.canvas, 0, 0, w, h, 0, 0, w, h);
  }
}

/** Undefined until first needed; null where WebGL2 is unavailable (fields then draw on their own canvas). */
let painter: Painter | null | undefined;

/** "rgb(255, 176, 74)" or "rgba(...)" as 0-to-1 channels. */
function channels(css: string): [number, number, number] {
  const m = css.match(/[\d.]+/g)?.map(Number) ?? [255, 255, 255];
  return [(m[0] ?? 255) / 255, (m[1] ?? 255) / 255, (m[2] ?? 255) / 255];
}

/* ---------- the shared loop ---------- */

const fields = new Set<Field>();
const byCanvas = new WeakMap<Element, Field>();
let raf = 0;
let timer = 0;
let last = 0;
let holds = 0;
let reduced = false;
let started = false;
let resizer: ResizeObserver | null = null;
let watcher: IntersectionObserver | null = null;

function animating(): boolean {
  return !reduced && holds === 0 && document.visibilityState === "visible";
}

/**
 * Schedules the next frame. A timer waits until it is due and only then asks for an animation
 * frame: asking every display refresh keeps the browser's whole frame pipeline running at 60 Hz,
 * which on the development PC cost more than all the drawing.
 */
function wake(): void {
  if (raf || timer || !animating()) return;
  let busiest = -1;
  for (const f of fields) if (f.onScreen) busiest = Math.max(busiest, f.busy());
  if (busiest < 0) return;
  const wait = last + 1000 / fpsFor(busiest) - performance.now();
  if (wait <= 4) raf = requestAnimationFrame(tick);
  else
    timer = window.setTimeout(() => {
      timer = 0;
      if (!raf && animating()) raf = requestAnimationFrame(tick);
    }, wait - 4);
}

function tick(now: number): void {
  raf = 0;
  if (!animating()) return;
  last = now;
  for (const f of fields) if (f.onScreen) f.frame(now);
  wake();
}

/** Freezes every field after its current frame (they still follow the load, as still frames). */
function settle(): void {
  for (const f of fields) f.snap();
}

function start(): void {
  if (started) return;
  started = true;
  const mq = matchMedia("(prefers-reduced-motion: reduce)");
  reduced = mq.matches;
  mq.addEventListener("change", (e) => {
    reduced = e.matches;
    if (reduced) settle();
    wake();
  });
  document.addEventListener("visibilitychange", wake);
  // Colours are the theme's own tokens: switching theme, or the system's, re-resolves them.
  const recolor = () => {
    for (const f of fields) f.recolor();
  };
  new MutationObserver(recolor).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", recolor);
  resizer = new ResizeObserver((entries) => {
    for (const e of entries) {
      const f = byCanvas.get(e.target);
      if (!f) continue;
      // The exact device-pixel size where the browser reports it, so particles stay sharp at any
      // display scale; otherwise CSS size × devicePixelRatio. A reported size that disagrees with
      // that by more than a pixel (Chrome's device-scale emulation reports CSS pixels) is ignored.
      const w = Math.round(e.contentRect.width * devicePixelRatio);
      const h = Math.round(e.contentRect.height * devicePixelRatio);
      const box = e.devicePixelContentBoxSize?.[0];
      const exact = box && Math.abs(box.inlineSize - w) <= 1 && Math.abs(box.blockSize - h) <= 1;
      f.resize(exact ? box.inlineSize : w, exact ? box.blockSize : h);
    }
  });
  watcher = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const f = byCanvas.get(e.target);
      if (!f) continue;
      const appeared = e.isIntersecting && !f.onScreen;
      f.onScreen = e.isIntersecting;
      // A field scrolled into view shows the current reading, not the one it last drew.
      if (appeared) f.snap();
    }
    wake();
  });
}

/**
 * Stops the animation until the returned function is called: for benchmarks and profiled runs, so
 * drawing never competes with the work being measured. Safe to release twice.
 */
export function holdStill(): () => void {
  holds++;
  if (started) settle();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    holds--;
    if (started) wake();
  };
}

export class Field {
  readonly c: Character;
  readonly lay: Layout;
  readonly m: Motion = still();
  onScreen = false;
  private fresh = true;
  /** When the field was last moved and drawn, on the animation clock. */
  private drawn = 0;
  private target = 0;
  /** The stream's colour and the surface's theme, resolved from the theme's tokens once the canvas is in the document. */
  private resolved = false;
  private rgb: [number, number, number] = [1, 1, 1];
  private dark = true;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly shapes = new Batch();
  /** Text boxes the stream passes behind faintly, in device pixels from the canvas's top left. */
  private quiet: number[] = [];

  constructor(
    readonly canvas: HTMLCanvasElement,
    seed: string,
    kind: Kind,
  ) {
    start();
    this.c = STREAMS[kind];
    this.lay = layout(seed, this.c);
    this.ctx = canvas.getContext("2d", { alpha: true });
    fields.add(this);
    byCanvas.set(canvas, this);
    try {
      resizer?.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      resizer?.observe(canvas);
    }
    watcher?.observe(canvas);
  }

  /** A new reading: the load (0 to 1), and the text boxes in CSS pixels. */
  set(load: number, quiet: number[] = []): void {
    // Re-measured with every reading, so a move to another display catches up within one.
    this.quiet = quiet.map((v) => v * (devicePixelRatio || 1));
    const next = clamp01(load);
    if (!this.fresh && this.onScreen && animating()) surge(this.m, next - this.target, this.c);
    this.target = next;
    // The first reading, and any reading a still or unseen field gets, shows at once; a moving
    // field on screen eases toward a new one.
    if (this.fresh || !this.onScreen || !animating()) {
      this.fresh = false;
      this.snap();
    } else wake();
  }

  recolor(): void {
    this.resolved = false;
    if (this.onScreen) this.draw();
  }

  snap(): void {
    this.m.load = this.m.charge = this.target;
    if (this.onScreen) this.draw();
  }

  /** How busy the field is now or is heading, which sets the frame rate. */
  busy(): number {
    return Math.max(this.m.load, this.target, this.m.surges.length ? 0.6 : 0);
  }

  /** Moves the field on by the time since its last frame, and draws it. */
  frame(now: number): void {
    advance(this.m, Math.min(0.15, (now - this.drawn) / 1000), this.target, this.c);
    this.drawn = now;
    this.draw();
  }

  resize(w: number, h: number): void {
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.draw();
  }

  /** The stream's colour from the theme's tokens (leaning toward its tint), and whether the surface is dark. */
  private resolve(): void {
    const s = this.canvas.style;
    const read = (css: string) => {
      s.color = css;
      return channels(getComputedStyle(this.canvas).color);
    };
    const base = read(this.c.color);
    const tint = this.c.tint;
    if (tint) {
      const to = read(tint[0]);
      this.rgb = [0, 1, 2].map((k) => base[k]! + (to[k]! - base[k]!) * tint[1]) as [number, number, number];
    } else this.rgb = base;
    s.color = this.c.color;
    this.dark = getComputedStyle(this.canvas).colorScheme.includes("dark");
    this.resolved = true;
  }

  draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { width: w, height: h } = this.canvas;
    if (!this.resolved && this.canvas.isConnected) this.resolve();
    // Half a frame's travel, as a film camera's shutter shows it: motion reads as continuous, particles stay distinct.
    const shutter = animating() ? 0.5 / fpsFor(this.m.load) : 0;
    render(this.lay, this.c, this.m, { w, h, dpr: devicePixelRatio || 1, quiet: this.quiet, dark: this.dark, shutter }, this.shapes);
    if (painter === undefined) painter = Painter.create();
    if (painter && !painter.lost) return painter.paint(ctx, w, h, this.shapes, this.rgb, this.dark);
    // Without WebGL2: a round dot at each particle's head, one path per alpha level.
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = `rgb(${this.rgb.map((v) => Math.round(v * 255)).join(", ")})`;
    const d = this.shapes.data;
    const levels: number[][] = Array.from({ length: 12 }, () => []);
    for (let i = 0; i < this.shapes.n; i++) if (d[i * SHAPE + 4]! > 0) levels[Math.min(11, Math.floor(d[i * SHAPE + 5]! * 12))]!.push(i * SHAPE);
    levels.forEach((at, k) => {
      if (!at.length) return;
      ctx.globalAlpha = (k + 0.5) / 12;
      ctx.beginPath();
      for (const o of at) {
        const rad = Math.max(0.75, d[o + 4]!);
        ctx.moveTo(d[o + 2]! + rad, d[o + 3]!);
        ctx.arc(d[o + 2]!, d[o + 3]!, rad, 0, 2 * Math.PI);
      }
      ctx.fill();
    });
    ctx.globalAlpha = 1;
  }

  dispose(): void {
    fields.delete(this);
    resizer?.unobserve(this.canvas);
    watcher?.unobserve(this.canvas);
  }
}
