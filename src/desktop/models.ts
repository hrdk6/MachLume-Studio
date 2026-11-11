/**
 * Advice for the models the user already has in Ollama (milestone 7): does each fit in this PC's memory,
 * how fast will it run, and what would make it faster. Built only from exact or measured inputs: the
 * tensor table (bytes and shapes), the native CPU ceilings, the user's saved runs, the OS's memory
 * figures and Ollama's own log. Pure functions, unit-tested in test/unit/desktop-models.test.ts.
 */
import type { Ceilings, DeviceProfile } from "../bench/types";
import { CPU_PREFILL_CHUNK, predictDecode, predictPrefill } from "../model/predict";
import type { Route } from "../ui/router";
import type { Figure } from "./analysis";
import { calibratedPrediction, COLD_LOAD_MS, type OllamaCalibration, type SavedSession } from "./calibration";
import type { ModelFacts } from "./native";
import { currentOs, type Os } from "./platform";
import { archFromFacts } from "./predict";
import { windowsDefaultThreads } from "./threads";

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

/** Above this share of RAM, the OS and the user's programs cannot keep running beside the model. */
export const MAX_RAM_SHARE = 0.85;

/**
 * "comfortable": fits in the memory free right now. "tight": fits in RAM, but not in what is free, so
 * the OS pages or swaps other programs (or the model) out while it runs. "too big": more than 85% of RAM.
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
    prefillTps: median(runs.filter((r) => r.prefill).map((r) => r.prefillTokens / r.prefill!.measS)),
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

/** One thread count against the current one, in time (negative is faster). */
export interface ThreadChange {
  threads: number;
  /** The whole CHAT answer, its prompt and its generation. */
  answerChange: number;
  prefillChange: number;
  decodeChange: number;
}

export interface ThreadAdvice extends ThreadChange {
  current: number;
  /** The count that answers CHAT fastest (`threads` above is the same count). */
  best: { threads: number };
  /** The count that processes prompts fastest, which matters for long prompts even when CHAT barely changes. */
  fastestPrompts: ThreadChange;
  /** "measured": from the user's runs of `model` at each count. "predicted": from the kernel sweep. */
  basis: "measured" | "predicted";
  model?: string;
}

/** CHAT's prompt and generation times at one thread count. */
interface ThreadOption {
  threads: number;
  prefillS: number;
  decodeS: number;
}

function compareThreads(options: ThreadOption[], current: number, basis: ThreadAdvice["basis"], model?: string): ThreadAdvice | null {
  const base = options.find((o) => o.threads === current);
  if (!base || options.length < 2) return null;
  const answer = (o: ThreadOption) => o.prefillS + o.decodeS;
  const against = (o: ThreadOption): ThreadChange => ({
    threads: o.threads,
    answerChange: answer(o) / answer(base) - 1,
    prefillChange: o.prefillS / base.prefillS - 1,
    decodeChange: o.decodeS / base.decodeS - 1,
  });
  const best = options.reduce((a, b) => (answer(b) < answer(a) ? b : a));
  const prompts = options.reduce((a, b) => (b.prefillS < a.prefillS ? b : a));
  return { ...against(best), current, best: { threads: best.threads }, fastestPrompts: against(prompts), basis, model };
}

/**
 * The thread count that answers CHAT fastest, scaling a prediction made at `current` threads by the
 * measured kernel rates: prefill time with the GEMM rate, decode time with the GEMV rate.
 */
export function threadAdvice(sweep: ThreadSweep, current: number, at: { ttftS: number; decodeTps: number }, genTokens = CHAT.genTokens): ThreadAdvice | null {
  const base = sweep.points.find((p) => p.threads === current);
  if (!base) return null;
  const decodeS = (genTokens - 1) / at.decodeTps;
  return compareThreads(
    sweep.points.map((p) => ({ threads: p.threads, prefillS: at.ttftS * (base.gemm / p.gemm), decodeS: decodeS * (base.gemv / p.gemv) })),
    current,
    "predicted",
  );
}

/** One model's speeds in the user's warm saved runs at one llama.cpp thread count (medians). */
export interface ThreadRun {
  threads: number;
  runs: number;
  prefillTps: number;
  decodeTps: number;
}

/** Runs with longer prompts are left out, so every thread count is compared on like runs (attention grows with context). */
export const THREAD_RUN_MAX_PROMPT = 512;

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const k = s.length >> 1;
  return s.length % 2 ? s[k]! : (s[k - 1]! + s[k]!) / 2;
};

/** The thread count a run was forced to, or null when Ollama chose (older runs say so only in their label). */
export function forcedThreads(s: SavedSession): number | null {
  if (s.prompt?.numThread) return s.prompt.numThread;
  const m = s.label.match(/, (\d+) threads$/);
  return m ? Number(m[1]) : null;
}

/** Ollama's own thread count: from the newest saved run that did not override it. */
export function ollamaDefaultThreads(sessions: SavedSession[]): number | null {
  return sessions.find((s) => forcedThreads(s) === null && s.result.engineConfig?.threads)?.result.engineConfig?.threads ?? null;
}

/** Warm runs of `model` by thread count; cold starts are left out, as calibration does. */
export function measuredByThreads(sessions: SavedSession[], model: string): ThreadRun[] {
  const by = new Map<number, { p: number[]; d: number[] }>();
  for (const s of sessions) {
    const e = s.result.engine;
    const n = s.result.engineConfig?.threads;
    if (s.result.model !== model || !n || e.loadMs > COLD_LOAD_MS || e.promptTokens > THREAD_RUN_MAX_PROMPT || !(e.prefillTps > 0) || !(e.decodeTps > 0)) continue;
    const g = by.get(n) ?? { p: [], d: [] };
    g.p.push(e.prefillTps);
    g.d.push(e.decodeTps);
    by.set(n, g);
  }
  return [...by].map(([threads, g]) => ({ threads, runs: g.d.length, prefillTps: median(g.p), decodeTps: median(g.d) })).sort((a, b) => a.threads - b.threads);
}

/** The thread count that answered CHAT fastest in the user's own runs, against `current`. */
export function measuredThreadAdvice(runs: ThreadRun[], current: number, model: string, w = CHAT): ThreadAdvice | null {
  return compareThreads(
    runs.map((r) => ({ threads: r.threads, prefillS: w.promptTokens / r.prefillTps, decodeS: (w.genTokens - 1) / r.decodeTps })),
    current,
    "measured",
    model,
  );
}

/**
 * Thread counts worth trying: llama.cpp's default, one per performance core, and every logical processor.
 * `defaultThreads` is llama.cpp's default here (threads.ts `llamaDefaultThreads`); without it, its Windows rule.
 */
export function threadCandidates(logical: number, performanceCores: number, defaultThreads?: number): number[] {
  const def = defaultThreads && defaultThreads > 0 ? defaultThreads : windowsDefaultThreads(logical);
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
  /** The numbers behind the advice. */
  figures?: Figure[];
  /** The way to try it here: the app cannot change Ollama's settings, but it can measure them. */
  action?: { label: string; route: Route; params?: Record<string, string> };
}

const gb = (b: number) => `${(b / 1e9).toFixed(b >= 10e9 ? 0 : 1)} GB`;
const pct = (x: number) => `${Math.round(Math.abs(x) * 100)}%`;
const gbFigure = (label: string, b: number): Figure => ({ label, value: gb(b).split(" ")[0]!, unit: "GB" });
/** A change in time as a change in speed: less time is faster. */
const speedFigure = (label: string, x: number): Figure => (Math.abs(x) < 0.02 ? { label, value: "same" } : { label, value: pct(x), unit: x < 0 ? "faster" : "slower" });

/** Decode speed to judge a model by: the user's measurement first, then calibrated, then pure. */
export function decodeOf(r: ModelRow): { tps: number; basis: Advice["basis"] } | null {
  if (r.measured.decodeTps) return { tps: r.measured.decodeTps, basis: "measured" };
  const s = r.speed;
  if (!s) return null;
  return { tps: s.calibrated?.decodeTps ?? s.decodeTps, basis: "predicted" };
}

/** On Linux Ollama runs as a systemd service, so the setting belongs in the service's environment. */
const IGPU_LINUX =
  ' To try it, give the Ollama service the setting: run sudo systemctl edit ollama.service, add Environment="OLLAMA_IGPU_ENABLE=1" under [Service], restart it with sudo systemctl restart ollama and profile a run.';

export function advise(
  rows: ModelRow[],
  ctx: {
    totalRam: number;
    freeNow: number;
    threads: ThreadAdvice | null;
    /** Ollama set an integrated GPU aside (from its log), and what the GPU and CPU measured, if both were. */
    igpu: { name: string; gpuGBs: number | null; cpuGBs: number | null } | null;
    /** The OS the advice is worded for; the one the app runs on unless given. */
    os?: Os;
  },
): Advice[] {
  const out: Advice[] = [];
  const linux = (ctx.os ?? currentOs()) === "linux";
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
      figures: [{ label: "Generation", value: d.tps.toFixed(1), unit: "tok/s" }, ...(fastest.speed ? [{ label: `${CHAT.genTokens}-token answer`, value: String(Math.round(fastest.speed.answerS)), unit: "s" }] : [])],
    });
  }
  for (const r of rows) {
    if (!r.need || !r.fit) continue;
    if (r.fit === "too big")
      out.push({
        id: `big-${r.name}`,
        kind: "warn",
        title: `${r.name} is too big for this PC`,
        body: `It needs about ${gb(r.need.total)} at a ${DEFAULT_CTX}-token context, more than ${Math.round(MAX_RAM_SHARE * 100)}% of the ${gb(ctx.totalRam)} of RAM. ${linux ? "The system would swap" : "Windows would page"} constantly; a smaller or more strongly quantized version fits better.`,
        basis: "predicted",
        figures: [gbFigure("Needs", r.need.total), gbFigure("RAM", ctx.totalRam)],
      });
    else if (r.fit === "tight")
      out.push({
        id: `tight-${r.name}`,
        kind: "warn",
        title: `${r.name} fits, but only by pushing other programs out of memory`,
        body: `It needs about ${gb(r.need.total)} (${gb(r.need.weights)} of weights, ${gb(r.need.kv)} of KV cache) and ${gb(ctx.freeNow)} is free now. ${linux ? "The system will swap other programs out, or drop parts of the model from memory and read them from disk again," : "Windows will page other programs, or parts of the model, to disk"} while it runs, which slows both. Closing programs helps; so does a shorter context: num_ctx 2048 saves ${gb(r.need.kv / 2)}.`,
        basis: "predicted",
        figures: [gbFigure("Needs", r.need.total), gbFigure("Free now", ctx.freeNow)],
      });
  }
  const t = ctx.threads;
  const change = (x: number) => (Math.abs(x) < 0.02 ? "about the same" : x < 0 ? `${pct(x)} faster` : `${pct(x)} slower`);
  const where = t?.basis === "measured" ? `In your saved runs of ${t.model}` : "On this PC's measured kernels";
  const how = (n: number) => `Ollama takes it as the num_thread option (in a chat: /set parameter num_thread ${n}).`;
  const confirm = t?.basis === "measured" ? "" : " Confirm it with the profiler's Threads setting: a whole model gains less than its kernels when synchronisation and memory set the pace.";
  const p = t?.fastestPrompts;
  const tryIt = (n: number): Advice["action"] => ({ label: `Profile at ${n} threads`, route: "profiler", params: { ...(t?.model ? { model: t.model } : {}), threads: String(n) } });
  if (t && t.best.threads !== t.current && t.answerChange < -0.05)
    out.push({
      id: "threads",
      kind: "tip",
      title: `Run llama.cpp on ${t.best.threads} threads instead of ${t.current}`,
      body: `${where}, ${t.best.threads} threads ${t.basis === "measured" ? "answered" : "answer"} a ${CHAT.genTokens}-token reply about ${pct(t.answerChange)} faster: prompts ${change(t.prefillChange)}, generation ${change(t.decodeChange)}. ${how(t.best.threads)}${confirm}`,
      basis: t.basis,
      figures: [speedFigure("Prompts", t.prefillChange), speedFigure("Generation", t.decodeChange)],
      action: tryIt(t.best.threads),
    });
  else if (t && p && p.threads !== t.current && p.prefillChange < -0.15)
    out.push({
      id: "threads",
      kind: "tip",
      title: `For long prompts, run llama.cpp on ${p.threads} threads`,
      body:
        `${where}, ${p.threads} threads ${t.basis === "measured" ? "processed" : "process"} prompts about ${pct(p.prefillChange)} faster than Ollama's ${t.current}, and generation is ${change(p.decodeChange)}. ` +
        `A short chat reply hardly changes (${change(p.answerChange)}), so it pays off when prompts are long: documents, retrieved context, code. ${how(p.threads)}${confirm}`,
      basis: t.basis,
      figures: [speedFigure("Prompts", p.prefillChange), speedFigure("Generation", p.decodeChange)],
      action: tryIt(p.threads),
    });
  else if (t)
    out.push({
      id: "threads",
      kind: "good",
      title: `${t.current} threads, Ollama's default, is already the best choice here`,
      body:
        t.basis === "measured"
          ? `None of the other thread counts in your saved runs of ${t.model} answered meaningfully faster.`
          : "None of the other thread counts measured would answer meaningfully faster on this PC.",
      basis: t.basis,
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
        (ratio > 1.1 ? (linux ? IGPU_LINUX : " To try it, set OLLAMA_IGPU_ENABLE=1 for Ollama, restart it and profile a run.") : ""),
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
