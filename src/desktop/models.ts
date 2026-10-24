/**
 * Advice for the models the user already has in Ollama (milestone 7): does each fit in this PC's memory,
 * how fast will it run, and what would make it faster. Built only from exact or measured inputs: the
 * tensor table (bytes and shapes), the native CPU ceilings, the user's saved runs, Windows' memory
 * figures and Ollama's own log. Pure functions, unit-tested in test/unit/desktop-models.test.ts.
 */
import type { Ceilings, DeviceProfile } from "../bench/types";
import { CPU_PREFILL_CHUNK, predictDecode, predictPrefill } from "../model/predict";
import { calibratedPrediction, type OllamaCalibration } from "./calibration";
import type { ModelFacts } from "./native";
import { archFromFacts } from "./predict";

/** Ollama's default context window (its log on the development PC: n_ctx = 4096). */
export const DEFAULT_CTX = 4096;
/**
 * Memory beyond weights and KV cache: llama.cpp's compute buffers and the runner. On the development PC
 * Ollama reported 5.32 GB loaded for Llama 3 8B, against 4.66 GB of weights and 0.54 GB of KV cache.
 */
export const RUNTIME_OVERHEAD_BYTES = 0.15e9;
/** The workload the screen predicts: a short question and an answer of about 220 words. */
export const CHAT = { promptTokens: 150, genTokens: 300 };

/** fp16 KV cache for `ctx` tokens: keys and values for every layer (exact widths when the tensor table has them). */
export function kvBytes(f: ModelFacts, ctx: number): number {
  const widths = f.attnDims?.kv ? f.attnDims.kv : f.layers * (f.kvHeads || f.heads) * f.headDim;
  return 2 * widths * ctx * 2;
}

export interface MemoryNeed {
  weights: number;
  kv: number;
  overhead: number;
  total: number;
  /** What Ollama reported when the model was loaded, when it was. */
  loaded: number | null;
}

export function memoryNeed(f: ModelFacts, ctx = DEFAULT_CTX, loadedBytes: number | null = null): MemoryNeed {
  const weights = f.tensorBytes;
  const kv = kvBytes(f, ctx);
  return { weights, kv, overhead: RUNTIME_OVERHEAD_BYTES, total: weights + kv + RUNTIME_OVERHEAD_BYTES, loaded: loadedBytes };
}

export type Fit = "comfortable" | "tight" | "too big";

/** Above this share of RAM, Windows and the user's programs cannot keep running beside the model. */
export const MAX_RAM_SHARE = 0.85;

/**
 * "comfortable": fits in the memory free right now. "tight": fits in RAM, but not in what is free, so
 * Windows pages other programs (or the model) out while it runs. "too big": more than 85% of RAM.
 * `freeNow` should already include the model's own memory if it is loaded.
 */
export function fitVerdict(need: number, totalRam: number, freeNow: number): Fit {
  if (need > MAX_RAM_SHARE * totalRam) return "too big";
  return need <= freeNow ? "comfortable" : "tight";
}

export interface SpeedPrediction {
  /** Time to first token and decode speed for CHAT, from the roofline. */
  ttftS: number;
  decodeTps: number;
  answerS: number;
  /** The same through the user's calibration, when it exists. */
  calibrated: { ttftS: number | null; decodeTps: number | null } | null;
  assumptions: string[];
}

export function predictChat(f: ModelFacts, c: Ceilings, cal: OllamaCalibration | null, w = CHAT, ctx = DEFAULT_CTX): SpeedPrediction | { error: string } {
  const built = archFromFacts(f, ctx);
  if ("error" in built) return built;
  const { arch, quant, assumptions } = built;
  const prefill = predictPrefill(arch, quant, c, w.promptTokens, undefined, CPU_PREFILL_CHUNK);
  const decode = predictDecode(arch, quant, c, { promptTokens: w.promptTokens, genTokens: w.genTokens, kvContext: ctx, batch: 1 });
  const decodeTps = 1 / decode.totalS;
  const c2 = cal ? calibratedPrediction(cal, { prefillS: prefill.totalS, decodeS: decode.totalS }) : null;
  return {
    ttftS: prefill.totalS,
    decodeTps,
    answerS: prefill.totalS + (w.genTokens - 1) / decodeTps,
    calibrated: c2 ? { ttftS: c2.prefillS, decodeTps: c2.decodeTps } : null,
    assumptions,
  };
}

/** Median measured speeds of a model in the user's saved runs (warm prefills only). */
export function measuredFor(cal: OllamaCalibration | null, model: string): { runs: number; decodeTps: number | null; prefillTps: number | null } {
  const runs = cal?.runs.filter((r) => r.model === model) ?? [];
  const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor((v.length - 1) / 2)]! : null);
  return {
    runs: runs.length,
    decodeTps: median(runs.map((r) => 1 / r.decode.measS)),
    prefillTps: median(runs.filter((r) => r.prefill).map((r) => r.promptTokens / r.prefill!.measS)),
  };
}

/* ------------------------------------------------------------------ threads */

/** The two kernels that set llama.cpp's speed, measured at one thread count. */
export interface ThreadPoint {
  threads: number;
  /** Prefill: repacked 4-bit GEMM, GFLOP/s. */
  gemm: number;
  /** Decode: repacked 4-bit GEMV, GB/s. */
  gemv: number;
}

export interface ThreadSweep {
  measuredAt: string;
  cpu: string;
  points: ThreadPoint[];
}

export interface ThreadAdvice {
  current: number;
  best: ThreadPoint;
  /** Predicted change against `current` for the reference answer: negative is faster. */
  answerChange: number;
  prefillChange: number;
  decodeChange: number;
}

/**
 * The thread count that answers CHAT fastest, scaling a prediction made at `current` threads by the
 * measured kernel rates: prefill time with the GEMM rate, decode time with the GEMV rate.
 */
export function threadAdvice(sweep: ThreadSweep, current: number, at: { ttftS: number; decodeTps: number }, genTokens = CHAT.genTokens): ThreadAdvice | null {
  const base = sweep.points.find((p) => p.threads === current);
  if (!base || sweep.points.length < 2) return null;
  const answer = (p: ThreadPoint) => at.ttftS * (base.gemm / p.gemm) + ((genTokens - 1) / at.decodeTps) * (base.gemv / p.gemv);
  const best = sweep.points.reduce((a, b) => (answer(b) < answer(a) ? b : a));
  return {
    current,
    best,
    answerChange: answer(best) / answer(base) - 1,
    prefillChange: base.gemm / best.gemm - 1,
    decodeChange: base.gemv / best.gemv - 1,
  };
}

/** Thread counts worth trying: llama.cpp's default, one per performance core, and every logical processor. */
export function threadCandidates(logical: number, performanceCores: number): number[] {
  const def = logical <= 4 ? logical : Math.floor(logical / 2);
  return [...new Set([performanceCores, def, logical].filter((n) => n > 0))].sort((a, b) => a - b);
}

/* ------------------------------------------------------------------ advice */

export interface ModelRow {
  name: string;
  /** Null while loading or when Ollama returned no tensor table. */
  facts: ModelFacts | null;
  error: string | null;
  need: MemoryNeed | null;
  fit: Fit | null;
  speed: SpeedPrediction | null;
  measured: ReturnType<typeof measuredFor>;
}

export interface Advice {
  id: string;
  kind: "good" | "tip" | "warn";
  title: string;
  body: string;
  /** How the advice is backed: by the user's runs, or by the roofline from measured ceilings. */
  basis: "measured" | "predicted";
}

const gb = (b: number) => `${(b / 1e9).toFixed(b >= 10e9 ? 0 : 1)} GB`;
const pct = (x: number) => `${Math.round(Math.abs(x) * 100)}%`;

/** Decode speed to judge a model by: the user's measurement first, then calibrated, then pure. */
export function decodeOf(r: ModelRow): { tps: number; basis: Advice["basis"] } | null {
  if (r.measured.decodeTps) return { tps: r.measured.decodeTps, basis: "measured" };
  const s = r.speed;
  if (!s) return null;
  return { tps: s.calibrated?.decodeTps ?? s.decodeTps, basis: "predicted" };
}

export function advise(
  rows: ModelRow[],
  ctx: {
    totalRam: number;
    freeNow: number;
    threads: ThreadAdvice | null;
    /** Ollama set an integrated GPU aside (from its log), and what the GPU and CPU measured, if both were. */
    igpu: { name: string; gpuGBs: number | null; cpuGBs: number | null } | null;
  },
): Advice[] {
  const out: Advice[] = [];
  const usable = rows.filter((r) => r.fit && r.fit !== "too big" && decodeOf(r));
  const fastest = usable.reduce<ModelRow | null>((a, b) => (!a || decodeOf(b)!.tps > decodeOf(a)!.tps ? b : a), null);
  if (fastest) {
    const d = decodeOf(fastest)!;
    const answer = fastest.speed ? ` A ${CHAT.genTokens}-token answer takes about ${Math.round(fastest.speed.answerS)} s.` : "";
    out.push({
      id: "fastest",
      kind: "good",
      title: `For chat, ${fastest.name} is the fastest model that fits`,
      body: `About ${d.tps.toFixed(1)} tokens/s, ${d.basis === "measured" ? "measured in your saved runs" : "predicted from this PC's measured ceilings"}.${answer}`,
      basis: d.basis,
    });
  }
  for (const r of rows) {
    if (!r.need || !r.fit) continue;
    if (r.fit === "too big")
      out.push({
        id: `big-${r.name}`,
        kind: "warn",
        title: `${r.name} is too big for this PC`,
        body: `It needs about ${gb(r.need.total)} at a ${DEFAULT_CTX}-token context, more than ${Math.round(MAX_RAM_SHARE * 100)}% of the ${gb(ctx.totalRam)} of RAM. Windows would page constantly; a smaller or more strongly quantized version fits better.`,
        basis: "predicted",
      });
    else if (r.fit === "tight")
      out.push({
        id: `tight-${r.name}`,
        kind: "warn",
        title: `${r.name} fits, but only by pushing other programs out of memory`,
        body: `It needs about ${gb(r.need.total)} (${gb(r.need.weights)} of weights, ${gb(r.need.kv)} of KV cache) and ${gb(ctx.freeNow)} is free now. Windows will page other programs, or parts of the model, to disk while it runs, which slows both. Closing programs helps; so does a shorter context: num_ctx 2048 saves ${gb(r.need.kv / 2)}.`,
        basis: "predicted",
      });
  }
  const t = ctx.threads;
  if (t && t.best.threads !== t.current && t.answerChange < -0.05)
    out.push({
      id: "threads",
      kind: "tip",
      title: `Run llama.cpp on ${t.best.threads} threads instead of ${t.current}`,
      body: `On this PC's measured kernels, ${t.best.threads} threads answer about ${pct(t.answerChange)} faster: prompts ${t.prefillChange < 0 ? `${pct(t.prefillChange)} faster` : `${pct(t.prefillChange)} slower`}, generation ${t.decodeChange < 0 ? `${pct(t.decodeChange)} faster` : `${pct(t.decodeChange)} slower`}. Ollama takes it as the num_thread option (in a chat: /set parameter num_thread ${t.best.threads}). Confirm it with the profiler's Threads setting before relying on it.`,
      basis: "predicted",
    });
  else if (t)
    out.push({
      id: "threads",
      kind: "good",
      title: `${t.current} threads, Ollama's default, is already the best choice here`,
      body: "None of the other thread counts measured would answer meaningfully faster on this PC.",
      basis: "predicted",
    });
  const g = ctx.igpu;
  if (g && g.gpuGBs && g.cpuGBs) {
    const ratio = g.gpuGBs / g.cpuGBs;
    out.push({
      id: "igpu",
      kind: ratio > 1.1 ? "tip" : "good",
      title: ratio > 1.1 ? `${g.name} might generate faster than the CPU` : `${g.name} would not speed up generation`,
      body:
        `Ollama sets the integrated GPU aside by default. Generation is limited by memory bandwidth, and the GPU's benchmark streamed ${g.gpuGBs.toFixed(0)} GB/s against the CPU's ${g.cpuGBs.toFixed(0)} GB/s, so the GPU ${ratio > 1.1 ? `could be about ${ratio.toFixed(1)}× faster` : "has no bandwidth advantage"}.` +
        (ratio > 1.1 ? " To try it, set OLLAMA_IGPU_ENABLE=1 for Ollama, restart it and profile a run." : ""),
      basis: "predicted",
    });
  }
  return out;
}

/** The GPU's best measured streaming rate in a WebGPU profile (GB/s), for the integrated-GPU advice. */
export function gpuStreamGBs(p: DeviceProfile | undefined): number | null {
  if (!p) return null;
  return Math.max(p.ceilings.bwRead, p.ceilings.bwGemvQ4 ?? 0, p.ceilings.bwGemvF16 ?? 0) || null;
}
