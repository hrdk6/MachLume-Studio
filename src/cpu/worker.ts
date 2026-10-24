/// <reference lib="webworker" />
/**
 * One CPU benchmark thread. Each worker owns its own WebAssembly memory and instance, so threads
 * never share data (no SharedArrayBuffer needed). The main thread starts every worker on the same
 * sample at the same time and aggregates their timings.
 */
import {
  fillF32,
  fillQ4,
  fillQ8,
  refGemvF32,
  refGemvQ4,
  refGemvQ8,
  refSum,
  shapeBytes,
  TABLE_OFFSET,
  W_OFFSET,
  writeF16Table,
  X_OFFSET,
  type KernelShape,
} from "./layout";

type Kernels = {
  fma_f32: (iters: number, m: number, a: number) => number;
  sum_f32: (ptr: number, bytes: number, reps: number) => number;
  gemv_f32: (pw: number, px: number, rows: number, n: number, reps: number) => number;
  gemv_q8: (pw: number, px: number, tab: number, rows: number, nb: number, reps: number) => number;
  gemv_q4: (pw: number, px: number, tab: number, rows: number, nb: number, reps: number) => number;
};

export type CpuWorkerRequest =
  | { op: "init"; wasm: ArrayBuffer }
  | { op: "setup"; shape: KernelShape; seed: number }
  | { op: "time"; reps: number }
  | { op: "check" };

export type CpuWorkerResponse =
  | { ok: true; seconds?: number; value?: number; want?: number }
  | { ok: false; error: string; oom?: boolean };

let kernels: Kernels | null = null;
let memory: WebAssembly.Memory | null = null;
let module: WebAssembly.Module | null = null;
let shape: KernelShape | null = null;

/** Grow (or recreate) memory so the shape fits above W_OFFSET. */
async function ensureMemory(bytes: number): Promise<void> {
  const need = Math.ceil((W_OFFSET + bytes) / 65536) + 1;
  if (memory && memory.buffer.byteLength / 65536 >= need) return;
  if (memory) {
    memory.grow(need - memory.buffer.byteLength / 65536);
  } else {
    memory = new WebAssembly.Memory({ initial: need });
  }
  const inst = await WebAssembly.instantiate(module!, { env: { mem: memory } });
  kernels = inst.exports as unknown as Kernels;
  writeF16Table(memory.buffer);
}

function run(reps: number): number {
  const k = kernels!;
  const s = shape!;
  switch (s.kernel) {
    case "fma":
      return k.fma_f32(s.cols * reps, 0.999, 0.001);
    case "sum":
      return k.sum_f32(W_OFFSET, s.cols, reps);
    case "gemv-f32":
      return k.gemv_f32(W_OFFSET, X_OFFSET, s.rows, s.cols, reps);
    case "gemv-q8":
      return k.gemv_q8(W_OFFSET, X_OFFSET, TABLE_OFFSET, s.rows, s.cols / 32, reps);
    case "gemv-q4":
      return k.gemv_q4(W_OFFSET, X_OFFSET, TABLE_OFFSET, s.rows, s.cols / 32, reps);
  }
}

function reference(): number | undefined {
  const s = shape!;
  const buf = memory!.buffer;
  switch (s.kernel) {
    case "sum":
      return refSum(buf, W_OFFSET, s.cols);
    case "gemv-f32":
      return refGemvF32(buf, s.rows, s.cols);
    case "gemv-q8":
      return refGemvQ8(buf, s.rows, s.cols / 32);
    case "gemv-q4":
      return refGemvQ4(buf, s.rows, s.cols / 32);
    default:
      return undefined;
  }
}

self.onmessage = async (ev: MessageEvent<CpuWorkerRequest>) => {
  const msg = ev.data;
  const reply = (r: CpuWorkerResponse) => self.postMessage(r);
  try {
    if (msg.op === "init") {
      module = await WebAssembly.compile(msg.wasm);
      await ensureMemory(0);
      reply({ ok: true });
    } else if (msg.op === "setup") {
      shape = msg.shape;
      const bytes = shapeBytes(shape);
      await ensureMemory(bytes);
      const buf = memory!.buffer;
      if (shape.kernel === "sum" || shape.kernel === "gemv-f32") fillF32(buf, W_OFFSET, bytes / 4, msg.seed);
      if (shape.kernel === "gemv-f32") fillF32(buf, X_OFFSET, shape.cols, msg.seed + 1);
      if (shape.kernel === "gemv-q8" || shape.kernel === "gemv-q4") fillQ8(buf, X_OFFSET, shape.cols / 32, msg.seed + 1);
      if (shape.kernel === "gemv-q8") fillQ8(buf, W_OFFSET, (shape.rows * shape.cols) / 32, msg.seed);
      if (shape.kernel === "gemv-q4") fillQ4(buf, W_OFFSET, (shape.rows * shape.cols) / 32, msg.seed);
      reply({ ok: true });
    } else if (msg.op === "time") {
      const t0 = performance.now();
      const value = run(msg.reps);
      const seconds = (performance.now() - t0) / 1e3;
      reply({ ok: true, seconds, value });
    } else if (msg.op === "check") {
      reply({ ok: true, value: run(1), want: reference() });
    }
  } catch (e) {
    const err = e as Error;
    reply({ ok: false, error: err?.message ?? String(e), oom: err instanceof RangeError || /memory|allocation/i.test(err?.message ?? "") });
  }
};
