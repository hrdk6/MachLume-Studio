/**
 * Memory layout, data generation and reference results for the CPU kernels (kernels.wat).
 * Shared by the benchmark worker and the unit tests, so the kernels are checked against plain
 * JavaScript on exactly the data they are timed on.
 */

export type CpuKernel = "fma" | "sum" | "gemv-f32" | "gemv-q8" | "gemv-q4";

/** ggml block sizes: 32 weights per block, fp16 scale first. */
export const QK = 32;
export const Q8_BLOCK_BYTES = 34;
export const Q4_BLOCK_BYTES = 18;
/** FLOPs per iteration of fma_f32: 2 steps x 8 chains x 4 lanes x (mul + add). */
export const FMA_FLOP_PER_ITER = 128;

/** Byte offsets inside a worker's memory: fp16 table, then the vector, then the matrix / stream buffer. */
export const TABLE_OFFSET = 0;
export const TABLE_BYTES = 65536 * 4;
export const X_OFFSET = TABLE_BYTES;
/** Room for a vector of up to 16384 f32 values (or q8_0 blocks of the same length). */
export const X_BYTES = 16384 * 4 + 64;
export const W_OFFSET = X_OFFSET + X_BYTES;

export function f16ToF32(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

/** Round-to-nearest f32 -> fp16 bits, for positive normal values (all the scales used here). */
export function f32ToF16(x: number): number {
  const e = Math.floor(Math.log2(x));
  const f = Math.round((x / 2 ** e - 1) * 1024);
  return f === 1024 ? ((e + 16) << 10) : ((e + 15) << 10) | f;
}

export function writeF16Table(mem: ArrayBuffer): void {
  const t = new Float32Array(mem, TABLE_OFFSET, 65536);
  for (let h = 0; h < 65536; h++) t[h] = f16ToF32(h);
}

/** xorshift32: fast and deterministic, so every device times the same data. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 0x9e3779b9;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
}

/** Values in [-1, 1): no NaN, infinities or denormals (denormals would slow some CPUs down). */
export function fillF32(mem: ArrayBuffer, offset: number, count: number, seed: number): void {
  const a = new Float32Array(mem, offset, count);
  const r = rng(seed);
  for (let i = 0; i < count; i++) a[i] = (r() / 2 ** 31 - 1) * 0.999;
}

/** Random quantized values with valid fp16 scales in [0.002, 0.004]. */
function fillBlocks(mem: ArrayBuffer, offset: number, blocks: number, blockBytes: number, seed: number): void {
  const bytes = new Uint8Array(mem, offset, blocks * blockBytes);
  const r = rng(seed);
  const words = Math.floor(bytes.length / 4);
  const view = new DataView(mem, offset, blocks * blockBytes);
  if (offset % 4 === 0) {
    const u = new Uint32Array(mem, offset, words);
    for (let i = 0; i < words; i++) u[i] = r();
  } else {
    for (let i = 0; i < words; i++) view.setUint32(i * 4, r(), true);
  }
  for (let i = words * 4; i < bytes.length; i++) bytes[i] = r() & 0xff;
  for (let b = 0; b < blocks; b++) view.setUint16(b * blockBytes, f32ToF16(0.002 + (r() / 2 ** 32) * 0.002), true);
}

export function fillQ8(mem: ArrayBuffer, offset: number, blocks: number, seed: number): void {
  fillBlocks(mem, offset, blocks, Q8_BLOCK_BYTES, seed);
}

export function fillQ4(mem: ArrayBuffer, offset: number, blocks: number, seed: number): void {
  fillBlocks(mem, offset, blocks, Q4_BLOCK_BYTES, seed);
}

/* ------------------------------------------------------------------ references */

export function refSum(mem: ArrayBuffer, offset: number, bytes: number): number {
  const a = new Float32Array(mem, offset, bytes / 4);
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]!;
  return s;
}

export function refGemvF32(mem: ArrayBuffer, rows: number, n: number): number {
  const w = new Float32Array(mem, W_OFFSET, rows * n);
  const x = new Float32Array(mem, X_OFFSET, n);
  let tot = 0;
  for (let r = 0; r < rows; r++) {
    let acc = 0;
    for (let k = 0; k < n; k++) acc += w[r * n + k]! * x[k]!;
    tot += acc;
  }
  return tot;
}

export function refGemvQ8(mem: ArrayBuffer, rows: number, nb: number): number {
  const v = new DataView(mem);
  let tot = 0;
  for (let r = 0; r < rows; r++) {
    for (let b = 0; b < nb; b++) {
      const w = W_OFFSET + (r * nb + b) * Q8_BLOCK_BYTES;
      const x = X_OFFSET + b * Q8_BLOCK_BYTES;
      let dot = 0;
      for (let j = 0; j < QK; j++) dot += v.getInt8(w + 2 + j) * v.getInt8(x + 2 + j);
      tot += dot * f16ToF32(v.getUint16(w, true)) * f16ToF32(v.getUint16(x, true));
    }
  }
  return tot;
}

export function refGemvQ4(mem: ArrayBuffer, rows: number, nb: number): number {
  const v = new DataView(mem);
  let tot = 0;
  for (let r = 0; r < rows; r++) {
    for (let b = 0; b < nb; b++) {
      const w = W_OFFSET + (r * nb + b) * Q4_BLOCK_BYTES;
      const x = X_OFFSET + b * Q8_BLOCK_BYTES;
      let dot = 0;
      for (let j = 0; j < 16; j++) {
        const q = v.getUint8(w + 2 + j);
        dot += ((q & 15) - 8) * v.getInt8(x + 2 + j) + ((q >> 4) - 8) * v.getInt8(x + 2 + 16 + j);
      }
      tot += dot * f16ToF32(v.getUint16(w, true)) * f16ToF32(v.getUint16(x, true));
    }
  }
  return tot;
}

/* ------------------------------------------------------------------ shapes and work */

export interface KernelShape {
  kernel: CpuKernel;
  /** Matrix rows (gemv), or unused. */
  rows: number;
  /** Columns in elements (gemv), bytes (sum), or iterations per call (fma). */
  cols: number;
}

/** Bytes of memory the shape needs above W_OFFSET. */
export function shapeBytes(s: KernelShape): number {
  switch (s.kernel) {
    case "fma":
      return 0;
    case "sum":
      return s.cols;
    case "gemv-f32":
      return s.rows * s.cols * 4;
    case "gemv-q8":
      return (s.rows * s.cols * Q8_BLOCK_BYTES) / QK;
    case "gemv-q4":
      return (s.rows * s.cols * Q4_BLOCK_BYTES) / QK;
  }
}

/** Work done by one call with `reps` repetitions: FLOPs (multiply-add = 2) and matrix bytes read. */
export function shapeWork(s: KernelShape, reps: number): { flops: number; bytes: number } {
  if (s.kernel === "fma") return { flops: s.cols * FMA_FLOP_PER_ITER * reps, bytes: 0 };
  if (s.kernel === "sum") return { flops: (s.cols / 4) * reps, bytes: s.cols * reps };
  return { flops: 2 * s.rows * s.cols * reps, bytes: shapeBytes(s) * reps };
}

/** Rows of a gemv matrix with `cols` columns that fill about `bytes`. */
export function rowsFor(kernel: "gemv-f32" | "gemv-q8" | "gemv-q4", cols: number, bytes: number): number {
  const rowBytes = shapeBytes({ kernel, rows: 1, cols });
  return Math.max(1, Math.floor(bytes / rowBytes));
}
