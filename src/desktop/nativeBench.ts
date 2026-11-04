/**
 * The desktop app's native CPU benchmarks (src-tauri/src/bench), adapted to the window engines' benchmark
 * shapes so a native run is stored, charted and predicted with like any other CPU profile.
 * The kernels are llama.cpp's own x86 loops, so these ceilings describe what Ollama runs, not the
 * WebAssembly build the in-browser engine uses.
 */
import type { SuiteOutput } from "../bench/suite";
import type { BenchResult, CeilingKey, Ceilings } from "../bench/types";
import { native, type NativeBenchOutput } from "./native";

export const NATIVE_STATS: Record<string, CeilingKey> = {
  "native-fma-f32": "peakF32",
  "native-dot-f32": "gemmF32",
  "native-dot-f16": "dotF16",
  "native-attn-f16": "attnF16",
  "native-dot-q8": "dotQ8",
  "native-dot-q4": "dotQ4",
  "native-gemm-q4x8": "gemmQ4x8",
  "native-read": "bwRead",
  "native-gemv-f32": "bwGemvF32",
  "native-gemv-q8": "bwGemvQ8",
  "native-gemv-q4": "bwGemvQ4",
  "native-gemv-q4x8": "bwGemvQ4x8",
};

/** Native results -> the ceilings the model uses. There is no dispatch or readback cost on the CPU. */
export function nativeCeilingsFrom(results: BenchResult[], threads: number): Ceilings | null {
  const get = (id: string) => results.find((r) => r.id === id && r.status === "ok")?.stat?.median;
  const peakF32 = get("native-fma-f32");
  const gemmF32 = get("native-dot-f32");
  const bwRead = get("native-read");
  const bwGemvF32 = get("native-gemv-f32");
  if (!peakF32 || !gemmF32 || !bwRead || !bwGemvF32) return null;
  return {
    peakF32,
    gemmF32,
    dotF16: get("native-dot-f16"),
    attnF16: get("native-attn-f16"),
    dotQ8: get("native-dot-q8"),
    dotQ4: get("native-dot-q4"),
    gemmQ4x8: get("native-gemm-q4x8"),
    bwRead,
    bwGemvF32,
    bwGemvQ8: get("native-gemv-q8"),
    bwGemvQ4: get("native-gemv-q4"),
    bwGemvQ4x8: get("native-gemv-q4x8"),
    dispatchUs: 0,
    syncUs: 0,
    threads,
  };
}

/** Rust sends null for absent optional fields; the stored results use undefined like the web suites. */
function clean(r: BenchResult): BenchResult {
  return { ...r, stat: r.stat ?? undefined, note: r.note ?? undefined, timing: "wall-clock" };
}

export function suiteFromNative(out: NativeBenchOutput): SuiteOutput {
  const results = out.results.map(clean);
  return {
    results,
    ceilings: out.cancelled ? null : nativeCeilingsFrom(results, out.threads),
    thermal: out.thermal,
    timing: "wall-clock",
    totalMs: out.totalMs,
    cancelled: out.cancelled,
    checks: out.checks,
    streamBytes: out.streamBytes,
    errors: [],
  };
}

export interface NativeRunOptions {
  reps: number;
  threads?: number;
  signal: AbortSignal;
  onProgress: (p: { fraction: number; label: string; result?: BenchResult }) => void;
}

/** Runs the native suite; aborting the signal asks the Rust side to stop after the current sample. */
export async function runNativeSuite(opts: NativeRunOptions): Promise<SuiteOutput & { kernelPath: string; isa: string[]; threads: number }> {
  const stop = () => void native.benchCancel().catch(() => {});
  opts.signal.addEventListener("abort", stop);
  let fraction = 0;
  try {
    const out = await native.benchCpu({ reps: opts.reps, threads: opts.threads }, (e) => {
      if (e.kind === "progress") {
        fraction = e.fraction;
        opts.onProgress({ fraction, label: e.label });
      } else opts.onProgress({ fraction, label: e.result.label, result: clean(e.result) });
    });
    return { ...suiteFromNative(out), kernelPath: out.kernelPath, isa: out.isa, threads: out.threads };
  } finally {
    opts.signal.removeEventListener("abort", stop);
  }
}
