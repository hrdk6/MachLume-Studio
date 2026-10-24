import type { Backend, Ceilings } from "../bench/types";
import type { VerifiedRun } from "../engine/types";
import quality from "../data/quality.json";
import type { Calibration } from "./runs";
import { calibrated } from "./runs";
import { fitCheck, memoryEstimate, type MemoryEstimate } from "./memory";
import { predict } from "./predict";
import { QUANTS, quantIdsFor } from "./quant";
import type { ModelArch, QuantId } from "./types";

export interface QualityEntry {
  model: string;
  metric: string;
  value: number;
  variant: string;
  source_url: string;
  retrieved_on: string;
}

export const QUALITY_METRICS: Record<string, { label: string; note: string }> = quality.metrics;
export const QUALITY: QualityEntry[] = quality.entries;
export const QUANT_EVIDENCE = quality.quantization_evidence;

export interface Constraints {
  ramGB: number | null;
  promptTokens: number;
  genTokens: number;
  /** Max acceptable TTFT for promptTokens (s). */
  maxTtftS: number | null;
  /** Min acceptable decode speed (tok/s). */
  minTps: number | null;
  /** Quality filter: metric id and minimum value. */
  minQuality: { metric: string; value: number } | null;
  /**
   * Optimistic assumption: treat a 4-bit build as having the unquantized model's published score.
   * Off by default: without it, 4-bit configurations have unknown quality (no published figure exists
   * for MLC's q4 schemes) and are excluded from quality-filtered ranking.
   */
  assumeQ4Lossless: boolean;
  /** Device can run f16 shaders. null = unknown (manual/fleet ceilings). */
  hasF16: boolean | null;
  limits: Record<string, number>;
  /** Which engine the ceilings describe; only that engine's formats are candidates. Default WebGPU. */
  backend?: Backend;
}

export interface Candidate {
  key: string;
  model: ModelArch;
  quant: QuantId;
  mem: MemoryEstimate;
  ttftS: number;
  tps: number;
  /** Which prediction the speeds come from. */
  speedSource: "pure" | "calibrated";
  quality: { value: number; entry: QualityEntry; assumed: boolean } | null;
  verified: VerifiedRun | null;
  hasBuild: boolean;
  /** Constraint violations in order of importance; empty = passes every constraint. */
  rejects: string[];
}

/** Quality for (model, quant) under one metric, or null when no source covers it. */
export function qualityFor(m: ModelArch, quant: QuantId, metric: string, assumeQ4Lossless: boolean): Candidate["quality"] {
  const entry = QUALITY.find((q) => q.model === m.id && q.metric === metric);
  if (!entry) return null;
  // Published numbers are for the original weights. fp16/fp32 builds are treated as that model;
  // quantized builds (4-bit MLC, llama.cpp Q4_0/Q8_0) only with the explicit optimistic assumption.
  if (QUANTS[quant].weightBits < 16) return assumeQ4Lossless ? { value: entry.value, entry, assumed: true } : null;
  return { value: entry.value, entry, assumed: false };
}

export function evaluateCandidates(
  models: readonly ModelArch[],
  c: Ceilings,
  k: Constraints,
  qualityMetric: string,
  runs: VerifiedRun[],
  cal: Calibration | null,
): Candidate[] {
  const out: Candidate[] = [];
  for (const m of models) {
    for (const quant of quantIdsFor(k.backend ?? "webgpu")) {
      const kv = k.promptTokens + k.genTokens;
      // llama.cpp reserves its whole context window (the build default) up front.
      const mem = memoryEstimate(m, quant, kv, QUANTS[quant].backend === "cpu" ? Math.max(kv, m.engine[quant]?.defaultContext ?? kv) : kv);
      const p = predict(m, quant, c, { promptTokens: k.promptTokens, genTokens: k.genTokens, kvContext: kv, batch: 1 });
      const ttftS = cal ? calibrated(cal, p.prefill.roofS) : p.ttftS;
      const tps = cal ? 1 / calibrated(cal, p.decode.roofS) : p.decodeTps;
      const q = qualityFor(m, quant, qualityMetric, k.assumeQ4Lossless);
      const rejects: string[] = [];
      const needsF16 = QUANTS[quant].compute === "f16";
      if (needsF16 && k.hasF16 === false) rejects.push("needs shader-f16, which this device lacks");
      const fit = fitCheck(mem, k.limits, k.ramGB, QUANTS[quant].backend);
      if (!fit.ok) rejects.push(...fit.reasons.map((r) => r.replace(/\.$/, "")));
      if (k.maxTtftS !== null && ttftS > k.maxTtftS) rejects.push(`TTFT ${fmtS(ttftS)} is over the ${fmtS(k.maxTtftS)} target`);
      if (k.minTps !== null && tps < k.minTps) rejects.push(`decode ${tps.toFixed(1)} tok/s is under the ${k.minTps} tok/s target`);
      if (k.minQuality) {
        const qq = qualityFor(m, quant, k.minQuality.metric, k.assumeQ4Lossless);
        if (!qq) rejects.push(QUANTS[quant].weightBits < 16 ? "quality unknown: no published score for this quantized format" : "quality unknown: no published score in this metric");
        else if (qq.value < k.minQuality.value) rejects.push(`quality ${qq.value} is under the ${k.minQuality.value} minimum`);
      }
      const verified = runs.find((r) => r.modelId === m.id && r.quant === quant) ?? null;
      out.push({ key: `${m.id}/${quant}`, model: m, quant, mem, ttftS, tps, speedSource: cal ? "calibrated" : "pure", quality: q, verified, hasBuild: Boolean(m.engine[quant]), rejects });
    }
  }
  return out;
}

const fmtS = (s: number) => (s >= 1 ? `${s.toFixed(2)} s` : `${(s * 1e3).toFixed(0)} ms`);

export type Axis = "speed" | "memory" | "quality" | "ttft";

export function axisValue(c: Candidate, a: Axis): number | null {
  if (a === "speed") return c.tps;
  if (a === "memory") return c.mem.total / 1e9;
  if (a === "ttft") return c.ttftS;
  return c.quality?.value ?? null;
}

/** Higher is better for speed and quality; lower for memory and TTFT. */
export const BETTER_HIGH: Record<Axis, boolean> = { speed: true, quality: true, memory: false, ttft: false };

/**
 * Pareto front over the given axes: a candidate is on the front when no other candidate is at
 * least as good on every axis and strictly better on one. Candidates missing a value on any
 * axis (unknown quality) are excluded rather than guessed.
 */
export function paretoFront(cands: Candidate[], axes: Axis[]): Set<string> {
  const pts = cands
    .map((c) => ({ c, v: axes.map((a) => axisValue(c, a)) }))
    .filter((p) => p.v.every((x) => x !== null)) as { c: Candidate; v: number[] }[];
  const score = (v: number[]) => v.map((x, i) => (BETTER_HIGH[axes[i]!] ? x : -x));
  const front = new Set<string>();
  for (const p of pts) {
    const s = score(p.v);
    const dominated = pts.some((o) => {
      if (o === p) return false;
      const t = score(o.v);
      return t.every((x, i) => x >= s[i]!) && t.some((x, i) => x > s[i]!);
    });
    if (!dominated) front.add(p.c.key);
  }
  return front;
}

/**
 * Ranking of configurations that pass every constraint: highest quality first when a quality
 * metric is in use (unknown quality last), then fastest decode, then smallest memory.
 */
export function rankPassing(cands: Candidate[], qualityMetric: string | null): Candidate[] {
  return cands
    .filter((c) => c.rejects.length === 0)
    .sort((a, b) => {
      if (qualityMetric) {
        const qa = a.quality?.value ?? -Infinity;
        const qb = b.quality?.value ?? -Infinity;
        if (qa !== qb) return qb - qa;
      }
      if (Math.abs(a.tps - b.tps) / Math.max(a.tps, b.tps) > 0.02) return b.tps - a.tps;
      return a.mem.total - b.mem.total;
    });
}

/** One-line reason for a recommended configuration. */
export function reasonFor(c: Candidate, rank: number, frontier: boolean): string {
  const parts = [`${c.tps.toFixed(c.tps < 10 ? 1 : 0)} tok/s`, `TTFT ${fmtS(c.ttftS)}`, `${(c.mem.total / 1e9).toFixed(2)} GB`];
  if (c.quality) parts.push(`${c.quality.assumed ? "assumed " : ""}quality ${c.quality.value}`);
  const lead = rank === 0 ? "Best match" : frontier ? "On the trade-off frontier" : "Meets every constraint";
  return `${lead}: ${parts.join(", ")}${c.verified ? " (a verified run exists on this device)" : ""}.`;
}
