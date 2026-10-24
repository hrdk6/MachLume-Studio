import { bandwidthProbe } from "../bench/suite";
import { summarize } from "../bench/stats";
import type { DeviceProfile } from "../bench/types";
import { DEFAULT_OVERHEAD, predict } from "../model/predict";
import type { ModelArch, QuantId } from "../model/types";
import { newId } from "../state/store";
import { promptFor } from "./prompts";
import type { DecodeKernelProfile, DispatchCounts, EngineProgress, FrozenPrediction, GpuCounts, InferenceEngine, Trial, VerifiedRun } from "./types";
import { decodeProfile, wholeProfile } from "./kernels";

/** (whole generation − prefill-only generation) / decode steps, per counter. */
function average(xs: GpuCounts[]): GpuCounts {
  const out = {} as GpuCounts;
  for (const k of Object.keys(xs[0]!) as (keyof GpuCounts)[]) out[k] = xs.reduce((a, x) => a + x[k], 0) / xs.length;
  return out;
}

export function perToken(whole: GpuCounts, prefill: GpuCounts, steps: number): GpuCounts {
  const out = {} as GpuCounts;
  for (const k of Object.keys(whole) as (keyof GpuCounts)[]) out[k] = (whole[k] - prefill[k]) / steps;
  return out;
}

export interface VerifyOptions {
  model: ModelArch;
  quant: QuantId;
  /** Nominal prompt lengths to run (32 / 128 / 512). */
  buckets: number[];
  genTokens: number;
  /** Measured trials per bucket after the warm-up. */
  trials: number;
  contextWindow: number;
  profile: DeviceProfile;
  signal: AbortSignal;
  onProgress: (p: EngineProgress & { fraction: number }) => void;
  fromCache: boolean;
  /** Bandwidth probe run before and after the trials (thermal evidence); the GPU GEMV probe by default. */
  probe?: (signal: AbortSignal) => Promise<number | null>;
}

export class VerifyCancelled extends Error {}

/** Pure-roofline prediction frozen at run time, using the engine's real prompt token count. */
export function freezePrediction(m: ModelArch, quant: QuantId, profile: DeviceProfile, promptTokens: number, genTokens: number): FrozenPrediction {
  const p = predict(m, quant, profile.ceilings, { promptTokens, genTokens, kvContext: promptTokens + genTokens, batch: 1 }, DEFAULT_OVERHEAD);
  return {
    ttftS: p.ttftS,
    decodeTps: p.decodeTps,
    ttftRoofS: p.prefill.roofS,
    tpotRoofS: p.decode.roofS,
    overheadPrefillS: p.prefill.overheadS,
    overheadDecodeS: p.decode.overheadS,
    assumedDispatchesPerLayer: DEFAULT_OVERHEAD.dispatchesPerLayer,
  };
}

/**
 * Trial protocol (METHODOLOGY.md §3), per prompt bucket:
 *  1. one warm-up generation of G tokens, discarded (includes shader compilation)
 *  2. one 1-token generation: the WebGPU calls of a prefill alone
 *  3. `trials` measured generations of exactly G tokens, greedy, chat reset before each;
 *     per-token call counts = (trial − prefill-only) / (G − 1), averaged over the trials
 * plus a GEMV bandwidth probe before and after everything (thermal evidence).
 * Model load time is measured separately and never mixed into TTFT.
 */
export async function runVerify(engine: InferenceEngine, opts: VerifyOptions): Promise<VerifiedRun[]> {
  const { model: m, quant, genTokens: G } = opts;
  const build = m.engine[quant];
  if (!build) throw new Error(`No engine build for ${m.name} ${quant}`);
  const probe = opts.probe ?? bandwidthProbe;
  const steps = 2 + opts.buckets.length * ((engine.countsCalls ? 3 : 2) + opts.trials) + 1;
  let step = 0;
  const report = (phase: EngineProgress["phase"], text: string, progress = 0) =>
    opts.onProgress({ phase, text, progress, fraction: Math.min(1, (step + progress) / steps) });
  const check = () => {
    if (opts.signal.aborted) throw new VerifyCancelled("Stopped.");
  };

  report("load", "Measuring memory bandwidth before the run");
  const before = await probe(opts.signal);
  step++;
  check();

  // GGUF builds load from their file URL; WebLLM builds by model id.
  const { loadS } = await engine.load(build.url ?? build.modelId, opts.contextWindow, (p) => report(p.phase, p.text, p.progress));
  step++;
  check();

  const raw: { bucket: number; prefillOnly: Trial | null; warmup: Trial; trials: Trial[]; kernels: DecodeKernelProfile | null; prefillKernels: DecodeKernelProfile | null }[] = [];
  try {
    for (const bucket of opts.buckets) {
      const prompt = promptFor(bucket);
      // Warm-up first: the first generation also pays for shader compilation and cache warm-up.
      report("warmup", `Prompt ≈${bucket} tokens: warm-up generation (discarded)`);
      const warmup = await engine.generate({ prompt, maxTokens: G });
      step++;
      check();
      let prefillOnly: Trial | null = null;
      if (engine.countsCalls) {
        report("warmup", `Prompt ≈${bucket} tokens: prefill alone (separates prefill from decode counts)`);
        prefillOnly = await engine.generate({ prompt, maxTokens: 1 });
        step++;
        check();
      }
      const trials: Trial[] = [];
      for (let k = 0; k < opts.trials; k++) {
        report("trial", `Prompt ≈${bucket} tokens: trial ${k + 1} of ${opts.trials}`);
        trials.push(await engine.generate({ prompt, maxTokens: G }));
        step++;
        check();
      }
      // Separate profiled generations (timestamped passes): attribute GPU time to kernels.
      let kernels: DecodeKernelProfile | null = null;
      let prefillKernels: DecodeKernelProfile | null = null;
      if (engine.profile) {
        report("trial", `Prompt ≈${bucket} tokens: kernel profile (not a timing trial)`);
        const whole = await engine.profile({ prompt, maxTokens: G });
        const pre = whole ? await engine.profile({ prompt, maxTokens: 1 }) : null;
        if (whole && pre) {
          kernels = decodeProfile(whole, pre, Math.max(1, G - 1));
          prefillKernels = wholeProfile(pre);
        }
        check();
      }
      raw.push({ bucket, prefillOnly, warmup, trials, kernels, prefillKernels });
    }
  } finally {
    // Free GPU memory before the after-probe (and before anything else on a phone).
    await engine.unload().catch(() => {});
  }

  report("done", "Measuring memory bandwidth after the run");
  const after = await probe(opts.signal);

  return raw.map(({ bucket, prefillOnly, warmup, trials, kernels, prefillKernels }) => {
    const promptTokens = trials[0]!.promptTokens;
    // Per-token counts: (measured trial − prefill-only generation) / decode steps, averaged over trials.
    const counted = trials.filter((t) => t.gpu);
    const dispatch: DispatchCounts | null =
      prefillOnly?.gpu && counted.length
        ? {
            prefill: prefillOnly.gpu,
            perDecodeToken: average(counted.map((t) => perToken(t.gpu!, prefillOnly!.gpu!, Math.max(1, t.completionTokens - 1)))),
          }
        : null;
    return {
      id: newId(),
      createdAt: new Date().toISOString(),
      profileId: opts.profile.id,
      modelId: m.id,
      quant,
      engineModelId: build.modelId,
      engine: engine.name,
      promptBucket: bucket,
      genTokens: G,
      contextWindow: opts.contextWindow,
      loadS,
      fromCache: opts.fromCache,
      warmup,
      trials,
      ttft: summarize(trials.map((t) => t.ttftS)),
      decodeTps: summarize(trials.map((t) => t.decodeTps)),
      promptTokens,
      dispatch,
      predicted: freezePrediction(m, quant, opts.profile, promptTokens, G),
      probe: before !== null && after !== null ? { before, after } : undefined,
      kernels,
      prefillKernels,
    };
  });
}
