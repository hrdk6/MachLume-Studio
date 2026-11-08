/**
 * Calibration for Ollama runs (MODEL.md §12). The pure roofline prediction of every saved session is
 * recomputed with the current native profile, so all runs are measured against the same ceilings.
 * Then, per phase, (C1) t_cal = α · t_roof + τ is fitted by weighted least squares on relative error,
 * as in MODEL.md §7, and every run is graded leave-one-out: its calibrated value comes from a fit
 * on the other runs only.
 *
 * Prefill and decode are fitted separately, because what the roofline leaves out differs: prefill pays a
 * fixed cost per prompt, decode a small share of every token. A fixed term τ is fitted only when the
 * runs' roofline times span at least 2×. On runs of nearly equal length, which is every decode token,
 * a constant cannot be told apart from a scale, so those get α alone.
 * The roofline describes steady state, so the prefill fit uses warm runs only. The first prompt after
 * Ollama loads a model ran markedly slower on the development PC; that cold-start penalty is reported on
 * its own, measured against the warm fit, which never saw those runs.
 * Pure functions, unit-tested in test/unit/desktop-calibration.test.ts.
 */
import type { DeviceProfile } from "../bench/types";
import { fitCalibration, MIN_RUNS_FOR_CALIBRATION, type CalibFit } from "../model/calibrate";
import type { ModelFacts, ProfileResult } from "./native";
import { predictRun } from "./predict";

/** Roofline times must differ by this factor before a fixed term is fitted next to the scale. */
export const OVERHEAD_SPAN = 2;
/**
 * A prefill more than this much faster than the roofline allows did not evaluate its whole prompt:
 * Ollama answered part of it from a cached prefix (sessions recorded before the run tag existed).
 */
export const IMPOSSIBLE_SPEEDUP = 2;
/** Ollama loaded the model during this request: its first prompt is not steady state. */
export const COLD_LOAD_MS = 500;

export interface PhaseFit extends CalibFit {
  /** "scale": t = α · t_roof. "scale and offset": t = α · t_roof + τ. */
  form: "scale" | "scale and offset";
}

interface Obs {
  roofS: number;
  measS: number;
}

/** (C1) per phase, with τ only where the data can identify it. */
export function fitPhase(obs: Obs[]): PhaseFit | null {
  if (!obs.length) return null;
  const roofs = obs.map((o) => o.roofS);
  if (obs.length >= 3 && Math.max(...roofs) / Math.min(...roofs) >= OVERHEAD_SPAN) {
    const f = fitCalibration(obs.map((o, i) => ({ runId: String(i), kind: "ttft" as const, ...o })));
    if (f && f.alpha > 0) return { ...f, form: f.tau > 0 ? "scale and offset" : "scale" };
  }
  // α alone, minimizing relative error: α = Σ (x y / y²) / Σ (x² / y²).
  let num = 0;
  let den = 0;
  for (const o of obs) {
    const w = 1 / (o.measS * o.measS);
    num += w * o.roofS * o.measS;
    den += w * o.roofS * o.roofS;
  }
  return den > 0 ? { alpha: num / den, tau: 0, n: obs.length, form: "scale" } : null;
}

export const applyFit = (f: PhaseFit, roofS: number) => f.alpha * roofS + f.tau;

export interface SavedSession {
  id: string;
  label: string;
  createdMs?: number;
  result: ProfileResult;
  facts: ModelFacts | null;
  /** The profiler's settings; `numThread` is set when the run overrode Ollama's thread count. */
  prompt?: { numThread?: number | null };
}

export interface CalRun {
  id: string;
  label: string;
  model: string;
  createdMs?: number;
  promptTokens: number;
  /** Prompt tokens prefill evaluated: promptTokens less those Ollama reused from its cache. */
  prefillTokens: number;
  /** Ollama loaded the model during the request, so this was the first prompt after loading. */
  coldStart: boolean;
  /** Seconds for the whole prompt; null when the run does not enter the prefill fit (see `prefillExcluded`). */
  prefill: Obs | null;
  prefillExcluded?: string;
  /** A cold start's prefill, kept to measure the cold-start penalty. */
  coldPrefill?: Obs;
  /** Seconds per decoded token. */
  decode: Obs;
}

export interface PhaseRow {
  id: string;
  roofS: number;
  measS: number;
  /** From a fit on the other runs; null when they are too few. */
  calS: number | null;
}

export interface PhaseCalibration {
  /** Fitted on every run: what a new run's calibrated prediction uses. */
  fit: PhaseFit;
  rows: PhaseRow[];
  /** Median absolute error of the pure and of the leave-one-out calibrated predictions, in the phase's unit (time for prefill, tok/s for decode). */
  pureMedianAbs: number;
  calMedianAbs: number | null;
}

export interface OllamaCalibration {
  profileId: string;
  profileLabel: string;
  runs: CalRun[];
  /** Saved sessions with no prediction at all, and why. */
  skipped: { id: string; label: string; reason: string }[];
  models: string[];
  /** Null until MIN_RUNS_FOR_CALIBRATION runs count for the phase. */
  prefill: PhaseCalibration | null;
  decode: PhaseCalibration | null;
  /** First prompts after a load, against the warm fit: median of measured / calibrated − 1. */
  coldStart: { runs: number; medianExtra: number | null };
}

/** Pure predictions for every saved session, recomputed with `profile`, as calibration observations. */
export function calibrationRuns(sessions: SavedSession[], profile: DeviceProfile): { runs: CalRun[]; skipped: OllamaCalibration["skipped"] } {
  const runs: CalRun[] = [];
  const skipped: OllamaCalibration["skipped"] = [];
  for (const s of sessions) {
    if (!s.facts) {
      skipped.push({ id: s.id, label: s.label, reason: "no tensor table was saved with it" });
      continue;
    }
    // A run on another thread count than the ceilings were measured at is a different machine for the
    // roofline: fitting it would blend two configurations into one scale.
    const ran = s.result.engineConfig?.threads;
    const at = profile.ceilings.threads;
    if (ran && at && ran !== at) {
      skipped.push({ id: s.id, label: s.label, reason: `it ran llama.cpp on ${ran} threads and the ceilings were measured on ${at}` });
      continue;
    }
    const p = predictRun(s.result, s.facts, profile.ceilings);
    if ("error" in p) {
      skipped.push({ id: s.id, label: s.label, reason: p.error });
      continue;
    }
    const tooFast = p.prefill.measured * IMPOSSIBLE_SPEEDUP < p.prefill.predicted;
    const coldStart = s.result.engine.loadMs > COLD_LOAD_MS;
    const prefill = { roofS: p.prefill.predicted, measS: p.prefill.measured };
    runs.push({
      id: s.id,
      label: s.label,
      model: s.result.model,
      createdMs: s.createdMs,
      promptTokens: p.promptTokens,
      prefillTokens: p.prefillTokens ?? p.promptTokens,
      coldStart,
      prefill: tooFast || coldStart ? null : prefill,
      prefillExcluded: tooFast
        ? `prefill took ${Math.round((100 * p.prefill.measured) / p.prefill.predicted)}% of the time the roofline allows, so Ollama answered part of the prompt from its cache`
        : coldStart
          ? "the first prompt after loading the model, which is not steady state (see the cold-start penalty)"
          : undefined,
      coldPrefill: coldStart && !tooFast ? prefill : undefined,
      decode: { roofS: 1 / p.decode.predicted, measS: 1 / p.decode.measured },
    });
  }
  return { runs, skipped };
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : null;
};

/** Error in the unit the phase is shown in: prefill as time, decode as tokens per second. */
export function phaseError(phase: "prefill" | "decode", predS: number, measS: number): number {
  return phase === "prefill" ? (predS - measS) / measS : (1 / predS - 1 / measS) / (1 / measS);
}

function calibratePhase(phase: "prefill" | "decode", obs: { id: string; o: Obs }[]): PhaseCalibration | null {
  if (obs.length < MIN_RUNS_FOR_CALIBRATION) return null;
  const fit = fitPhase(obs.map((x) => x.o));
  if (!fit) return null;
  const rows = obs.map(({ id, o }) => {
    const others = fitPhase(obs.filter((x) => x.id !== id).map((x) => x.o));
    return { id, roofS: o.roofS, measS: o.measS, calS: others ? applyFit(others, o.roofS) : null };
  });
  return {
    fit,
    rows,
    pureMedianAbs: median(rows.map((r) => Math.abs(phaseError(phase, r.roofS, r.measS))))!,
    calMedianAbs: median(rows.filter((r) => r.calS !== null).map((r) => Math.abs(phaseError(phase, r.calS!, r.measS)))),
  };
}

export function calibrate(sessions: SavedSession[], profile: DeviceProfile): OllamaCalibration {
  const { runs, skipped } = calibrationRuns(sessions, profile);
  const prefill = calibratePhase("prefill", runs.filter((r) => r.prefill).map((r) => ({ id: r.id, o: r.prefill! })));
  const cold = runs.filter((r) => r.coldPrefill);
  return {
    profileId: profile.id,
    profileLabel: profile.label,
    runs,
    skipped,
    models: [...new Set(runs.map((r) => r.model))],
    prefill,
    decode: calibratePhase("decode", runs.map((r) => ({ id: r.id, o: r.decode }))),
    coldStart: { runs: cold.length, medianExtra: prefill ? median(cold.map((r) => r.coldPrefill!.measS / applyFit(prefill.fit, r.coldPrefill!.roofS) - 1)) : null },
  };
}

export interface CalibratedPrediction {
  prefillS: number | null;
  decodeTps: number | null;
  prefillFit: PhaseFit | null;
  decodeFit: PhaseFit | null;
  /** Runs behind each fit. */
  prefillRuns: number;
  decodeRuns: number;
  profileId: string;
}

/**
 * Calibrated prediction for a run with these roofline times (prefill seconds, decode seconds per token),
 * fitted on the saved runs except `excludeId`, so a saved run is never predicted by a fit that saw it.
 */
export function calibratedPrediction(cal: OllamaCalibration, roof: { prefillS: number; decodeS: number }, excludeId?: string): CalibratedPrediction | null {
  const fitOn = (phase: "prefill" | "decode") => {
    const obs = cal.runs.filter((r) => r.id !== excludeId && (phase === "decode" || r.prefill)).map((r) => (phase === "prefill" ? r.prefill! : r.decode));
    return obs.length >= MIN_RUNS_FOR_CALIBRATION ? { fit: fitPhase(obs), n: obs.length } : { fit: null, n: obs.length };
  };
  const p = fitOn("prefill");
  const d = fitOn("decode");
  if (!p.fit && !d.fit) return null;
  return {
    prefillS: p.fit ? applyFit(p.fit, roof.prefillS) : null,
    decodeTps: d.fit ? 1 / applyFit(d.fit, roof.decodeS) : null,
    prefillFit: p.fit,
    decodeFit: d.fit,
    prefillRuns: p.n,
    decodeRuns: d.n,
    profileId: cal.profileId,
  };
}
