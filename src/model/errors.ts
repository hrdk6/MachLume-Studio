import type { DeviceProfile } from "../bench/types";
import type { DecodeKernelProfile, KernelCategory, VerifiedRun } from "../engine/types";
import { modelById } from "./catalog";
import { DEFAULT_OVERHEAD, dispatchesPerForward, predict } from "./predict";
import { QUANTS } from "./quant";

/**
 * Prediction-error analysis for verified runs. Every cause is a hypothesis judged against evidence
 * that was actually measured (engine counters, WebGPU call counts, the kernel profile, the
 * bandwidth probe); when the evidence does not exist the verdict says so instead of guessing.
 * docs/METHODOLOGY.md §4.
 */

export type Verdict = "supported" | "not supported" | "not enough evidence";

export interface Hypothesis {
  id: string;
  title: string;
  phase: "decode" | "prefill" | "both";
  verdict: Verdict;
  evidence: string;
}

export interface TimeSplit {
  /** Measured time per decoded token (s). */
  measuredS: number;
  /** Blocked on GPU promises (mapAsync / onSubmittedWorkDone). */
  gpuWaitS: number | null;
  /** The rest: JavaScript/WASM on the CPU (encoding kernels, tokenizer, bookkeeping). */
  cpuS: number | null;
  /** Sum of compute-pass durations from the kernel profile. */
  gpuBusyS: number | null;
  /** GPU time by kernel category from the profile. */
  categories: { category: KernelCategory; s: number }[] | null;
  /** Model: roofline part and assumed overhead. */
  roofS: number;
  overheadAssumedS: number;
  overheadCountedS: number | null;
}

export interface RunErrors {
  ttftErr: number;
  decodeErr: number;
  decode: TimeSplit;
  hypotheses: Hypothesis[];
}

const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`;
const ms = (s: number) => `${(s * 1e3).toFixed(2)} ms`;
const catS = (k: DecodeKernelProfile | null | undefined, cats: KernelCategory[]) =>
  k ? k.categories.filter((c) => cats.includes(c.category)).reduce((s, c) => s + c.usPerToken, 0) / 1e6 : null;

/**
 * CPU runs (llama.cpp through wllama). There are no call counts or kernel timestamps, so the evidence
 * is the work the model counts against the time the engine reported: the rate the engine actually
 * reached, compared with the ceilings my kernels (which mirror llama.cpp's inner loops) reached.
 */
function analyzeCpuRun(run: VerifiedRun, profile: DeviceProfile | null, allRuns: VerifiedRun[], ttftErr: number, decodeErr: number): RunErrors {
  const m = modelById(run.modelId)!;
  const measTpot = 1 / run.decodeTps.median;
  const c = profile?.ceilings;
  const hyps: Hypothesis[] = [];
  const pred = c ? predict(m, run.quant, c, { promptTokens: run.promptTokens, genTokens: run.genTokens, kvContext: run.promptTokens + run.genTokens, batch: 1 }) : null;
  if (pred) {
    const w = pred.decode.ops.filter((o) => o.op === "qkvo" || o.op === "ffn" || o.op === "lm_head");
    const bytes = w.reduce((s, o) => s + o.bytes, 0);
    const flops = w.reduce((s, o) => s + o.flops, 0);
    const bw = bytes / measTpot / 1e9;
    const rate = flops / measTpot / 1e9;
    const bwCeil = w[0]!.bwUsed;
    const dotCeil = w[0]!.computeUsed;
    const share = Math.max(bw / bwCeil, rate / dotCeil);
    hyps.push({
      id: "cpu-kernels",
      title: "The engine's kernels reach less of the CPU ceilings than my benchmark kernels",
      phase: "decode",
      verdict: share < 0.6 ? "supported" : "not supported",
      evidence: `Each token reads ${(bytes / 1e6).toFixed(0)} MB of weights and does ${(flops / 1e9).toFixed(2)} GFLOP of matmuls. At the measured ${ms(measTpot)} per token that is ${bw.toFixed(1)} GB/s (${((bw / bwCeil) * 100).toFixed(0)}% of the ${bwCeil.toFixed(1)} GB/s GEMV ceiling) and ${rate.toFixed(1)} GFLOP/s (${((rate / dotCeil) * 100).toFixed(0)}% of the ${dotCeil.toFixed(0)} GFLOP/s dot rate), counting matmul work only. The benchmark kernels use the same block formats and SIMD instructions as llama.cpp's, so the gap is in the engine build, not in the formats; this run cannot say which part of it (64-bit memory bounds checks, thread synchronisation per operation, activation quantisation) costs most.`,
    });
    const pf = pred.prefill.ops.filter((o) => o.op === "qkvo" || o.op === "ffn" || o.op === "lm_head");
    const pFlops = pf.reduce((s, o) => s + o.flops, 0);
    const pRate = pFlops / run.ttft.median / 1e9;
    const pCeil = pf.find((o) => o.op === "ffn")!.computeUsed;
    hyps.push({
      id: "cpu-prefill",
      title: "Prefill matmuls below the in-cache dot-product rate",
      phase: "prefill",
      verdict: pRate < 0.5 * pCeil ? "supported" : "not supported",
      evidence: `Prefill of ${run.promptTokens} tokens is ${(pFlops / 1e9).toFixed(1)} GFLOP of matmuls; in the measured TTFT of ${ms(run.ttft.median)} that is ${pRate.toFixed(1)} GFLOP/s, ${((pRate / pCeil) * 100).toFixed(0)}% of the ${pCeil.toFixed(0)} GFLOP/s my dot-product kernel reached with data in cache.`,
    });
  }
  if (/compat build/.test(run.engine))
    hyps.push({
      id: "cpu-compat",
      title: "Compatibility build of the engine",
      phase: "both",
      verdict: "supported",
      evidence: "This browser lacks JSPI or 64-bit WebAssembly memory, so the engine ran its compatibility build, which its authors document as significantly slower. The benchmarks do not use either feature, so this is not in the ceilings.",
    });

  /* Context growth across runs, as for the GPU */
  const peers = allRuns.filter((r) => r.modelId === run.modelId && r.quant === run.quant && r.profileId === run.profileId);
  const sorted = [...peers].sort((a, b) => a.promptTokens - b.promptTokens);
  if (new Set(sorted.map((r) => r.promptTokens)).size >= 2) {
    const lo = sorted[0]!;
    const hi = sorted[sorted.length - 1]!;
    const dMeas = 1 / hi.decodeTps.median - 1 / lo.decodeTps.median;
    const dPred = 1 / hi.predicted.decodeTps - 1 / lo.predicted.decodeTps;
    const dCtx = hi.promptTokens - lo.promptTokens;
    hyps.push({
      id: "context",
      title: "Cost growing with context length",
      phase: "decode",
      verdict: dMeas > 2 * Math.max(dPred, 0) + 0.05 * (1 / lo.decodeTps.median) ? "supported" : "not supported",
      evidence: `From ${lo.promptTokens} to ${hi.promptTokens} prompt tokens the time per token grew ${ms(dMeas)} (${((dMeas / dCtx) * 1e6).toFixed(1)} µs per extra context token); the model predicts ${((dPred / dCtx) * 1e6).toFixed(2)} µs. llama.cpp's attention reads an fp16 KV cache, converting every value to f32 through a lookup table on WebAssembly.`,
    });
  } else hyps.push({ id: "context", title: "Cost growing with context length", phase: "decode", verdict: "not enough evidence", evidence: "Needs runs of this model at two or more prompt lengths." });

  const tps = run.trials.map((x) => x.decodeTps);
  const drift = tps.length > 1 ? (tps[tps.length - 1]! - tps[0]!) / tps[0]! : 0;
  const probeDrop = run.probe ? (run.probe.before - run.probe.after) / run.probe.before : null;
  hyps.push({
    id: "thermal",
    title: "Thermal throttling during the run",
    phase: "both",
    verdict: probeDrop === null ? "not enough evidence" : probeDrop > 0.1 || drift < -0.15 ? "supported" : "not supported",
    evidence:
      probeDrop === null
        ? "The bandwidth probe before/after the run was unavailable."
        : `4-bit GEMV bandwidth ${run.probe!.before.toFixed(1)} GB/s before and ${run.probe!.after.toFixed(1)} GB/s after (${pct(-probeDrop)}); decode speed changed ${pct(drift)} from the first to the last trial.`,
  });
  hyps.push({
    id: "memory",
    title: "Memory pressure (swapping, other apps)",
    phase: "both",
    verdict: "not enough evidence",
    evidence: "Browsers do not expose system memory pressure to web pages, so this cannot be measured here. A tab killed mid-run is reported on reload.",
  });
  return {
    ttftErr,
    decodeErr,
    decode: { measuredS: measTpot, gpuWaitS: null, cpuS: null, gpuBusyS: null, categories: null, roofS: run.predicted.tpotRoofS, overheadAssumedS: 0, overheadCountedS: null },
    hypotheses: hyps,
  };
}

export function analyzeRun(run: VerifiedRun, profile: DeviceProfile | null, allRuns: VerifiedRun[]): RunErrors {
  if (QUANTS[run.quant].backend === "cpu") {
    const p0 = run.predicted;
    return analyzeCpuRun(run, profile, allRuns, (p0.ttftS - run.ttft.median) / run.ttft.median, (p0.decodeTps - run.decodeTps.median) / run.decodeTps.median);
  }
  const m = modelById(run.modelId)!;
  const p = run.predicted;
  const measTpot = 1 / run.decodeTps.median;
  const ttftErr = (p.ttftS - run.ttft.median) / run.ttft.median;
  const decodeErr = (p.decodeTps - run.decodeTps.median) / run.decodeTps.median;
  const c = profile?.ceilings;
  const sync = c ? (c.syncWorkerUs ?? c.syncUs) : null;
  const assumedDisp = dispatchesPerForward(m, DEFAULT_OVERHEAD);
  const t = run.dispatch?.perDecodeToken;
  const waits = t ? Math.max(1, t.maps + t.syncs) : null;
  const overheadCountedS = c && t && sync !== null ? (t.dispatches * c.dispatchUs + waits! * sync) * 1e-6 : null;
  const gpuWaitS = t ? t.waitMs / 1e3 : null;
  const cpuS = gpuWaitS !== null ? Math.max(0, measTpot - gpuWaitS) : null;
  const k = run.kernels;
  const gpuBusyS = k ? k.busyUs / 1e6 : null;
  const hyps: Hypothesis[] = [];
  const pred = c ? predict(m, run.quant, c, { promptTokens: run.promptTokens, genTokens: run.genTokens, kvContext: run.promptTokens + run.genTokens, batch: 1 }) : null;
  const op = (name: string) => pred?.decode.ops.find((o) => o.op === name);

  /* Decode: matmul kernels vs the measured GEMV bandwidth */
  if (pred) {
    const w = ["qkvo", "ffn", "lm_head"].map(op).filter(Boolean) as NonNullable<ReturnType<typeof op>>[];
    const bytes = w.reduce((s, o) => s + o.bytes, 0);
    const modelS = w.reduce((s, o) => s + o.timeS, 0);
    const mm = catS(k, ["matmul"]);
    if (mm !== null && mm > 0) {
      const bw = bytes / mm / 1e9;
      const ceil = w[0]!.bwUsed;
      hyps.push({
        id: "matmul",
        title: "Engine matrix-vector kernels reach less of the bandwidth than my benchmark",
        phase: "decode",
        verdict: bw < 0.8 * ceil ? "supported" : "not supported",
        evidence: `Profiled matmul kernels took ${ms(mm)} per token for ${(bytes / 1e6).toFixed(0)} MB of weights: ${bw.toFixed(1)} GB/s, ${((bw / ceil) * 100).toFixed(0)}% of the ${ceil.toFixed(1)} GB/s GEMV ceiling (the model assumed 100%, i.e. ${ms(modelS)}).`,
      });
    } else
      hyps.push({ id: "matmul", title: "Engine matrix-vector kernels reach less of the bandwidth than my benchmark", phase: "decode", verdict: "not enough evidence", evidence: "No kernel profile (this device does not expose timestamp-query)." });

    /* Decode: attention kernel */
    const att = op("attention")!;
    const attS = catS(k, ["attention"]);
    if (attS !== null && attS > 0) {
      const kvBytes = 2 * m.layers * m.kvHeads * m.headDim * (run.promptTokens + run.genTokens / 2) * QUANTS[run.quant].dtypeBytes;
      hyps.push({
        id: "attention",
        title: "Decode attention kernel far below the bandwidth roofline",
        phase: "decode",
        verdict: attS > 2 * att.timeS && attS > 0.05 * measTpot ? "supported" : "not supported",
        evidence: `The paged-KV decode attention took ${ms(attS)} per token to read about ${(kvBytes / 1e6).toFixed(1)} MB of KV cache (${(kvBytes / attS / 1e9).toFixed(1)} GB/s); the model expected ${ms(att.timeS)}. At batch 1 the kernel has little parallelism (${m.kvHeads} KV heads per layer), so it is latency-bound rather than bandwidth-bound.`,
      });
    }

    /* Decode: many small kernels */
    const small = catS(k, ["norm", "rope / kv append", "elementwise", "other"]);
    if (small !== null) {
      const otherModel = op("other")!.timeS;
      const passes = k!.categories.filter((x) => ["norm", "rope / kv append", "elementwise", "other"].includes(x.category)).reduce((s, x) => s + x.passesPerToken, 0);
      hyps.push({
        id: "small-kernels",
        title: "Fixed cost of many small kernels (norms, RoPE, elementwise)",
        phase: "decode",
        verdict: small > 0.1 * measTpot ? "supported" : "not supported",
        evidence: `${passes.toFixed(0)} small kernels per token took ${ms(small)} of GPU time (${((small / passes) * 1e6).toFixed(1)} µs each on average); their memory traffic alone would take ${ms(otherModel)}.`,
      });
    }
  }

  /* Decode: sampling work (measured by the profile) */
  const samp = catS(k, ["sampling"]);
  hyps.push({
    id: "sampling",
    title: "Per-token sampling (softmax and full-vocabulary argsort on the GPU)",
    phase: "decode",
    verdict: samp === null ? "not enough evidence" : samp > 0.15 * measTpot ? "supported" : "not supported",
    evidence:
      samp === null
        ? `WebLLM sorts all ${m.vocab.toLocaleString("en-US")} logits on the GPU every token; without a kernel profile its cost cannot be separated.`
        : `Sampling kernels (softmax, argsort of ${m.vocab.toLocaleString("en-US")} logits, top-p) took ${ms(samp)} per token, ${((samp / measTpot) * 100).toFixed(0)}% of the measured time.`,
  });

  /* Decode: waiting with the GPU idle, and CPU time */
  if (gpuWaitS !== null && cpuS !== null && t && c && sync !== null) {
    if (gpuBusyS !== null) {
      const idle = Math.max(0, gpuWaitS - gpuBusyS);
      hyps.push({
        id: "latency",
        title: "Round-trip latency: waiting while the GPU is idle",
        phase: "decode",
        verdict: idle > 0.15 * measTpot ? "supported" : "not supported",
        evidence: `The engine waited ${ms(gpuWaitS)} per token but the GPU was busy for ${ms(gpuBusyS)}: ${ms(idle)} of waiting with the GPU idle. Counted per token: ${t.submits.toFixed(0)} submits, ${t.maps.toFixed(0)} readback, ${t.writes.toFixed(0)} small CPU→GPU writes. The measured round trip in a worker is ${(sync / 1e3).toFixed(2)} ms; the model charges one per token.`,
      });
    }
    const encode = (t.dispatches * c.dispatchUs) / 1e6;
    hyps.push({
      id: "cpu",
      title: "CPU work per token (encoding kernels, tokenizer, bookkeeping)",
      phase: "decode",
      verdict: cpuS > 0.2 * measTpot ? "supported" : "not supported",
      evidence: `${ms(cpuS)} per token (${((cpuS / measTpot) * 100).toFixed(0)}%) is spent outside GPU waits. Encoding the ${t.dispatches.toFixed(0)} dispatches (the pure model assumed ${assumedDisp}) at the measured ${c.dispatchUs.toFixed(2)} µs each accounts for about ${ms(encode)}.`,
    });
  }

  /* Prefill efficiency, from the prefill kernel profile */
  if (pred) {
    const ffn = pred.prefill.ops.find((o) => o.op === "ffn")!;
    const pk = run.prefillKernels;
    const mmS = catS(pk, ["matmul"]);
    const mmFlops = pred.prefill.ops.filter((o) => o.op === "qkvo" || o.op === "ffn" || o.op === "lm_head").reduce((s, o) => s + o.flops, 0);
    if (mmS !== null && mmS > 0) {
      const rate = mmFlops / mmS / 1e9;
      hyps.push({
        id: "prefill-matmul",
        title: "Engine prefill matmuls below the measured matmul ceiling",
        phase: "prefill",
        verdict: ffn.bound === "compute" ? (rate < 0.5 * ffn.computeUsed ? "supported" : "not supported") : "not enough evidence",
        evidence: `Prefill matmul kernels took ${ms(mmS)} for ${(mmFlops / 1e9).toFixed(1)} GFLOP: ${rate.toFixed(0)} GFLOP/s, ${((rate / ffn.computeUsed) * 100).toFixed(0)}% of the ${ffn.computeUsed.toFixed(0)} GFLOP/s my GEMM kernel reached. ${ffn.bound === "compute" ? "" : "The model expected this prompt to be memory-bound, so the ceiling is not the main limit."}`,
      });
      const attP = catS(pk, ["attention"]);
      if (attP !== null && pk)
        hyps.push({
          id: "prefill-other",
          title: "Prefill time outside the matmuls",
          phase: "prefill",
          verdict: pk.busyUs / 1e6 - mmS > 0.3 * run.ttft.median ? "supported" : "not supported",
          evidence: `Of ${ms(pk.busyUs / 1e6)} of prefill GPU time, ${ms(mmS)} was matmuls, ${ms(attP)} attention and ${ms(pk.busyUs / 1e6 - mmS - attP)} other kernels; measured TTFT ${ms(run.ttft.median)}.`,
        });
    }
  }

  /* Dequantization */
  if (QUANTS[run.quant].dequant) {
    const q4 = c?.bwGemvQ4;
    const f16 = c?.bwGemvF16 ?? c?.bwGemvF32;
    hyps.push({
      id: "dequant",
      title: "Dequantization cost (unpacking 4-bit weights)",
      phase: "decode",
      verdict: q4 && f16 ? (q4 < 0.9 * f16 ? "supported" : "not supported") : "not enough evidence",
      evidence:
        q4 && f16
          ? `My 4-bit GEMV benchmark streams ${q4.toFixed(1)} GB/s of packed weights versus ${f16.toFixed(1)} GB/s for f16 (${((q4 / f16) * 100).toFixed(0)}%): ${q4 < 0.9 * f16 ? "unpacking costs measurable time on this GPU." : "unpacking can hide behind memory latency on this GPU, so it is not a necessary cost (the engine's own kernels may still pay it)."}`
          : "The 4-bit GEMV benchmark did not run on this profile.",
    });
  }

  /* Context growth across runs */
  const peers = allRuns.filter((r) => r.modelId === run.modelId && r.quant === run.quant && r.profileId === run.profileId);
  const lens = [...new Set(peers.map((r) => r.promptTokens))];
  if (lens.length >= 2) {
    const sorted = [...peers].sort((a, b) => a.promptTokens - b.promptTokens);
    const lo = sorted[0]!;
    const hi = sorted[sorted.length - 1]!;
    const dMeas = 1 / hi.decodeTps.median - 1 / lo.decodeTps.median;
    const dPred = 1 / hi.predicted.decodeTps - 1 / lo.predicted.decodeTps;
    const dCtx = hi.promptTokens - lo.promptTokens;
    hyps.push({
      id: "context",
      title: "Cost growing with context length",
      phase: "decode",
      verdict: dMeas > 2 * Math.max(dPred, 0) + 0.05 * (1 / lo.decodeTps.median) ? "supported" : "not supported",
      evidence: `From ${lo.promptTokens} to ${hi.promptTokens} prompt tokens the time per token grew ${ms(dMeas)} (${((dMeas / dCtx) * 1e6).toFixed(1)} µs per extra context token); reading the KV cache at the measured bandwidth predicts ${((dPred / dCtx) * 1e6).toFixed(2)} µs per token.`,
    });
  } else
    hyps.push({ id: "context", title: "Cost growing with context length", phase: "decode", verdict: "not enough evidence", evidence: "Needs runs of this model at two or more prompt lengths." });

  /* Thermal throttling */
  const tps = run.trials.map((x) => x.decodeTps);
  const drift = tps.length > 1 ? (tps[tps.length - 1]! - tps[0]!) / tps[0]! : 0;
  const probeDrop = run.probe ? (run.probe.before - run.probe.after) / run.probe.before : null;
  hyps.push({
    id: "thermal",
    title: "Thermal throttling during the run",
    phase: "both",
    verdict: probeDrop === null ? "not enough evidence" : probeDrop > 0.1 || drift < -0.15 ? "supported" : "not supported",
    evidence:
      probeDrop === null
        ? "The bandwidth probe before/after the run was unavailable."
        : `GEMV bandwidth ${run.probe!.before.toFixed(1)} GB/s before and ${run.probe!.after.toFixed(1)} GB/s after (${pct(-probeDrop)}); decode speed changed ${pct(drift)} from the first to the last trial.`,
  });

  /* Memory pressure: not observable from a page */
  hyps.push({
    id: "memory",
    title: "Memory pressure (swapping, other apps)",
    phase: "both",
    verdict: "not enough evidence",
    evidence: "Browsers do not expose system memory pressure to web pages, so this cannot be measured here. A tab killed mid-run is reported on reload.",
  });

  return {
    ttftErr,
    decodeErr,
    decode: {
      measuredS: measTpot,
      gpuWaitS,
      cpuS,
      gpuBusyS,
      categories: k ? k.categories.map((x) => ({ category: x.category, s: x.usPerToken / 1e6 })) : null,
      roofS: p.tpotRoofS,
      overheadAssumedS: p.overheadDecodeS,
      overheadCountedS,
    },
    hypotheses: hyps,
  };
}

/** Where the model is most wrong across runs: phase and prompt length with the largest |error|. */
export function summarizeErrors(runs: VerifiedRun[]): { phase: "prefill" | "decode"; worst: VerifiedRun; err: number } | null {
  let best: { phase: "prefill" | "decode"; worst: VerifiedRun; err: number } | null = null;
  for (const r of runs) {
    const e1 = (r.predicted.ttftS - r.ttft.median) / r.ttft.median;
    const e2 = (r.predicted.decodeTps - r.decodeTps.median) / r.decodeTps.median;
    for (const [phase, err] of [
      ["prefill", e1],
      ["decode", e2],
    ] as const)
      if (!best || Math.abs(err) > Math.abs(best.err)) best = { phase, worst: r, err };
  }
  return best;
}
