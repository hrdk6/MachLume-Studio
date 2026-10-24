import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  f16ToF32,
  f32ToF16,
  fillF32,
  fillQ4,
  fillQ8,
  refGemvF32,
  refGemvQ4,
  refGemvQ8,
  refSum,
  shapeBytes,
  shapeWork,
  TABLE_OFFSET,
  W_OFFSET,
  writeF16Table,
  X_OFFSET,
} from "../../src/cpu/layout";

type Kernels = {
  fma_f32: (iters: number, m: number, a: number) => number;
  sum_f32: (ptr: number, bytes: number, reps: number) => number;
  gemv_f32: (pw: number, px: number, rows: number, n: number, reps: number) => number;
  gemv_q8: (pw: number, px: number, tab: number, rows: number, nb: number, reps: number) => number;
  gemv_q4: (pw: number, px: number, tab: number, rows: number, nb: number, reps: number) => number;
};

async function load(bytes: number) {
  const mem = new WebAssembly.Memory({ initial: Math.ceil((W_OFFSET + bytes) / 65536) + 1 });
  const wasm = readFileSync(new URL("../../src/cpu/kernels.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(wasm, { env: { mem } });
  writeF16Table(mem.buffer);
  return { mem, k: instance.exports as unknown as Kernels };
}

const close = (got: number, want: number) => expect(Math.abs(got - want) / Math.max(1, Math.abs(want))).toBeLessThan(1e-3);

describe("fp16 helpers", () => {
  it("round-trips the scales used for blocks", () => {
    for (const x of [0.002, 0.0025, 0.003, 0.0039]) expect(Math.abs(f16ToF32(f32ToF16(x)) - x) / x).toBeLessThan(1e-3);
    expect(f16ToF32(0x3c00)).toBe(1);
    expect(f16ToF32(0xc000)).toBe(-2);
  });
});

describe("CPU kernels match JavaScript references", () => {
  it("fma_f32 converges and is finite", async () => {
    const { k } = await load(0);
    const v = k.fma_f32(1000, 0.999, 0.001);
    expect(Number.isFinite(v)).toBe(true);
    // every lane approaches the fixed point a / (1 - m) = 1
    expect(v).toBeGreaterThan(30);
    expect(v).toBeLessThan(40);
  });

  it("sum_f32 sums a buffer, repeated", async () => {
    const bytes = 64 * 1024;
    const { mem, k } = await load(bytes);
    fillF32(mem.buffer, W_OFFSET, bytes / 4, 7);
    close(k.sum_f32(W_OFFSET, bytes, 3), 3 * refSum(mem.buffer, W_OFFSET, bytes));
  });

  it("gemv_f32 equals the reference", async () => {
    const rows = 16;
    const n = 1024;
    const { mem, k } = await load(shapeBytes({ kernel: "gemv-f32", rows, cols: n }));
    fillF32(mem.buffer, X_OFFSET, n, 3);
    fillF32(mem.buffer, W_OFFSET, rows * n, 5);
    close(k.gemv_f32(W_OFFSET, X_OFFSET, rows, n, 2), 2 * refGemvF32(mem.buffer, rows, n));
  });

  it("gemv_q8 (q8_0 x q8_0) equals the reference", async () => {
    const rows = 16;
    const nb = 32;
    const { mem, k } = await load(shapeBytes({ kernel: "gemv-q8", rows, cols: nb * 32 }));
    fillQ8(mem.buffer, X_OFFSET, nb, 3);
    fillQ8(mem.buffer, W_OFFSET, rows * nb, 9);
    close(k.gemv_q8(W_OFFSET, X_OFFSET, TABLE_OFFSET, rows, nb, 1), refGemvQ8(mem.buffer, rows, nb));
  });

  it("gemv_q4 (q4_0 x q8_0) equals the reference", async () => {
    const rows = 16;
    const nb = 32;
    const { mem, k } = await load(shapeBytes({ kernel: "gemv-q4", rows, cols: nb * 32 }));
    fillQ8(mem.buffer, X_OFFSET, nb, 3);
    fillQ4(mem.buffer, W_OFFSET, rows * nb, 11);
    close(k.gemv_q4(W_OFFSET, X_OFFSET, TABLE_OFFSET, rows, nb, 1), refGemvQ4(mem.buffer, rows, nb));
  });
});

describe("work accounting", () => {
  it("counts FLOPs and bytes per call", () => {
    expect(shapeWork({ kernel: "fma", rows: 0, cols: 10 }, 2).flops).toBe(2560);
    expect(shapeWork({ kernel: "gemv-q4", rows: 4, cols: 64 }, 1)).toEqual({ flops: 512, bytes: 4 * 2 * 18 });
    expect(shapeWork({ kernel: "gemv-q8", rows: 4, cols: 64 }, 1).bytes).toBe(4 * 2 * 34);
  });
});
