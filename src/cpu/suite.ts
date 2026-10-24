import wasmUrl from "./kernels.wasm?url";
import { BenchError } from "../bench/gpu";
import { summarize, median } from "../bench/stats";
import type { SuiteOutput } from "../bench/suite";
import type { BenchResult, Ceilings, Stat, ThermalCheck } from "../bench/types";
import { HIDDEN_MESSAGE, visibilityGuard } from "../bench/visibility";
import { rowsFor, shapeWork, type KernelShape } from "./layout";
import type { CpuWorkerRequest, CpuWorkerResponse } from "./worker";

/**
 * Threads the CPU engine (wllama / llama.cpp) will use: half the logical cores when the page is
 * cross-origin isolated (WebAssembly threads need SharedArrayBuffer), otherwise one. The benchmarks
 * run on exactly this many threads so the ceilings describe what the engine can use.
 */
export function cpuThreads(): number {
  const isolated = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated && typeof SharedArrayBuffer !== "undefined";
  if (!isolated) return 1;
  return Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2));
}

/** WebAssembly SIMD (128-bit) support, required by the kernels and by the CPU engine. */
export function cpuSimdSupported(): boolean {
  try {
    // (module (func (result v128) (v128.const i32x4 0 0 0 0)))
    return WebAssembly.validate(
      new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 22, 1, 20, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11]),
    );
  } catch {
    return false;
  }
}

export interface CpuSuiteOptions {
  reps: number;
  budgetS: number;
  /** Total working set for the bandwidth tests, split across threads (MiB). */
  streamMiB: number;
  threads: number;
  signal: AbortSignal;
  onProgress: (p: { fraction: number; label: string; result?: BenchResult }) => void;
  /** Run only the q4_0 GEMV bandwidth benchmark (Verify's before/after probe). */
  probeOnly?: boolean;
}

/** A pool of benchmark threads; every request goes to all of them at once. */
class Pool {
  private constructor(private readonly workers: Worker[]) {}

  static async create(n: number): Promise<Pool> {
    const wasm = await (await fetch(wasmUrl)).arrayBuffer();
    const pool = new Pool(Array.from({ length: n }, () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })));
    await pool.all(() => ({ op: "init", wasm: wasm.slice(0) }));
    return pool;
  }

  get size(): number {
    return this.workers.length;
  }

  private call(w: Worker, req: CpuWorkerRequest): Promise<CpuWorkerResponse> {
    return new Promise((resolve) => {
      w.onmessage = (ev) => resolve(ev.data as CpuWorkerResponse);
      w.onerror = (ev) => resolve({ ok: false, error: ev.message || "Worker error" });
      w.postMessage(req);
    });
  }

  async all(req: (i: number) => CpuWorkerRequest): Promise<CpuWorkerResponse[]> {
    const out = await Promise.all(this.workers.map((w, i) => this.call(w, req(i))));
    const bad = out.find((r) => !r.ok);
    if (bad && !bad.ok) throw new BenchError(bad.error, bad.oom ? "oom" : "internal");
    return out;
  }

  async one(req: CpuWorkerRequest): Promise<CpuWorkerResponse> {
    return this.call(this.workers[0]!, req);
  }

  terminate(): void {
    for (const w of this.workers) w.terminate();
  }
}

/** Samples are sized to last at least this long: performance.now() is coarsened to 100 µs. */
const TARGET_S = 0.05;
const MAX_REPS = 1 << 24;

export async function runCpuSuite(opts: CpuSuiteOptions): Promise<SuiteOutput> {
  const t0 = performance.now();
  const T = Math.max(1, opts.threads);
  const results: BenchResult[] = [];
  const checks: SuiteOutput["checks"] = [];
  const guard = visibilityGuard();
  let cancelled = false;
  let thermal: ThermalCheck | null = null;
  const streamBytes = opts.streamMiB * 2 ** 20;
  const share = Math.floor(streamBytes / T / 4096) * 4096;
  const plan = opts.probeOnly ? 1 : 10;
  let step = 0;
  const elapsedS = () => (performance.now() - t0) / 1e3;
  const assertLive = () => {
    if (opts.signal.aborted) throw new BenchError("Benchmark cancelled.", "cancelled");
    if (guard.wasHidden()) throw new BenchError(HIDDEN_MESSAGE, "hidden");
  };
  const push = (r: BenchResult) => {
    results.push(r);
    step++;
    opts.onProgress({ fraction: Math.min(1, step / plan), label: r.label, result: r });
  };
  const announce = (label: string) => opts.onProgress({ fraction: Math.min(1, step / plan), label });

  const pool = await Pool.create(T).catch((e: unknown) => {
    guard.dispose();
    throw e instanceof BenchError ? e : new BenchError(`Could not start benchmark threads: ${(e as Error)?.message ?? e}`, "unsupported");
  });

  /** All threads run the same sample together; throughput = total work / slowest thread's time. */
  const timeAll = async (reps: number): Promise<number> => {
    const r = await pool.all(() => ({ op: "time", reps }));
    return Math.max(...r.map((x) => (x.ok ? (x.seconds ?? 0) : 0)));
  };

  async function measure(shape: KernelShape, unit: "flops" | "bytes", fixedReps?: number): Promise<{ stat: Stat; reps: number }> {
    await pool.all((i) => ({ op: "setup", shape, seed: 17 + 31 * i }));
    let reps = fixedReps ?? 1;
    let t = await timeAll(reps); // first call: compilation tiers and page faults; never a sample
    if (fixedReps === undefined) {
      for (let i = 0; i < 8 && t < TARGET_S && reps < MAX_REPS; i++) {
        assertLive();
        reps = Math.min(MAX_REPS, Math.max(reps + 1, Math.ceil((reps * TARGET_S * 1.25) / Math.max(t, 1e-4))));
        t = await timeAll(reps);
      }
    }
    assertLive();
    await timeAll(reps); // explicit warm-up, discarded
    const work = shapeWork(shape, reps)[unit] * T;
    const samples: number[] = [];
    for (let k = 0; k < opts.reps; k++) {
      assertLive();
      samples.push(work / (await timeAll(reps)) / 1e9);
    }
    return { stat: summarize(samples), reps };
  }

  async function check(name: string, shape: KernelShape): Promise<boolean> {
    await pool.all((i) => ({ op: "setup", shape, seed: 5 + i }));
    const r = await pool.one({ op: "check" });
    if (!r.ok || r.value === undefined || r.want === undefined) return false;
    const rel = Math.abs(r.value - r.want) / Math.max(1, Math.abs(r.want));
    checks.push({ name, ok: rel < 1e-3, maxRelErr: rel });
    return rel < 1e-3;
  }

  const ok = (id: string, group: BenchResult["group"], label: string, unit: BenchResult["unit"], stat: Stat, detail: BenchResult["detail"], note?: string) =>
    push({ id, group, label, unit, status: "ok", stat, timing: "wall-clock", detail: { threads: T, ...detail }, note });
  const failed = (id: string, group: BenchResult["group"], label: string, unit: BenchResult["unit"], note: string) =>
    push({ id, group, label, unit, status: "failed", note });
  const skipped = (id: string, group: BenchResult["group"], label: string, unit: BenchResult["unit"]) =>
    push({ id, group, label, unit, status: "skipped", note: "Skipped to stay within the time budget." });

  const big = (kernel: "gemv-f32" | "gemv-q8" | "gemv-q4"): KernelShape => ({ kernel, rows: rowsFor(kernel, 4096, share), cols: 4096 });

  try {
    if (opts.probeOnly) {
      announce("Bandwidth probe (4-bit GEMV)");
      const s = big("gemv-q4");
      const r = await measure(s, "bytes");
      ok("cpu-gemv-q4", "gemv", "GEMV 4-bit (q4_0 x q8_0), DRAM", "GB/s", r.stat, { rows: s.rows, cols: s.cols, bytesPerThread: share });
    } else {
      announce("FMA peak, f32 SIMD");
      const fmaShape: KernelShape = { kernel: "fma", rows: 0, cols: 4096 };
      const fmaStart = await measure(fmaShape, "flops");
      ok("cpu-fma-f32", "fma", "FMA peak, f32 SIMD", "GFLOP/s", fmaStart.stat, { itersPerCall: 4096 * fmaStart.reps });

      // Cache-resident dot products: the rate llama.cpp's matmuls reach once weights are in cache (prefill).
      const dots: { id: string; label: string; shape: KernelShape }[] = [
        { id: "cpu-dot-f32", label: "Dot products, f32 (in cache)", shape: { kernel: "gemv-f32", rows: 16, cols: 512 } },
        { id: "cpu-dot-q8", label: "Dot products, 8-bit (q8_0 x q8_0, in cache)", shape: { kernel: "gemv-q8", rows: 16, cols: 1024 } },
        { id: "cpu-dot-q4", label: "Dot products, 4-bit (q4_0 x q8_0, in cache)", shape: { kernel: "gemv-q4", rows: 16, cols: 1024 } },
      ];
      for (const d of dots) {
        assertLive();
        announce(d.label);
        if (!(await check(d.label, d.shape))) {
          failed(d.id, "gemm", d.label, "GFLOP/s", "Kernel self-check failed: result differs from the JavaScript reference.");
          continue;
        }
        const r = await measure(d.shape, "flops");
        ok(d.id, "gemm", d.label, "GFLOP/s", r.stat, { rows: d.shape.rows, cols: d.shape.cols });
      }

      // DRAM-resident: buffers far larger than any cache.
      const mems: { id: string; label: string; shape: KernelShape; optional: boolean }[] = [
        { id: "cpu-read", label: "Stream read", shape: { kernel: "sum", rows: 0, cols: share }, optional: false },
        { id: "cpu-gemv-f32", label: "GEMV f32, DRAM", shape: big("gemv-f32"), optional: false },
        { id: "cpu-gemv-q8", label: "GEMV 8-bit (q8_0 x q8_0), DRAM", shape: big("gemv-q8"), optional: true },
        { id: "cpu-gemv-q4", label: "GEMV 4-bit (q4_0 x q8_0), DRAM", shape: big("gemv-q4"), optional: true },
      ];
      for (const m of mems) {
        assertLive();
        if (m.optional && elapsedS() > opts.budgetS) {
          skipped(m.id, "gemv", m.label, "GB/s");
          continue;
        }
        announce(m.label);
        const r = await measure(m.shape, "bytes");
        ok(m.id, m.shape.kernel === "sum" ? "stream" : "gemv", m.label, "GB/s", r.stat, { rows: m.shape.rows, cols: m.shape.cols, bytesPerThread: share });
      }

      assertLive();
      announce("Thermal re-check (FMA again)");
      const end = await measure(fmaShape, "flops", fmaStart.reps);
      const dropPct = (fmaStart.stat.median - end.stat.median) / fmaStart.stat.median;
      thermal = { start: fmaStart.stat.median, end: end.stat.median, dropPct, warning: dropPct > 0.1 };
      ok(
        "cpu-fma-f32-end",
        "fma",
        "FMA peak, f32 SIMD (end of run)",
        "GFLOP/s",
        end.stat,
        {},
        dropPct > 0.1 ? `Dropped ${(dropPct * 100).toFixed(0)}% since the start: likely thermal throttling.` : undefined,
      );
    }
  } catch (e) {
    if (e instanceof BenchError && e.kind === "cancelled") cancelled = true;
    else {
      pool.terminate();
      guard.dispose();
      throw e instanceof BenchError ? e : new BenchError(String((e as Error)?.message ?? e), "internal");
    }
  }
  pool.terminate();
  guard.dispose();
  return {
    results,
    ceilings: cancelled || opts.probeOnly ? null : cpuCeilingsFrom(results, T),
    thermal,
    timing: "wall-clock",
    totalMs: performance.now() - t0,
    cancelled,
    checks,
    streamBytes: share * T,
    errors: [],
  };
}

/**
 * CPU results -> the ceilings the model uses. The required GPU-shaped fields get their CPU
 * meaning: gemmF32 is the in-cache f32 dot rate (llama.cpp's f32 matmul is a dot product per
 * output), and there is no dispatch or GPU readback cost.
 */
export function cpuCeilingsFrom(results: BenchResult[], threads: number): Ceilings | null {
  const get = (id: string) => results.find((r) => r.id === id && r.status === "ok")?.stat?.median;
  const peakF32 = get("cpu-fma-f32");
  const gemmF32 = get("cpu-dot-f32");
  const bwRead = get("cpu-read");
  const bwGemvF32 = get("cpu-gemv-f32");
  if (!peakF32 || !gemmF32 || !bwRead || !bwGemvF32) return null;
  return {
    peakF32,
    gemmF32,
    bwRead,
    bwGemvF32,
    bwGemvQ8: get("cpu-gemv-q8"),
    bwGemvQ4: get("cpu-gemv-q4"),
    dotQ8: get("cpu-dot-q8"),
    dotQ4: get("cpu-dot-q4"),
    dispatchUs: 0,
    syncUs: 0,
    threads,
  };
}

/** Quick 4-bit GEMV probe for Verify's before/after thermal evidence (GB/s, or null). */
export async function cpuBandwidthProbe(signal: AbortSignal, threads: number, streamMiB: number): Promise<number | null> {
  try {
    const out = await runCpuSuite({ reps: 5, budgetS: 10, streamMiB, threads, signal, onProgress: () => {}, probeOnly: true });
    return median(out.results.filter((r) => r.stat).map((r) => r.stat!.median)) || null;
  } catch {
    return null;
  }
}
