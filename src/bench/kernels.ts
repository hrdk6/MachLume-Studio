/**
 * WGSL sources for the microbenchmarks. Each kernel writes a result that depends on every
 * input it reads, so the shader compiler cannot remove the work (dead-code elimination).
 * Sizes and FLOP/byte counts per dispatch live next to each kernel and are unit-tested.
 */

export type Precision = "f32" | "f16";

const enableF16 = (p: Precision) => (p === "f16" ? "enable f16;\n" : "");

/* ------------------------------------------------------------------ fill */

/** Deterministic pseudo-random fill on the GPU (no large CPU->GPU copies, no constant data). */
export function fillKernel(kind: "f32" | "f16" | "u32"): string {
  const elem = kind === "u32" ? "u32" : kind;
  const value =
    kind === "u32"
      ? "h"
      : // Values in [-0.5, 0.5): small enough that GEMM sums never overflow f16.
        `${elem}(f32(h & 0xffffu) / 65536.0 - 0.5)`;
  return `${enableF16(kind === "f16" ? "f16" : "f32")}
@group(0) @binding(0) var<storage, read_write> buf: array<${elem}>;
@group(0) @binding(1) var<uniform> P: vec4<u32>; // x = element count, y = seed, z = row stride for 2-D grids
fn hash(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x + gid.y * P.z;
  if (i >= P.x) { return; }
  let h = hash(i ^ P.y);
  buf[i] = ${value};
}`;
}

/* ------------------------------------------------------------------ FMA peak */

export const FMA_WG = 256;
export const FMA_ITERS = 256;
/** 8 independent vec4 chains x 4 unrolled steps x 4 lanes x 2 FLOP = 256 FLOP per iteration. */
export const FMA_FLOP_PER_ITER = 8 * 4 * 4 * 2;

export function fmaKernel(p: Precision): string {
  const v = `vec4<${p}>`;
  const chains = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const step = chains.map((c) => `${c} = fma(${c}, m, k);`).join(" ");
  return `${enableF16(p)}
struct Params { mul: f32, add: f32, iters: u32, pad: u32 }
@group(0) @binding(0) var<storage, read_write> out: array<${v}>;
@group(0) @binding(1) var<uniform> P: Params;
@compute @workgroup_size(${FMA_WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let s = ${p}(f32(gid.x & 1023u) * 0.0009765625);
  var a = ${v}(s, s + ${p}(0.01), s + ${p}(0.02), s + ${p}(0.03));
  var b = a + ${v}(${p}(0.1)); var c = a + ${v}(${p}(0.2)); var d = a + ${v}(${p}(0.3));
  var e = a + ${v}(${p}(0.4)); var f = a + ${v}(${p}(0.5)); var g = a + ${v}(${p}(0.6)); var h = a + ${v}(${p}(0.7));
  // m and k come from a uniform so the chain cannot be constant-folded.
  // With m < 1 and k > 0 every chain converges to k / (1 - m): values stay finite in f16.
  let m = ${v}(${p}(P.mul));
  let k = ${v}(${p}(P.add));
  for (var it = 0u; it < P.iters; it = it + 1u) {
    ${step}
    ${step}
    ${step}
    ${step}
  }
  out[gid.x] = a + b + c + d + e + f + g + h;
}`;
}

export function fmaFlops(workgroups: number, iters = FMA_ITERS): number {
  return workgroups * FMA_WG * iters * FMA_FLOP_PER_ITER;
}

/* ------------------------------------------------------------------ tiled GEMM */

const acc = (i: number, h: number) => `c${i}_${h}`;

/** Output tile edge; matrix sizes must be multiples of this. */
export const GEMM_TILE = 128;
const GEMM_BK = 16;

/**
 * C[M x N] = A[M x K] * B[K x N], row-major, sizes multiples of 128.
 * Register-blocked: 16x16 threads per 128x128 output tile, each thread owns an 8x8 block held in
 * 16 vec4 accumulators (rows lid.y*4+{0..3} and 64+lid.y*4+{0..3}; the same split for columns,
 * which keeps workgroup-memory reads conflict-free). Per k step a thread does 64 FMAs for
 * 4 vec4 workgroup loads. A/B tiles (128 x 16 each) are staged in workgroup memory
 * (16 KiB in f32, the WebGPU minimum limit). The inner code is unrolled at generation time
 * so accumulators stay in registers.
 */
export function gemmKernel(p: Precision): string {
  const v = `vec4<${p}>`;
  const lines: string[] = [];
  const decl = Array.from({ length: 8 }, (_, i) => `var ${acc(i, 0)} = ${v}(); var ${acc(i, 1)} = ${v}();`).join("\n  ");
  const comps = ["x", "y", "z", "w"];
  for (let i = 0; i < 8; i++) {
    const a = `${i < 4 ? "a0" : "a1"}.${comps[i % 4]}`;
    lines.push(`${acc(i, 0)} = fma(${v}(${a}), b0, ${acc(i, 0)}); ${acc(i, 1)} = fma(${v}(${a}), b1, ${acc(i, 1)});`);
  }
  const loads = [0, 1]
    .map(
      (l) => `{
      let q = tid + ${l * 256}u;
      let r = q / 4u; let kq = q % 4u;
      let a = A[((row0 + r) * K + k0) / 4u + kq];
      let ai = r / 4u; let ac = r % 4u;
      As[(kq * 4u + 0u) * 32u + ai][ac] = a.x;
      As[(kq * 4u + 1u) * 32u + ai][ac] = a.y;
      As[(kq * 4u + 2u) * 32u + ai][ac] = a.z;
      As[(kq * 4u + 3u) * 32u + ai][ac] = a.w;
      let kb = q / 32u; let nq = q % 32u;
      Bs[kb * 32u + nq] = B[((k0 + kb) * N + col0) / 4u + nq];
    }`,
    )
    .join("\n    ");
  const stores = Array.from({ length: 8 }, (_, i) => {
    const row = i < 4 ? `row0 + lid.y * 4u + ${i}u` : `row0 + 64u + lid.y * 4u + ${i - 4}u`;
    return `C[((${row}) * N + col0) / 4u + lid.x] = ${acc(i, 0)}; C[((${row}) * N + col0) / 4u + lid.x + 16u] = ${acc(i, 1)};`;
  }).join("\n  ");
  return `${enableF16(p)}
const BK = ${GEMM_BK}u;
@group(0) @binding(0) var<storage, read> A: array<${v}>;
@group(0) @binding(1) var<storage, read> B: array<${v}>;
@group(0) @binding(2) var<storage, read_write> C: array<${v}>;
@group(0) @binding(3) var<uniform> dims: vec4<u32>; // M, N, K
var<workgroup> As: array<${v}, 512>; // [BK][128 rows / 4]
var<workgroup> Bs: array<${v}, 512>; // [BK][128 cols / 4]
@compute @workgroup_size(16, 16)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
  let N = dims.y; let K = dims.z;
  let row0 = wg.y * ${GEMM_TILE}u; let col0 = wg.x * ${GEMM_TILE}u;
  let tid = lid.y * 16u + lid.x;
  ${decl}
  for (var k0 = 0u; k0 < K; k0 = k0 + BK) {
    ${loads}
    workgroupBarrier();
    for (var k = 0u; k < BK; k = k + 1u) {
      let a0 = As[k * 32u + lid.y];
      let a1 = As[k * 32u + lid.y + 16u];
      let b0 = Bs[k * 32u + lid.x];
      let b1 = Bs[k * 32u + lid.x + 16u];
      ${lines.join("\n      ")}
    }
    workgroupBarrier();
  }
  ${stores}
}`;
}

export function gemmFlops(n: number): number {
  return 2 * n ** 3;
}

/* ------------------------------------------------------------------ streaming bandwidth */

export const STREAM_WG = 256;

/** Grid-stride read of vec4<f32>; each thread writes its partial sum (one vec4) so reads stay live. */
export const readKernel = `
@group(0) @binding(0) var<storage, read> src: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> out: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> P: vec4<u32>; // x = vec4 count
@compute @workgroup_size(${STREAM_WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let stride = nwg.x * ${STREAM_WG}u;
  var acc = vec4<f32>(0.0);
  for (var i = gid.x; i < P.x; i = i + stride) { acc = acc + src[i]; }
  out[gid.x] = acc;
}`;

/** Grid-stride copy of vec4<f32>: every byte is read once and written once. */
export const copyKernel = `
@group(0) @binding(0) var<storage, read> src: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> P: vec4<u32>;
@compute @workgroup_size(${STREAM_WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let stride = nwg.x * ${STREAM_WG}u;
  for (var i = gid.x; i < P.x; i = i + stride) { dst[i] = src[i]; }
}`;

/* ------------------------------------------------------------------ GEMV (decode shape) */

export const GEMV_COLS = 4096;
export const GEMV_ROWS_PER_WG = 4;
const GEMV_THREADS_PER_ROW = 64;

/**
 * y = W x with W [rows x 4096]. A 256-thread workgroup handles 4 rows (64 threads per row);
 * each thread reads vec4s with a 64-wide stride (coalesced), then a shared-memory tree
 * reduction produces one output per row. Accumulation is f32 for both precisions.
 */
export function gemvKernel(p: Precision): string {
  const vecs = GEMV_COLS / 4;
  return `${enableF16(p)}
@group(0) @binding(0) var<storage, read> W: array<vec4<${p}>>;
@group(0) @binding(1) var<storage, read> x: array<vec4<${p}>>;
@group(0) @binding(2) var<storage, read_write> y: array<f32>;
@group(0) @binding(3) var<uniform> P: vec4<u32>; // x = rows
var<workgroup> partial: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let local_row = lid.x / ${GEMV_THREADS_PER_ROW}u;
  let lane = lid.x % ${GEMV_THREADS_PER_ROW}u;
  let row = (wg.x + wg.y * nwg.x) * ${GEMV_ROWS_PER_WG}u + local_row;
  var acc = 0.0;
  if (row < P.x) {
    let base = row * ${vecs}u;
    for (var c = lane; c < ${vecs}u; c = c + ${GEMV_THREADS_PER_ROW}u) {
      acc = acc + dot(vec4<f32>(W[base + c]), vec4<f32>(x[c]));
    }
  }
  partial[lid.x] = acc;
  workgroupBarrier();
  for (var s = ${GEMV_THREADS_PER_ROW / 2}u; s > 0u; s = s >> 1u) {
    if (lane < s) { partial[lid.x] = partial[lid.x] + partial[lid.x + s]; }
    workgroupBarrier();
  }
  if (lane == 0u && row < P.x) { y[row] = partial[lid.x]; }
}`;
}

/**
 * 4-bit GEMV in the MLC q4 layout: 8 int4 weights per u32, symmetric with implicit offset 7,
 * one scale per group of 32 (one vec4<u32>). Scales are f16 when available (q4f16_1) else f32
 * (q4f32_1). Measures how fast packed weights + scales can be streamed *including* unpacking.
 */
export const GEMV_Q4_ROWS_PER_WG = 16;

/**
 * Each thread handles 4 rows for the same column group, so every activation load (8 vec4 for a
 * 32-weight group) is reused across 4 rows; without that, activation traffic from cache is 8x the
 * packed-weight traffic and the kernel measures cache bandwidth instead of DRAM bandwidth.
 */
export function gemvQ4Kernel(scale: Precision): string {
  const groups = GEMV_COLS / 32;
  const rows = [0, 1, 2, 3];
  return `${enableF16(scale)}
@group(0) @binding(0) var<storage, read> Wq: array<vec4<u32>>;
@group(0) @binding(1) var<storage, read> S: array<${scale}>;
@group(0) @binding(2) var<storage, read> x: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> y: array<f32>;
@group(0) @binding(4) var<uniform> P: vec4<u32>; // x = rows (multiple of 16)
var<workgroup> partial: array<f32, 1024>;
fn nib(w: u32, sh: u32) -> vec4<f32> {
  return vec4<f32>(vec4<u32>(w >> sh, w >> (sh + 4u), w >> (sh + 8u), w >> (sh + 12u)) & vec4<u32>(15u)) - vec4<f32>(7.0);
}
fn dq(w: vec4<u32>, s: f32, xs: array<vec4<f32>, 8>) -> f32 {
  return s * (dot(nib(w.x, 0u), xs[0]) + dot(nib(w.x, 16u), xs[1]) + dot(nib(w.y, 0u), xs[2]) + dot(nib(w.y, 16u), xs[3])
            + dot(nib(w.z, 0u), xs[4]) + dot(nib(w.z, 16u), xs[5]) + dot(nib(w.w, 0u), xs[6]) + dot(nib(w.w, 16u), xs[7]));
}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let lane = lid.x % 64u;
  let rg = lid.x / 64u;
  let r0 = (wg.x + wg.y * nwg.x) * ${GEMV_Q4_ROWS_PER_WG}u + rg * 4u;
  let valid = r0 < P.x;
  ${rows.map((i) => `var acc${i} = 0.0;`).join(" ")}
  for (var g = lane; g < ${groups}u; g = g + 64u) {
    if (valid) {
      let xb = g * 8u;
      let xs = array<vec4<f32>, 8>(x[xb], x[xb + 1u], x[xb + 2u], x[xb + 3u], x[xb + 4u], x[xb + 5u], x[xb + 6u], x[xb + 7u]);
      ${rows.map((i) => `acc${i} = acc${i} + dq(Wq[(r0 + ${i}u) * ${groups}u + g], f32(S[(r0 + ${i}u) * ${groups}u + g]), xs);`).join("\n      ")}
    }
  }
  ${rows.map((i) => `partial[(rg * 4u + ${i}u) * 64u + lane] = acc${i};`).join(" ")}
  workgroupBarrier();
  for (var s = 32u; s > 0u; s = s >> 1u) {
    if (lane < s) {
      ${rows.map((i) => `partial[(rg * 4u + ${i}u) * 64u + lane] = partial[(rg * 4u + ${i}u) * 64u + lane] + partial[(rg * 4u + ${i}u) * 64u + lane + s];`).join("\n      ")}
    }
    workgroupBarrier();
  }
  if (lane == 0u && valid) {
    ${rows.map((i) => `y[r0 + ${i}u] = partial[(rg * 4u + ${i}u) * 64u];`).join(" ")}
  }
}`;
}

/** Bytes a GEMV dispatch moves: the whole matrix (dominant) + x + y. */
export function gemvBytes(rows: number, bytesPerWeight: number, xBytes: number): number {
  return rows * GEMV_COLS * bytesPerWeight + GEMV_COLS * xBytes + rows * 4;
}

/* ------------------------------------------------------------------ dispatch overhead */

/** Near-empty kernel with one storage and one uniform binding (engines pass shape arguments as uniforms). */
export const tinyKernel = `
@group(0) @binding(0) var<storage, read_write> out: array<u32>;
@group(0) @binding(1) var<uniform> P: vec4<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) { out[gid.x] = out[gid.x] + gid.x + P.x; }`;
