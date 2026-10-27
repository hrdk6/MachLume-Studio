/**
 * Activity particles: a 3D stream of round dots behind each live reading, drawn on a canvas that
 * covers the whole tile at the display's own pixel density. Every tile shows the same motion: dots
 * come in from the tile's left edge, and the part's load (0 to 1) sets how many come, how fast, how
 * bright, and how far across the tile they reach before fading. A calm part shows a faint drift at
 * its left edge, a busy one a dense stream across the whole tile. Each moving dot leaves a short
 * dotted trail along its path, longer the faster it goes. Load is eased, so a new sample never
 * jumps the picture, and depth is perspective: near dots are larger, brighter and faster than far ones.
 *
 * One animation loop serves every field, at 8 to 24 frames a second by load. It stops while no field is
 * on screen, while the window is hidden, under reduced motion (fields then show a still frame that
 * still follows the load), and while a measurement runs (holdStill), so the animation never adds
 * load to what MachLume Studio is measuring. The maths is pure and unit-tested in test/unit/particles.test.ts.
 */

/** One particle's own randomness: where it starts, its height and depth, its speed, when it shows. */
export interface Pt {
  r1: number;
  r2: number;
  r3: number;
  r4: number;
  r5: number;
}

export interface Motion {
  /** Eased load, 0 to 1. */
  load: number;
  /** Accumulated phase: it advances faster under load, so a change of speed never jumps the picture. */
  phase: number;
  /** The camera's slow sway. */
  spin: number;
}

/** Particles per field; each moving one also draws its trail. */
export const COUNT = 720;
/** Alpha levels: particles are batched into one fill per level. */
export const LEVELS = 12;
/**
 * Frames a second, set by the busiest field on screen: 8 when everything is calm (the particles
 * barely move), up to 24 under full load. Every visible field is drawn in the same frame, so the
 * window presents at this rate and no more. In the desktop app each presented frame has a fixed
 * cost in the browser's GPU process, about 1% of one CPU core per frame a second on the
 * development PC whatever is drawn, so frames are spent only where the motion needs them.
 */
const fpsFor = (busiest: number) => 8 + 16 * busiest;
/** Camera distance, in the field's units (the tile's height is 2.5 units). */
const CAMERA = 6;
/** Dots behind each moving particle, and how much of its light each carries. */
const TRAIL = [0.6, 0.38, 0.22];
/** How far back the trail reaches, in seconds of the particle's own travel. */
const TRAIL_S = 0.28;
/** Keep the field present behind readings without letting near, busy dots dominate a tile. */
const DOT_SCALE = 0.85;

const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const smooth = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const fract = (x: number) => x - Math.floor(x);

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

export function layout(seed: string): Pt[] {
  const rand = rng(seed);
  return Array.from({ length: COUNT }, () => ({ r1: rand(), r2: rand(), r3: rand(), r4: rand(), r5: rand() }));
}

export function still(load = 0): Motion {
  return { load, phase: 0.7, spin: 0.6 };
}

/** Moves the motion on by dt seconds, easing toward the target load. */
export function advance(m: Motion, dt: number, target: number): void {
  m.load += (target - m.load) * (1 - Math.exp(-dt / 0.7));
  m.phase += dt * (0.16 + 1.5 * m.load);
  m.spin += dt * (0.08 + 0.42 * m.load);
}

/** A particle's place in the field, before the camera, and the light it carries. */
interface Place {
  x: number;
  y: number;
  z: number;
  b: number;
}

/**
 * Where particle `p` is at progress `v` along its way in from the left edge (its head, or a point
 * of its trail), into `at`. A module function, not a closure, so a frame allocates nothing per particle.
 */
function place(p: Pt, v: number, L: number, phase: number, reach: number, A: number, at: Place): void {
  // Full light near the edge, fading as it travels; under load the light carries further.
  at.b = smooth(v / 0.06) * (1 - v) ** (1.4 - 0.9 * L);
  at.x = -A + v * reach;
  // Spread over the tile's height and depth, drifting gently so the stream never looks ruled.
  at.y = (p.r2 - 0.5) * 1.8 + 0.06 * Math.sin(phase * 1.7 + 6.283 * p.r4 + v * 4);
  at.z = (p.r3 - 0.5) * 1.8;
}

/**
 * One frame: every visible dot as a box (x, y, width, height in device pixels; width = height, the
 * dot's diameter), filed under its alpha level. Moving dots leave a dotted trail along their path,
 * longer the faster they go. `quiet` holds boxes (x0, y0, x1, y1 in device pixels) where dots pass
 * faintly: the text they flow behind.
 */
export function render(pts: Pt[], m: Motion, w: number, h: number, dpr: number, buckets: number[][], quiet: number[] = []): void {
  for (const b of buckets) b.length = 0;
  if (w <= 0 || h <= 0) return;
  // The tile's height spans 2.5 units; its width A units either side of the centre.
  const R = h / 2.5;
  const A = w / 2 / R;
  const cx = w / 2;
  const cy = h / 2;
  // A gently swaying camera, slightly above: enough turn for depth to read, never enough to distract.
  const yaw = 0.16 * Math.sin(m.spin * 0.4);
  const pitch = 0.1;
  const cyw = Math.cos(yaw);
  const syw = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const L = m.load;
  const phase = m.phase;
  // The share of particles that come out: a few always, all at full load.
  const lit = 0.12 + 0.88 * L;
  // Reach and brightness grow with load^0.7: with the count they multiply, so this keeps the
  // whole effect close to proportional to load, rather than a mid load looking calm.
  const V = L ** 0.7;
  // How far across the tile they reach before fading: a fifth of it when calm, all of it when busy.
  const reach = 2 * A * (0.2 + 0.8 * V);
  const at: Place = { x: 0, y: 0, z: 0, b: 0 };

  /** Files one dot, fainter behind text. */
  const dot = (sx: number, sy: number, d: number, alpha: number) => {
    let a = alpha;
    if (a < 0.02 || sx + d / 2 <= 0 || sx - d / 2 >= w) return;
    for (let q = 0; q < quiet.length; q += 4)
      if (sx >= quiet[q]! && sx <= quiet[q + 2]! && sy >= quiet[q + 1]! && sy <= quiet[q + 3]!) {
        a *= 0.55;
        break;
      }
    if (a < 0.02) return;
    buckets[Math.min(LEVELS - 1, Math.floor(a * LEVELS))]!.push(sx - d / 2, sy - d / 2, d, d);
  };

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const shown = smooth((lit - p.r5) / 0.06);
    if (shown <= 0.004) continue;
    // Progress along the way in from the left edge, per unit of phase.
    const rate = 0.32 * (0.6 + 0.8 * p.r4);
    const u = fract(p.r1 + phase * rate);
    // Each dot twinkles a little on its own, so a dense field never looks stamped.
    const twinkle = 0.8 + 0.2 * Math.sin(phase * (4 + 6 * p.r2) + 6.283 * p.r3);

    place(p, u, L, phase, reach, A, at);
    if (at.b <= 0.004) continue;
    // Turn (yaw), tilt toward the viewer (pitch: seen from slightly above), then perspective.
    let x1 = at.x * cyw + at.z * syw;
    let z1 = -at.x * syw + at.z * cyw;
    const y1 = at.y * cp + z1 * sp;
    const z2 = -at.y * sp + z1 * cp;
    const s = CAMERA / (CAMERA + z2);
    const near = clamp01(0.5 - z2 / 2);
    // Behind the readings: faint when calm, nearly opaque only for near dots at full load.
    const a = at.b * shown * twinkle * (0.3 + 0.7 * near) * (0.5 + 0.5 * V);
    // A round dot of about 0.7 to 2.4 CSS pixels, never under 1.5 device pixels: fine, and still round.
    const d = Math.max(1.5, DOT_SCALE * (0.8 + 1.4 * near) * s * (0.9 + 0.35 * L) * dpr);
    const sx = cx + x1 * s * R;
    const sy = cy - y1 * s * R;
    dot(sx, sy, d, a);

    // The dotted trail: where the dot was a moment ago, with dots spaced along the way.
    if (a < 0.05) continue;
    const back = u - rate * (0.16 + 1.5 * L) * TRAIL_S;
    if (back <= 0) continue;
    place(p, back, L, phase, reach, A, at);
    x1 = at.x * cyw + at.z * syw;
    z1 = -at.x * syw + at.z * cyw;
    const tx = cx + x1 * s * R;
    const ty = cy - (at.y * cp + z1 * sp) * s * R;
    // Too slow to spread out: the trail would sit under the dot.
    if (Math.abs(tx - sx) + Math.abs(ty - sy) < d * 1.2) continue;
    for (let k = 0; k < TRAIL.length; k++) {
      const f = (k + 1) / TRAIL.length;
      dot(sx + (tx - sx) * f, sy + (ty - sy) * f, Math.max(1.5, d * (1 - 0.2 * (k + 1))), a * TRAIL[k]!);
    }
  }
}

/* ---------- drawing ---------- */

// Each dot is a square one pixel larger all round than its diameter; the fragment shader cuts the
// circle out of it with a one-pixel anti-aliased edge, so dots are round and sharp at any size.
const VERT = `#version 300 es
in vec2 corner;
in vec4 rect;
in float alpha;
uniform vec2 size;
out float vAlpha;
out vec2 vOffset;
out float vRadius;
void main() {
  vec2 local = corner * (rect.zw + 2.0) - 1.0;
  vec2 p = (rect.xy + local) / size;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
  vAlpha = alpha;
  vRadius = rect.z * 0.5;
  vOffset = local - rect.zw * 0.5;
}`;

const FRAG = `#version 300 es
precision mediump float;
uniform vec3 color;
in float vAlpha;
in vec2 vOffset;
in float vRadius;
out vec4 outColor;
void main() {
  float a = vAlpha * clamp(vRadius - length(vOffset) + 0.5, 0.0, 1.0);
  if (a <= 0.0) discard;
  outColor = vec4(color * a, a);
}`;

/**
 * One WebGL2 context for every field: a field's dots go to the GPU as one instanced draw (round,
 * anti-aliased, cut out in the shader), and the frame is copied onto the field's own canvas (a
 * GPU-side copy). On the development PC this measured a little cheaper than drawing the dots with
 * the canvas's own API; most of the animation's cost is the browser presenting each frame, which is
 * why the frame rate follows load. Null where WebGL2 is unavailable.
 */
class Painter {
  private readonly canvas = document.createElement("canvas");
  private readonly gl: WebGL2RenderingContext;
  private readonly sizeAt: WebGLUniformLocation;
  private readonly colorAt: WebGLUniformLocation;
  private readonly instances: WebGLBuffer;
  private data = new Float32Array(5 * 1024);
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
    // A unit square, drawn once per particle.
    const corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(prog, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    // Per particle: x, y, width, height (device pixels) and alpha.
    this.instances = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    const rect = gl.getAttribLocation(prog, "rect");
    const alpha = gl.getAttribLocation(prog, "alpha");
    gl.enableVertexAttribArray(rect);
    gl.vertexAttribPointer(rect, 4, gl.FLOAT, false, 20, 0);
    gl.vertexAttribDivisor(rect, 1);
    gl.enableVertexAttribArray(alpha);
    gl.vertexAttribPointer(alpha, 1, gl.FLOAT, false, 20, 16);
    gl.vertexAttribDivisor(alpha, 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
    });
  }

  /** Draws one frame of dots in `color` (r, g, b, 0 to 1) onto `target`, which is w × h device pixels. */
  paint(target: CanvasRenderingContext2D, w: number, h: number, buckets: number[][], color: [number, number, number]): void {
    const gl = this.gl;
    // The shared canvas only grows, so fields of different sizes never reallocate it each frame.
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(this.canvas.width, w);
      this.canvas.height = Math.max(this.canvas.height, h);
    }
    let n = 0;
    for (const r of buckets) n += r.length / 4;
    if (this.data.length < n * 5) {
      this.data = new Float32Array(Math.ceil((n * 5) / 4096) * 4096);
      gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    }
    let o = 0;
    buckets.forEach((r, k) => {
      const a = (k + 0.5) / LEVELS;
      for (let j = 0; j < r.length; j += 4) {
        this.data[o++] = r[j]!;
        this.data[o++] = r[j + 1]!;
        this.data[o++] = r[j + 2]!;
        this.data[o++] = r[j + 3]!;
        this.data[o++] = a;
      }
    });
    // Draw into the top-left w × h of the shared canvas (GL counts rows from the bottom).
    const y0 = this.canvas.height - h;
    gl.viewport(0, y0, w, h);
    gl.scissor(0, y0, w, h);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (n) {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, n * 5);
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
  readonly pts: Pt[];
  readonly m: Motion = still();
  onScreen = false;
  private fresh = true;
  /** When the field was last moved and drawn, on the animation clock. */
  private drawn = 0;
  private target = 0;
  /** The colour as given (a token, say), and as resolved on the canvas when first drawn. */
  private spec = "";
  private color = "";
  private rgb: [number, number, number] = [1, 1, 1];
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly buckets: number[][] = Array.from({ length: LEVELS }, () => []);
  /** Text boxes the particles pass behind faintly, in device pixels from the canvas's top left. */
  private quiet: number[] = [];

  constructor(
    readonly canvas: HTMLCanvasElement,
    seed: string,
  ) {
    start();
    this.pts = layout(seed);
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

  /** New readings. `color` is any CSS colour, tokens included; it is resolved on the canvas. */
  set(load: number, color: string, quiet: number[] = []): void {
    // Given in CSS pixels; re-measured with every reading, so a move to another display catches up within one.
    this.quiet = quiet.map((v) => v * (devicePixelRatio || 1));
    this.target = clamp01(load);
    if (color !== this.spec) {
      this.spec = color;
      this.canvas.style.color = color;
      this.color = "";
    }
    // The first reading, and any reading a still or unseen field gets, shows at once; a moving
    // field on screen eases toward a new one.
    if (this.fresh || !this.onScreen || !animating()) {
      this.fresh = false;
      this.snap();
    } else wake();
  }

  recolor(): void {
    this.color = "";
    if (this.onScreen) this.draw();
  }

  snap(): void {
    this.m.load = this.target;
    if (this.onScreen) this.draw();
  }

  /** How busy the field is now or is heading, which sets the frame rate. */
  busy(): number {
    return Math.max(this.m.load, this.target);
  }

  /** Moves the field on by the time since its last frame, and draws it. */
  frame(now: number): void {
    advance(this.m, Math.min(0.15, (now - this.drawn) / 1000), this.target);
    this.drawn = now;
    this.draw();
  }

  resize(w: number, h: number): void {
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.draw();
  }

  draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { width: w, height: h } = this.canvas;
    render(this.pts, this.m, w, h, devicePixelRatio || 1, this.buckets, this.quiet);
    // Resolved once the canvas is in the document, where tokens have values.
    if (!this.color && this.canvas.isConnected) {
      this.color = getComputedStyle(this.canvas).color;
      this.rgb = channels(this.color);
    }
    if (painter === undefined) painter = Painter.create();
    if (painter && !painter.lost) return painter.paint(ctx, w, h, this.buckets, this.rgb);
    // Without WebGL2: one path of round dots per alpha level on this canvas.
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = this.color || "#ffffff";
    for (let k = 0; k < LEVELS; k++) {
      const r = this.buckets[k]!;
      if (!r.length) continue;
      ctx.globalAlpha = (k + 0.5) / LEVELS;
      ctx.beginPath();
      for (let j = 0; j < r.length; j += 4) {
        const rad = r[j + 2]! / 2;
        ctx.moveTo(r[j]! + 2 * rad, r[j + 1]! + rad);
        ctx.arc(r[j]! + rad, r[j + 1]! + rad, rad, 0, 2 * Math.PI);
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  dispose(): void {
    fields.delete(this);
    resizer?.unobserve(this.canvas);
    watcher?.unobserve(this.canvas);
  }
}
