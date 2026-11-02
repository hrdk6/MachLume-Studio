/**
 * The logo once it has formed: the film's last frame, carried on in real time. The liquid is the
 * film's own surface, one level field whose positive part is a drop of height sqrt(2 * level), so
 * at rest it matches the render, and the pointer only has to change the level:
 *
 * - A wave equation runs under the logo. Moving the pointer pushes a wake through it, and the
 *   letters' surface and shoreline ride the waves.
 * - Near the pointer the level rises, so the letters swell towards it, and a few soft tendrils reach
 *   out of the nearest edges. A smooth maximum merges them, the way the film's drops merge. Move away
 *   and they sink back in.
 * - The pointer carries a small glint across the gloss.
 *
 * The film's camera sees the logo at a slant, so each pixel walks its own view ray through the drop
 * to find what it shows, and the raised letters stand exactly as they do in the render.
 *
 * Colour comes from a matcap rendered in Blender inside the real scene, so the surface picks up the
 * film's softboxes and the cream room. The background is that scene's last frame without the logo,
 * but with its shadow. Three passes: waves, level, then the picture. WebGL2 with float colour
 * buffers, hand-written; without those the intro shows the film's still instead (Intro.tsx).
 */
import { FRAME, findShore, decodeField, nearestShore, type Box, type FieldShape, type Shore } from "./plan";

/** The served field: its box on the frame, and what its integers mean. */
export const FIELD: FieldShape & { box: { x0: number; y0: number; x1: number; y1: number } } = {
  width: 2808,
  height: 798,
  lo: -60,
  hi: 290,
  box: { x0: 257, y0: 4, x1: 1661, y1: 403 },
};

/** Must match HEIGHT and EDGE_PX in scripts/intro/logofield.py. */
const HEIGHT = 0.78;
const EDGE = 1.7;

/** Where the film's camera hangs, in frame pixels: above the floor, and over this spot on it. */
const EYE = 1173;
const NADIR_Y = 1389;

/** No part of the drop stands taller than this, in frame pixels, and how finely a view ray walks down from there. */
const TOP = 20;
const STEPS = 14;

/** The page's cream, as the film's edges melt into it. Must match .intro in src/styles.css. */
const CREAM = [0.929, 0.882, 0.784];

const TENDRILS = 4;
const WAVE_W = 512;
const WAVE_H = 288;
/** Seconds per step of the wave equation: fixed, so ripples keep their speed on any screen's refresh rate. */
const WAVE_STEP = 1 / 60;
/** How far off the pointer stirs a tendril, how long one grows, how close two may root, and how near the pointer may come before they let go, in frame pixels. */
const REACH = 190;
const LENGTH = 78;
const ROOT_GAP = 54;
const CLOSE = 30;

const FULLSCREEN = /* glsl */ `#version 300 es
out vec2 v;
void main() {
  vec2 q = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v = q;
  gl_Position = vec4(q * 2.0 - 1.0, 0.0, 1.0);
}`;

const WAVE = /* glsl */ `#version 300 es
precision highp float;
in vec2 v;
out vec4 o;
uniform sampler2D prev;
uniform vec2 texel;
uniform vec4 splat;  // x, y in 0..1, radius, strength
uniform vec4 drop;   // the same, for the slow drips that keep the logo alive
void main() {
  vec2 s = texture(prev, v).rg;
  float n = texture(prev, v + vec2(texel.x, 0.0)).r + texture(prev, v - vec2(texel.x, 0.0)).r
          + texture(prev, v + vec2(0.0, texel.y)).r + texture(prev, v - vec2(0.0, texel.y)).r;
  float h = 2.0 * s.r - s.g + 0.2 * (n - 4.0 * s.r);
  h *= 0.987;
  vec2 d = v - splat.xy;
  d.x *= 16.0 / 9.0;
  h += splat.w * exp(-dot(d, d) / (splat.z * splat.z));
  vec2 e = v - drop.xy;
  e.x *= 16.0 / 9.0;
  h += drop.w * exp(-dot(e, e) / (drop.z * drop.z));
  o = vec4(h, s.r, 0.0, 1.0);
}`;

/** One value from a float texture, filtered, by hand on GPUs that cannot filter whole floats. */
const READ = (filtered: boolean) => /* glsl */ `float read(sampler2D s, vec2 q) {
  ${
    filtered
      ? "return texture(s, q).r;"
      : `ivec2 size = textureSize(s, 0);
  vec2 t = q * vec2(size) - 0.5;
  ivec2 i = clamp(ivec2(floor(t)), ivec2(0), size - 2);
  vec2 f = clamp(t - vec2(i), 0.0, 1.0);
  return mix(
    mix(texelFetch(s, i, 0).r, texelFetch(s, i + ivec2(1, 0), 0).r, f.x),
    mix(texelFetch(s, i + ivec2(0, 1), 0).r, texelFetch(s, i + ivec2(1, 1), 0).r, f.x),
    f.y
  );`
  }
}`;

const LEVEL = (filtered: boolean) => /* glsl */ `#version 300 es
precision highp float;
in vec2 v;
out vec4 o;
uniform sampler2D psi;
uniform sampler2D wave;
uniform vec4 box;
uniform vec4 view;    // the buffer's corners on the frame: x0, y0 (top left), x1, y1
uniform vec2 m;
uniform float near;
uniform vec4 bend[${TENDRILS}];  // a tendril's first two control points
uniform vec4 tail[${TENDRILS}];  // its third, how far it has grown, and its phase
uniform int arcs;
uniform float time;
${READ(filtered)}
float smax(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0);
  return mix(b, a, h) + k * h * (1.0 - h);
}
// Where on a parabola is nearest to p, in closed form, after Inigo Quilez.
float nearest(vec2 p, vec2 a0, vec2 a1, vec2 a2) {
  vec2 a = a1 - a0;
  vec2 b = a0 - 2.0 * a1 + a2;
  vec2 d = a0 - p;
  float bb = dot(b, b);
  // Too straight to be a parabola.
  if (bb < 1e-3) return clamp(dot(-d, a2 - a0) / max(dot(a2 - a0, a2 - a0), 1e-3), 0.0, 1.0);
  float kx = dot(a, b) / bb;
  float ky = (2.0 * dot(a, a) + dot(d, b)) / (3.0 * bb);
  float kz = dot(d, a) / bb;
  float q = ky - kx * kx;
  float r = kx * (2.0 * kx * kx - 3.0 * ky) + kz;
  float h = r * r + 4.0 * q * q * q;
  if (h >= 0.0) {
    h = sqrt(h);
    vec2 x = (vec2(h, -h) - r) * 0.5;
    vec2 c = sign(x) * pow(abs(x), vec2(1.0 / 3.0));
    return clamp(c.x + c.y - kx, 0.0, 1.0);
  }
  float z = sqrt(-q);
  float w = acos(clamp(r / (q * z * 2.0), -1.0, 1.0)) / 3.0;
  float m = cos(w);
  float n = sin(w) * 1.732050808;
  vec2 t = clamp(vec2(m + m, -n - m) * z - kx, 0.0, 1.0);
  vec2 e = d + (2.0 * a + b * t.x) * t.x;
  vec2 f = d + (2.0 * a + b * t.y) * t.y;
  return dot(e, e) < dot(f, f) ? t.x : t.y;
}
void main() {
  vec2 p = vec2(mix(view.x, view.z, v.x), mix(view.w, view.y, v.y));
  vec2 q = (p - box.xy) / (box.zw - box.xy);
  float l = read(psi, vec2(q.x, 1.0 - q.y));
  float rest = l;
  float shore = smoothstep(-34.0, -6.0, rest);
  vec2 d = p - m;
  l += near * 34.0 * exp(-dot(d, d) / 21000.0);
  vec2 w = p / vec2(${FRAME.w}.0, ${FRAME.h}.0);
  // A wave moves the surface but never takes the logo: a trough can lower a stroke, not remove it.
  float ride = clamp(texture(wave, vec2(w.x, 1.0 - w.y)).r, -16.0, 16.0) * shore;
  l += max(ride, -0.6 * max(rest, 0.0));
  for (int i = 0; i < arcs; i++) {
    vec2 a0 = bend[i].xy;
    vec2 a1 = bend[i].zw;
    vec2 a2 = tail[i].xy;
    vec2 lo = min(a0, min(a1, a2)) - 28.0;
    vec2 hi = max(a0, max(a1, a2)) + 28.0;
    if (p.x < lo.x || p.y < lo.y || p.x > hi.x || p.y > hi.y) continue;
    float t = nearest(p, a0, a1, a2);
    vec2 c = a0 + (2.0 * (a1 - a0) + (a0 - 2.0 * a1 + a2) * t) * t - p;
    // A soft finger: full at the root, a round end at the tip, with a slow pulse running along it.
    float r = mix(12.0, 6.5, t) * tail[i].z * (1.0 + 0.14 * sin(t * 9.0 + time * 5.0 + tail[i].w));
    l = smax(l, (r * r - dot(c, c)) * 0.5, 14.0);
  }
  o = vec4(l, 0.0, 0.0, 1.0);
}`;

const PICTURE = (filtered: boolean) => /* glsl */ `#version 300 es
precision highp float;
in vec2 v;
out vec4 o;
uniform sampler2D level;
uniform sampler2D plate;
uniform sampler2D matcap;
uniform vec2 texel;
uniform vec2 px;     // frame pixels per buffer texel
uniform vec4 view;
uniform vec2 m;
uniform float near;
uniform vec2 tilt;
uniform float seed;
uniform float inset;
const float HEIGHT = ${HEIGHT};
const float EDGE = ${EDGE};
const float TOP = ${TOP}.0;
const int STEPS = ${STEPS};
const vec3 CREAM = vec3(${CREAM.join(", ")});
float fresnel(float c) {
  return 0.028 + 0.972 * pow(1.0 - c, 5.0);
}
${READ(filtered)}
float L(vec2 q) {
  return read(level, q);
}
// The drop's height for a level, carried on below the floor so the shoreline has a slope to find.
float H(float l) {
  return l > 0.0 ? HEIGHT * (sqrt(2.0 * l + EDGE * EDGE) - EDGE) : l * HEIGHT / EDGE;
}
float grain(vec2 c) {
  return fract(52.9829189 * fract(dot(c, vec2(0.06711056, 0.00583715)) + seed));
}
void main() {
  vec2 p = vec2(mix(view.x, view.z, v.x), mix(view.w, view.y, v.y));
  vec3 c = texture(plate, vec2(p.x / ${FRAME.w}.0, 1.0 - p.y / ${FRAME.h}.0)).rgb;
  // Where the window shows the frame's edges, they melt into the page, as the film's do (.intro-frame.inset).
  vec2 rim = min(p, vec2(${FRAME.w}.0, ${FRAME.h}.0) - p);
  c = mix(CREAM, c, mix(1.0, smoothstep(0.0, 220.0, rim.x) * smoothstep(0.0, 110.0, rim.y), inset));
  // Going down this pixel's view ray, the spot under it moves away from the point below the camera:
  // this far on the buffer per frame pixel of height.
  vec2 slant = (p - vec2(${FRAME.w / 2}.0, ${NADIR_Y}.0)) / ${EYE}.0;
  vec2 along = -slant / vec2(view.z - view.x, view.y - view.w);
  float low = L(v);
  float mid = L(v + along * TOP * 0.5);
  float high = L(v + along * TOP);
  // Bare cream, the most of the picture, ends here.
  if (max(low, max(mid, high)) > -26.0) {
    float a = TOP;
    float ga = H(high) - a;
    float rise = ga;  // how far the surface stands above the ray where they come closest
    float at = a;
    float a0 = a;
    float b0 = a;
    float g0 = ga;
    float g1 = ga;
    bool hit = false;
    for (int i = 1; i <= STEPS; i++) {
      float b = TOP * (1.0 - float(i) / float(STEPS));
      float gb = H(L(v + along * b)) - b;
      if (gb > rise) {
        rise = gb;
        at = b;
      }
      if (!hit && gb >= 0.0) {
        hit = true;
        a0 = a;
        b0 = b;
        g0 = ga;
        g1 = gb;
      }
      a = b;
      ga = gb;
    }
    if (hit) {
      for (int i = 0; i < 3; i++) {
        at = mix(a0, b0, g0 / (g0 - g1));
        float gc = H(L(v + along * at)) - at;
        if (gc < 0.0) {
          a0 = at;
          g0 = gc;
        } else {
          b0 = at;
          g1 = gc;
        }
      }
      at = mix(a0, b0, g0 / (g0 - g1));
    }
    // The slope comes from the level, which stays smooth where the height turns steeply at the shore.
    vec2 q = v + along * at;
    float l = L(q);
    vec2 g = vec2(L(q + vec2(texel.x, 0.0)) - L(q - vec2(texel.x, 0.0)), L(q + vec2(0.0, texel.y)) - L(q - vec2(0.0, texel.y))) / (2.0 * px);
    g *= HEIGHT / sqrt(2.0 * max(l, 0.0) + EDGE * EDGE);
    vec3 nrm = normalize(vec3(-g, 1.0));
    // The matcap is the render, seen head-on; each pixel's own view ray picks the right spot on it,
    // and the tilt slides the highlights as the pointer moves.
    vec3 toEye = normalize(vec3(-slant.x, slant.y, 1.0));
    vec3 mirror = normalize(reflect(-toEye, nrm) + vec3(0.0, 0.0, 1.0));
    vec3 lit = texture(matcap, (mirror.xy + tilt) * 0.5 + 0.5, -1.7).rgb;
    // The black liquid only ever shows a reflection, and how strong one is goes by the angle it is
    // seen at. The matcap's sphere was seen head-on; this surface is seen at a slant.
    lit *= pow(fresnel(max(dot(nrm, toEye), 0.0)) / fresnel(mirror.z), 1.0 / 2.2);
    // The pointer's own glint.
    vec2 d = p - m;
    vec3 toLight = normalize(vec3(-d.x, d.y, 240.0));
    vec3 half_ = normalize(toLight + vec3(0.0, 0.0, 1.0));
    float spec = pow(max(dot(nrm, half_), 0.0), 260.0);
    lit += vec3(1.0, 0.97, 0.9) * spec * near * 0.9;
    c = mix(c, lit, clamp(rise / max(length(g) * px.x, 1e-3) + 0.5, 0.0, 1.0));
  }
  c += (grain(gl_FragCoord.xy) - 0.5) / 180.0;
  o = vec4(c, 1.0);
}`;

function shader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
  return s;
}

interface Pass {
  prog: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
}

function pass(gl: WebGL2RenderingContext, frag: string, names: string[]): Pass {
  const prog = gl.createProgram()!;
  gl.attachShader(prog, shader(gl, gl.VERTEX_SHADER, FULLSCREEN));
  gl.attachShader(prog, shader(gl, gl.FRAGMENT_SHADER, frag));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "program");
  const u: Pass["u"] = {};
  for (const n of names) u[n] = gl.getUniformLocation(prog, n);
  return { prog, u };
}

interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
}

function target(gl: WebGL2RenderingContext, w: number, h: number, format: number = gl.RGBA16F, filter: number = gl.LINEAR): Target {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  return { tex, fbo };
}

async function bitmap(url: string): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(url);
  return createImageBitmap(await res.blob(), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
}

async function fetchField(url: string): Promise<Float32Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(url);
  const raw = res.body.pipeThrough(new DecompressionStream("gzip"));
  return decodeField(await new Response(raw).arrayBuffer(), FIELD);
}

/** One tendril: rooted on the logo's edge, its tip on a spring towards the pointer. */
interface Tendril {
  rx: number;
  ry: number;
  tx: number;
  ty: number;
  vx: number;
  vy: number;
  grow: number;
  live: boolean;
  phase: number;
}

export function webglReady(): boolean {
  if (typeof DecompressionStream === "undefined") return false;
  const c = document.createElement("canvas");
  const gl = c.getContext("webgl2");
  const ok = !!gl && (!!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float"));
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return ok;
}

export class LogoStage {
  private gl: WebGL2RenderingContext;
  private wave: Pass;
  private level: Pass;
  private picture: Pass;
  private waves: [Target, Target];
  private buffer: Target | null = null;
  private bw = 0;
  private bh = 0;
  private texPsi: WebGLTexture | null = null;
  private texPlate: WebGLTexture | null = null;
  private texCap: WebGLTexture | null = null;
  private vao: WebGLVertexArrayObject;
  private shore: Shore = { points: new Float32Array() };
  private field: Float32Array = new Float32Array();
  private view = [0, 0, FRAME.w, FRAME.h];
  private inset = 0;
  private frameId = 0;
  private running = false;
  private last = 0;
  private time = 0;
  private lost = false;
  private readonly whole: boolean;
  private readonly filtered: boolean;
  private readonly tendrils: Tendril[];
  private readonly bendData = new Float32Array(TENDRILS * 4);
  private readonly tailData = new Float32Array(TENDRILS * 4);
  // Pointer: where it is, eased, and how present it is.
  private px = FRAME.w / 2;
  private py = FRAME.h / 2;
  private mx = FRAME.w / 2;
  private my = FRAME.h / 2;
  private near = 0;
  private nearTarget = 0;
  private speed = 0;
  private lastSplat = 0;
  private nextDrop = 1.2;
  private waveClock = 0;
  /** Called after the first frame is drawn; the film can then give way. */
  readonly ready: Promise<void>;

  constructor(
    private canvas: HTMLCanvasElement,
    assets: { field: string; plate: string; matcap: string },
    private still = false,
  ) {
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance", preserveDrawingBuffer: false });
    if (!gl) throw new Error("no WebGL2");
    this.gl = gl;
    // The surface's slope is worked out from the level buffer, so whole floats where they can be
    // rendered to: half floats step coarsely enough at these levels to break a highlight into dashes.
    // Not every GPU can filter whole floats, and the view rays land between texels, so then the
    // shaders do.
    this.whole = !!gl.getExtension("EXT_color_buffer_float");
    gl.getExtension("EXT_color_buffer_half_float");
    const smooth = !!gl.getExtension("OES_texture_float_linear");
    this.filtered = smooth || !this.whole;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    this.wave = pass(gl, WAVE, ["prev", "texel", "splat", "drop"]);
    this.level = pass(gl, LEVEL(smooth), ["psi", "wave", "box", "view", "m", "near", "bend", "tail", "arcs", "time"]);
    this.picture = pass(gl, PICTURE(this.filtered), ["level", "plate", "matcap", "texel", "px", "view", "m", "near", "tilt", "seed", "inset"]);
    this.waves = [target(gl, WAVE_W, WAVE_H), target(gl, WAVE_W, WAVE_H)];
    this.tendrils = Array.from({ length: TENDRILS }, (_, i) => ({ rx: 0, ry: 0, tx: 0, ty: 0, vx: 0, vy: 0, grow: 0, live: false, phase: i * 2.4 }));
    canvas.addEventListener("webglcontextlost", this.onLost);
    this.ready = this.load(assets);
  }

  private onLost = (e: Event) => {
    e.preventDefault();
    this.lost = true;
    this.stop();
  };

  private async load(assets: { field: string; plate: string; matcap: string }): Promise<void> {
    const [field, plate, matcap] = await Promise.all([fetchField(assets.field), bitmap(assets.plate), bitmap(assets.matcap)]);
    const gl = this.gl;
    const image = (src: ImageBitmap, wrap: number) => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      return t;
    };
    this.texPlate = image(plate, gl.CLAMP_TO_EDGE);
    this.texCap = image(matcap, gl.CLAMP_TO_EDGE);
    // Where the surface turns fast, one pixel covers a patch of the matcap: mipmaps average it.
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    plate.close();
    matcap.close();
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, FIELD.width, FIELD.height);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, FIELD.width, FIELD.height, gl.RED, gl.FLOAT, flipRows(field, FIELD.width, FIELD.height));
    const filter = gl.getExtension("OES_texture_float_linear") ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.texPsi = t;
    this.field = field;
    this.shore = findShore(field, FIELD.width, FIELD.height, FIELD.box);
  }

  /** Sizes the canvas to the frame's place on screen, at the display's own density, within reason. */
  layout(box: Box, vw: number, vh: number, dpr: number): void {
    const d = Math.min(dpr, vw * dpr > 2880 ? 2880 / vw : dpr);
    const w = Math.max(Math.round(vw * d), 2);
    const h = Math.max(Math.round(vh * d), 2);
    this.canvas.width = w;
    this.canvas.height = h;
    // Which part of the film's frame the window shows.
    this.view = [-box.left / box.scale, -box.top / box.scale, (vw - box.left) / box.scale, (vh - box.top) / box.scale];
    this.inset = box.left > 0.5 || box.top > 0.5 || box.left + box.width < vw - 0.5 || box.top + box.height < vh - 0.5 ? 1 : 0;
    if (w !== this.bw || h !== this.bh) {
      if (this.buffer) {
        this.gl.deleteTexture(this.buffer.tex);
        this.gl.deleteFramebuffer(this.buffer.fbo);
      }
      const gl = this.gl;
      this.buffer = target(gl, w, h, this.whole ? gl.RGBA32F : gl.RGBA16F, this.filtered ? gl.LINEAR : gl.NEAREST);
      this.bw = w;
      this.bh = h;
    }
    if (this.texPsi && !this.running) this.draw();
  }

  /** The pointer, in frame pixels. */
  pointer(x: number, y: number): void {
    const dx = x - this.px;
    const dy = y - this.py;
    this.px = x;
    this.py = y;
    this.speed = Math.min(this.speed + Math.hypot(dx, dy) * 0.012, 1.4);
    this.nearTarget = 1;
  }

  pointerGone(): void {
    this.nearTarget = 0;
  }

  start(): void {
    if (this.running || this.lost || !this.texPsi) return;
    this.running = true;
    this.last = performance.now();
    this.loop(this.last);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.frameId);
  }

  dispose(): void {
    this.stop();
    this.canvas.removeEventListener("webglcontextlost", this.onLost);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  private loop = (now: number) => {
    if (!this.running) return;
    const dt = Math.min((now - this.last) / 1000, 1 / 20);
    this.last = now;
    this.step(dt);
    this.draw();
    this.frameId = requestAnimationFrame(this.loop);
  };

  private step(dt: number): void {
    this.time += dt;
    const k = 1 - Math.exp(-dt / 0.09);
    this.mx += (this.px - this.mx) * k;
    this.my += (this.py - this.my) * k;
    this.near += (this.nearTarget - this.near) * (1 - Math.exp(-dt / 0.3));
    this.speed *= Math.exp(-dt / 0.22);
    this.moveTendrils(dt);
    this.waveClock += dt;
    while (this.waveClock >= WAVE_STEP * 0.9) {
      this.stepWaves();
      this.waveClock -= WAVE_STEP;
    }
  }

  private moveTendrils(dt: number): void {
    const found = this.nearTarget > 0 ? nearestShore(this.shore, this.mx, this.my, TENDRILS, ROOT_GAP, REACH) : [];
    // On the letters, or in the gaps between them, there is nothing to reach across.
    const close = this.levelAt(this.mx, this.my) > 0 || (found.length > 0 && found[0]!.d < CLOSE);
    const roots = close ? [] : found;
    for (const t of this.tendrils) {
      const held = Math.hypot(t.rx - this.mx, t.ry - this.my);
      if (t.live && (held > REACH * 1.25 || close || this.nearTarget === 0)) t.live = false;
    }
    for (const r of roots) {
      if (this.tendrils.some((t) => t.live && Math.hypot(t.rx - r.x, t.ry - r.y) < ROOT_GAP)) continue;
      const free = this.tendrils.find((t) => !t.live && t.grow < 0.04);
      if (!free) break;
      free.live = true;
      free.rx = free.tx = r.x;
      free.ry = free.ty = r.y;
      free.vx = free.vy = 0;
    }
    for (const t of this.tendrils) {
      t.grow += ((t.live ? 1 : 0) - t.grow) * (1 - Math.exp(-dt / (t.live ? 0.16 : 0.1)));
      // It leans towards the pointer, stops short of it, and sways. Each leans its own way, so they
      // spread like soft fingers and never draw together into a point.
      const dx = this.mx - t.rx;
      const dy = this.my - t.ry;
      const far = Math.hypot(dx, dy) || 1;
      const turn = 0.34 * Math.sin(t.phase * 1.9) + 0.12 * Math.sin(this.time * 3.1 + t.phase);
      const length = Math.min(far * 0.84, LENGTH) * t.grow;
      const gx = t.rx + ((dx * Math.cos(turn) - dy * Math.sin(turn)) / far) * length;
      const gy = t.ry + ((dx * Math.sin(turn) + dy * Math.cos(turn)) / far) * length;
      const stiff = 150;
      const damp = 15;
      t.vx += ((gx - t.tx) * stiff - t.vx * damp) * dt;
      t.vy += ((gy - t.ty) * stiff - t.vy * damp) * dt;
      t.tx += t.vx * dt;
      t.ty += t.vy * dt;
    }
  }

  /** The level at rest, for deciding whether the pointer is over the logo. */
  private levelAt(x: number, y: number): number {
    const b = FIELD.box;
    const i = Math.floor(((x - b.x0) / (b.x1 - b.x0)) * FIELD.width);
    const j = Math.floor(((y - b.y0) / (b.y1 - b.y0)) * FIELD.height);
    return i >= 0 && j >= 0 && i < FIELD.width && j < FIELD.height ? this.field[j * FIELD.width + i]! : -1;
  }

  /** A tendril from the logo's edge: one soft curve. */
  private tendril(t: Tendril, at: number): number {
    const bow = 0.16 * Math.sin(t.phase);
    const mx = (t.rx + t.tx) / 2 + (t.ty - t.ry) * bow;
    const my = (t.ry + t.ty) / 2 - (t.tx - t.rx) * bow;
    this.bendData.set([t.rx, t.ry, mx, my], at * 4);
    this.tailData.set([t.tx, t.ty, t.grow, t.phase], at * 4);
    return at + 1;
  }

  private stepWaves(): void {
    const gl = this.gl;
    const [a, b] = this.waves;
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
    gl.viewport(0, 0, WAVE_W, WAVE_H);
    gl.useProgram(this.wave.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, a.tex);
    gl.uniform1i(this.wave.u.prev!, 0);
    gl.uniform2f(this.wave.u.texel!, 1 / WAVE_W, 1 / WAVE_H);
    // The wake: strength follows the pointer's speed.
    const strength = this.speed * 11 * (this.time - this.lastSplat > 0.016 ? 1 : 0);
    if (strength > 0) this.lastSplat = this.time;
    gl.uniform4f(this.wave.u.splat!, this.mx / FRAME.w, 1 - this.my / FRAME.h, 0.016, strength);
    // A slow drip, somewhere on the logo, every couple of seconds.
    let dx = 0;
    let dy = 0;
    let ds = 0;
    if (this.time > this.nextDrop && this.shore.points.length) {
      this.nextDrop = this.time + 1.6 + Math.random() * 1.8;
      const i = Math.floor((Math.random() * this.shore.points.length) / 2) * 2;
      dx = this.shore.points[i]! / FRAME.w;
      dy = 1 - this.shore.points[i + 1]! / FRAME.h;
      ds = 6;
    }
    gl.uniform4f(this.wave.u.drop!, dx, dy, 0.022, ds);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.waves = [b, a];
  }

  private draw(): void {
    const gl = this.gl;
    if (!this.buffer || !this.texPsi) return;
    let n = 0;
    for (const t of this.tendrils) if (t.grow > 0.02) n = this.tendril(t, n);
    // Level.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.buffer.fbo);
    gl.viewport(0, 0, this.bw, this.bh);
    const L = this.level;
    gl.useProgram(L.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texPsi);
    gl.uniform1i(L.u.psi!, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.waves[0].tex);
    gl.uniform1i(L.u.wave!, 1);
    const box = FIELD.box;
    gl.uniform4f(L.u.box!, box.x0, box.y0, box.x1, box.y1);
    gl.uniform4f(L.u.view!, this.view[0]!, this.view[1]!, this.view[2]!, this.view[3]!);
    gl.uniform2f(L.u.m!, this.mx, this.my);
    gl.uniform1f(L.u.near!, this.still ? 0 : this.near);
    gl.uniform4fv(L.u.bend!, this.bendData);
    gl.uniform4fv(L.u.tail!, this.tailData);
    gl.uniform1i(L.u.arcs!, n);
    gl.uniform1f(L.u.time!, this.time);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // Picture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.bw, this.bh);
    const P = this.picture;
    gl.useProgram(P.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.buffer.tex);
    gl.uniform1i(P.u.level!, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texPlate);
    gl.uniform1i(P.u.plate!, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.texCap);
    gl.uniform1i(P.u.matcap!, 2);
    gl.uniform2f(P.u.texel!, 1 / this.bw, 1 / this.bh);
    const pw = (this.view[2]! - this.view[0]!) / this.bw;
    const ph = (this.view[3]! - this.view[1]!) / this.bh;
    gl.uniform2f(P.u.px!, pw, ph);
    gl.uniform4f(P.u.view!, this.view[0]!, this.view[1]!, this.view[2]!, this.view[3]!);
    gl.uniform2f(P.u.m!, this.mx, this.my);
    gl.uniform1f(P.u.near!, this.still ? 0 : this.near);
    const nearness = this.still ? 0 : this.near;
    gl.uniform2f(P.u.tilt!, ((this.mx - FRAME.w / 2) / FRAME.w) * 0.1 * nearness, ((FRAME.h / 2 - this.my) / FRAME.h) * 0.1 * nearness);
    gl.uniform1f(P.u.seed!, this.time % 1);
    gl.uniform1f(P.u.inset!, this.inset);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

/** WebGL's first row is the picture's bottom. */
function flipRows(data: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(data.length);
  for (let y = 0; y < h; y++) out.set(data.subarray(y * w, (y + 1) * w), (h - 1 - y) * w);
  return out;
}
