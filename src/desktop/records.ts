/**
 * The user's own bests from saved runs, and the next experiment worth running. Built only from what
 * this PC recorded; pure functions, unit-tested in test/unit/desktop-records.test.ts.
 */
import type { Route } from "../ui/router";
import { stat } from "./analysis";
import { COLD_LOAD_MS, type SavedSession } from "./calibration";
import { forcedThreads, measuredByThreads, threadCandidates } from "./models";
import { currentOs, type Os } from "./platform";

export interface Best {
  value: number;
  sessionId: string;
  createdMs?: number;
  /** llama.cpp's thread count in that run, when Ollama's log gave it. */
  threads: number | null;
  promptTokens: number;
}

export interface Bests {
  /** The model with the most saved runs: bests are compared within one model. */
  model: string;
  runs: number;
  /** Generation, tokens per second (higher is better). */
  decode: Best | null;
  /** Prompt processing on warm runs, tokens per second (higher is better). */
  prefill: Best | null;
  /** Processor package energy per generated token, joules (lower is better). */
  energy: Best | null;
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const k = s.length >> 1;
  return s.length % 2 ? s[k]! : (s[k - 1]! + s[k]!) / 2;
};

/** Package power over the run's generation, per generated token. */
export function energyPerToken(s: SavedSession): number | null {
  const w = stat(s.result, "power.package", "decode").mean;
  const tps = s.result.engine.decodeTps;
  return w !== null && w > 0 && tps > 0 ? w / tps : null;
}

const best = (runs: SavedSession[], value: (s: SavedSession) => number | null, higher: boolean): Best | null => {
  const scored = runs.map((s) => ({ s, v: value(s) })).filter((x): x is { s: SavedSession; v: number } => x.v !== null && Number.isFinite(x.v) && x.v > 0);
  if (!scored.length) return null;
  // A value more than three times the median is not a run going fast but a measurement gone wrong
  // (sessions from before the run tag could answer a prompt from Ollama's cache).
  const mid = median(scored.map((x) => x.v));
  const sane = scored.filter((x) => (higher ? x.v <= 3 * mid : x.v >= mid / 3));
  const top = sane.reduce((a, b) => (higher ? b.v > a.v : b.v < a.v) ? b : a);
  return { value: top.v, sessionId: top.s.id, createdMs: top.s.createdMs, threads: top.s.result.engineConfig?.threads ?? null, promptTokens: top.s.result.engine.promptTokens };
};

/** The best generation speed among saved runs of `model`, or null. */
export function bestDecode(sessions: SavedSession[], model: string): Best | null {
  return best(
    sessions.filter((s) => s.result.model === model),
    (s) => s.result.engine.decodeTps,
    true,
  );
}

export function personalBests(sessions: SavedSession[]): Bests | null {
  const count = new Map<string, number>();
  for (const s of sessions) count.set(s.result.model, (count.get(s.result.model) ?? 0) + 1);
  const model = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!model) return null;
  const runs = sessions.filter((s) => s.result.model === model);
  const warm = runs.filter((s) => s.result.engine.loadMs <= COLD_LOAD_MS);
  return {
    model,
    runs: runs.length,
    decode: best(runs, (s) => s.result.engine.decodeTps, true),
    prefill: best(warm, (s) => s.result.engine.prefillTps, true),
    energy: best(runs, energyPerToken, false),
  };
}

export interface Experiment {
  id: string;
  title: string;
  body: string;
  action: { label: string; route: Route; params?: Record<string, string> };
}

/**
 * Experiments worth running next, most useful first: a model never profiled, a thread count never
 * tried, a long prompt never measured, stale ceilings, then trying to beat the best run.
 */
export function experiments(ctx: {
  sessions: SavedSession[];
  /** Model names in Ollama now. */
  models: string[];
  /** Age of the native CPU measurement, days; null when there is none. */
  profileAgeDays: number | null;
  logical: number;
  performanceCores: number;
  /** llama.cpp's default thread count here (threads.ts `llamaDefaultThreads`); without it, its Windows rule. */
  defaultThreads?: number;
  /** The OS the text is worded for; the one the app runs on unless given. */
  os?: Os;
}): Experiment[] {
  const out: Experiment[] = [];
  const { sessions } = ctx;
  for (const m of ctx.models.filter((name) => !sessions.some((s) => s.result.model === name)).slice(0, 2))
    out.push({
      id: `profile-${m}`,
      title: `Profile ${m}`,
      body: "You have no runs of it yet. One run shows how fast it is on this PC, what limits it and whether it fits in memory comfortably.",
      action: { label: `Profile ${m}`, route: "profiler", params: { model: m } },
    });
  const bests = personalBests(sessions);
  if (bests) {
    const main = bests.model;
    const tried = new Set(measuredByThreads(sessions, main).map((r) => r.threads));
    for (const s of sessions) if (s.result.model === main && s.result.engineConfig?.threads) tried.add(s.result.engineConfig.threads);
    const untried = threadCandidates(ctx.logical, ctx.performanceCores, ctx.defaultThreads)
      .filter((n) => !tried.has(n))
      .sort((a, b) => b - a);
    if (untried.length)
      out.push({
        id: "threads",
        title: `Run ${main} on ${untried[0]} threads`,
        body: `Your runs used ${[...tried].sort((a, b) => a - b).join(" and ") || "Ollama's default"} threads. Kernels alone gain from more threads; only a real run shows whether the whole model does.`,
        action: { label: "Set it up", route: "profiler", params: { model: main, threads: String(untried[0]) } },
      });
    if (!sessions.some((s) => s.result.model === main && s.result.engine.promptTokens > 1000))
      out.push({
        id: "long-prompt",
        title: `Give ${main} a 2,048-token prompt`,
        body: "A long prompt makes every generated token read a larger KV cache. See how much generation slows, and whether the prediction saw it coming.",
        action: { label: "Set it up", route: "profiler", params: { model: main, bucket: "2048" } },
      });
  }
  if (ctx.profileAgeDays !== null && ctx.profileAgeDays > 14)
    out.push({
      id: "remeasure",
      title: "Measure the CPU again",
      body: `Every prediction uses ceilings measured ${Math.round(ctx.profileAgeDays)} days ago. ${(ctx.os ?? currentOs()) === "linux" ? "Kernel updates, power profiles" : "Drivers, power plans"} and firmware updates move them.`,
      action: { label: "Measure", route: "measure" },
    });
  if (bests?.decode) {
    const forced = sessions.find((s) => s.id === bests.decode!.sessionId);
    out.push({
      id: "beat",
      title: `Beat ${bests.decode.value.toFixed(1)} tok/s on ${bests.model}`,
      body: `Your fastest generation so far${forced && forcedThreads(forced) ? ` (at ${forcedThreads(forced)} threads)` : ""}. Generation is limited by memory bandwidth, so closing memory-hungry programs before a run is the easiest speed-up.`,
      action: { label: "Profile again", route: "profiler", params: { model: bests.model } },
    });
  }
  return out;
}
