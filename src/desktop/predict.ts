/**
 * The roofline prediction for a recorded Ollama run, made from three things and nothing measured
 * during the run: the model's shape and exact tensor bytes (Ollama's /api/show), this PC's native
 * CPU ceilings (the Measure screen), and llama.cpp's configuration (Ollama's log, or its defaults).
 * The same equations as the window engines' predictions (src/model, MODEL.md §5 and §10). Pure functions,
 * unit-tested in test/unit/desktop-predict.test.ts.
 */
import type { Ceilings } from "../bench/types";
import { CPU_PREFILL_CHUNK, predictDecode, predictPrefill } from "../model/predict";
import type { ModelArch, PhasePrediction, QuantId } from "../model/types";
import type { EngineConfig, ModelFacts, ProfileResult } from "./native";
import type { Os } from "./platform";
import { llamaDefaultRule, llamaDefaultThreads, type ThreadCpu } from "./threads";

/** ggml types timed with the 4-bit kernels (about 4.5 bits per weight) and with the 8-bit ones. */
const FOUR_BIT = new Set(["Q4_0", "Q4_1", "Q4_K", "IQ4_NL", "IQ4_XS", "MXFP4"]);
const WIDER = new Set(["Q5_0", "Q5_1", "Q5_K", "Q6_K", "Q8_0"]);

/** The layer type holding the most bytes (files mix types, e.g. Q4_K_M is mostly Q4_K with some Q6_K). */
export function dominantLayerType(f: ModelFacts): string | null {
  const types = f.layerTypes ?? [];
  if (!types.length) return null;
  return [...types].sort((a, b) => (f.bytesByType[b] ?? 0) - (f.bytesByType[a] ?? 0))[0]!;
}

export interface ArchFromFacts {
  arch: ModelArch;
  quant: QuantId;
  /** Where the prediction rests on an approximation, in plain words. */
  assumptions: string[];
}

/** A ModelArch for the roofline model from what Ollama reports about a model. */
export function archFromFacts(f: ModelFacts, contextTokens: number): ArchFromFacts | { error: string } {
  if (!f.layers || !f.dModel || !f.heads || !f.vocab || !f.headDim) return { error: "Ollama did not report this model's shape (layers, width, heads, vocabulary)." };
  const type = dominantLayerType(f);
  if (!type) return { error: "The model's tensor table lists no layer matrices." };
  const assumptions: string[] = [];
  let quant: QuantId;
  if (FOUR_BIT.has(type)) quant = "gguf_q4_0";
  else if (WIDER.has(type)) quant = "gguf_q8_0";
  else return { error: `The layers are ${type}. Native ceilings cover llama.cpp's 4-bit and 8-bit kernels; ${type} matmuls are not benchmarked yet.` };
  if (type !== "Q4_0" && type !== "Q8_0")
    assumptions.push(
      `${type} weights are timed with llama.cpp's ${quant === "gguf_q4_0" ? "Q4_0" : "Q8_0"} kernels. Their bytes are exact, so decode (memory-bound) is unaffected; ${type}'s kernels unpack more per block, so prefill may run slower than predicted.`,
    );
  if (f.layerTypes.length > 1) assumptions.push(`Layers mix ${f.layerTypes.join(" and ")}; every matrix's bytes are exact, the speed uses the ${type} kernels.`);
  if (f.headType && !f.headType.startsWith("Q4") && f.headType !== "Q8_0") assumptions.push(`The LM head is ${f.headType}, timed with the 8-bit kernels.`);
  const moe = f.experts > 0 ? { numExperts: f.experts, expertsPerToken: f.expertsUsed || 1, expertFfnDim: f.expertFfn || f.dFfn } : undefined;
  if (moe) assumptions.push(`Mixture of experts: ${moe.expertsPerToken} of ${moe.numExperts} experts per token; expert bytes are estimated from the parameter count.`);
  const arch: ModelArch = {
    id: f.name,
    name: f.name,
    family: f.architecture,
    source_url: "Ollama /api/show (model info and tensor table)",
    config_url: "",
    retrieved_on: new Date().toISOString().slice(0, 10),
    layers: f.layers,
    dModel: f.dModel,
    heads: f.heads,
    kvHeads: f.kvHeads || f.heads,
    headDim: f.headDim,
    dFfn: f.dFfn || moe?.expertFfnDim || 4 * f.dModel,
    vocab: f.vocab,
    tiedEmbeddings: f.headTied,
    qkvBias: f.qkvBias ?? false,
    qkNorm: f.qkNorm ?? false,
    normsPerLayer: f.normsPerLayer || 2,
    maxContext: f.maxContext,
    moe,
    engine: {
      [quant]: {
        modelId: f.name,
        requiresF16: false,
        defaultContext: contextTokens,
        paramBytes: f.tensorBytes,
        opBytes: f.opBytes,
        // Exact weight counts and attention widths when Ollama's tensor table had them.
        opParams: f.opParams?.attn ? f.opParams : undefined,
        attnDims: f.attnDims?.q && f.attnDims.kv ? f.attnDims : undefined,
        layerTypes: f.layerTypes,
        headType: f.headType,
        headTied: f.headTied,
      },
    },
  };
  return { arch, quant, assumptions };
}

export interface PhaseVsMeasured {
  phase: PhasePrediction;
  /** Prefill: seconds. Decode: tokens per second. */
  predicted: number;
  measured: number;
  /** (predicted - measured) / measured. */
  error: number;
  /** Roofline points: arithmetic intensity (FLOP/byte) and attained GFLOP/s, predicted and measured. */
  intensity: number;
  predictedGflops: number;
  measuredGflops: number;
}

export interface RunPrediction {
  model: string;
  quant: QuantId;
  /** Every prompt token; decode attends to all of them. */
  promptTokens: number;
  /**
   * Prompt tokens Ollama reused from its cache (0 when it reported none): prefill skips them. Absent,
   * with `prefillTokens`, in predictions saved before Ollama's count was read.
   */
  cachedTokens?: number;
  /** Prompt tokens prefill evaluated, the ones predicted and timed: promptTokens − cachedTokens. */
  prefillTokens?: number;
  genTokens: number;
  prefillChunk: number;
  threads: number | null;
  prefill: PhaseVsMeasured;
  decode: PhaseVsMeasured;
  assumptions: string[];
  /** Engine facts the prediction used, and where each came from. */
  engine: { threads: string; repack: string; ubatch: string };
}

const GPU_SHARE_LIMIT = 0.01;

/** A sentence's worth of text without its final full stop, to sit inside another sentence. */
const clause = (s: string) => s.trim().replace(/\.$/, "");

/**
 * Predicts TTFT (prefill time) and decode speed for the workload of a recorded run and sets them
 * against Ollama's own timings. `c` must be native CPU ceilings; the run must have been CPU-only.
 * `opts.cpu` (the PC's CPU) names llama.cpp's default thread count where Ollama's log did not give one.
 */
export function predictRun(r: ProfileResult, f: ModelFacts, c: Ceilings, opts: { cpu?: ThreadCpu | null; os?: Os } = {}): RunPrediction | { error: string } {
  const loaded = r.loaded.find((m) => m.name === r.model);
  if (loaded && loaded.sizeBytes > 0 && loaded.sizeVramBytes / loaded.sizeBytes > GPU_SHARE_LIMIT)
    return { error: `Ollama placed ${Math.round((100 * loaded.sizeVramBytes) / loaded.sizeBytes)}% of the model on the GPU. Predictions cover CPU-only runs for now.` };
  const e = r.engine;
  if (!(e.promptTokens > 0 && e.promptMs > 0 && e.evalTokens > 1 && e.evalMs > 0)) return { error: "Ollama reported no prompt or generation timings for this run." };
  const cfg: EngineConfig | null = r.engineConfig && (!r.engineConfig.modelBlob || !f.blob || r.engineConfig.modelBlob === f.blob) ? r.engineConfig : null;
  const ctx = cfg?.nCtx ?? 4096;
  const built = archFromFacts(f, ctx);
  if ("error" in built) return built;
  const { arch, quant, assumptions } = built;

  // Repacking: llama.cpp interleaves 4-bit weights for its AVX2 kernels unless it reports no CPU_REPACK buffer.
  let ceilings = c;
  let repack: string;
  if (quant !== "gguf_q4_0") repack = "not used for this weight type on x86";
  else if (cfg && !cfg.repackMib) {
    ceilings = { ...c, gemmQ4x8: undefined, bwGemvQ4x8: undefined };
    repack = "off (no CPU_REPACK buffer in Ollama's log): plain kernels";
  } else repack = cfg?.repackMib ? `on, ${Math.round(cfg.repackMib)} MiB repacked (Ollama's log)` : "on (llama.cpp's default on AVX2 CPUs)";
  if (quant === "gguf_q4_0" && ceilings.gemmQ4x8 === undefined && c.gemmQ4x8 === undefined) assumptions.push("These ceilings lack the repacked kernels; the plain 4-bit ones stand in.");

  const chunk = cfg?.nUbatch ?? CPU_PREFILL_CHUNK;
  const threads = cfg?.threads ?? null;
  if (threads !== null && c.threads !== undefined && threads !== c.threads)
    assumptions.push(`Ollama ran llama.cpp on ${threads} threads but the ceilings were measured on ${c.threads}; measure again at ${threads} for a like-for-like prediction.`);
  // llama.cpp's own count, where the log did not say: from the CPU when known, else as a rule.
  const def = opts.cpu ? llamaDefaultThreads(opts.cpu, opts.os) : null;
  const defText = opts.cpu ? `its default of ${def} threads (${llamaDefaultRule(opts.cpu, opts.os)})` : "half the logical processors as threads";
  if (!r.engineConfig)
    assumptions.push(
      `Ollama's log was not readable${r.engineConfigNote ? ` (${clause(r.engineConfigNote)})` : ""}, so llama.cpp's defaults are assumed: ${defText}, repacked 4-bit weights, 512-token micro-batches.`,
    );
  else if (!cfg) assumptions.push("Ollama's log describes a different model's load, so llama.cpp's defaults are assumed for this one.");
  if (threads === null && def !== null && c.threads !== undefined && def !== c.threads)
    assumptions.push(`llama.cpp's default here is ${def} threads but the ceilings were measured on ${c.threads}; measure again at ${def} for a like-for-like prediction.`);

  const P = e.promptTokens;
  const G = e.evalTokens;
  // Ollama times only the prompt tokens it evaluated; the ones it reused from its cache are context.
  const C = Math.min(Math.max(0, e.promptCached ?? 0), P - 1);
  if (C > 0) assumptions.push(`Ollama reused ${C} of the ${P} prompt tokens from its cache, so prefill evaluated ${P - C}; those are predicted and timed.`);
  const prefill = predictPrefill(arch, quant, ceilings, P - C, undefined, chunk, C);
  const decode = predictDecode(arch, quant, ceilings, { promptTokens: P, genTokens: G, kvContext: ctx, batch: 1 });
  const measuredPrefillS = e.promptMs / 1e3;
  const predictedTps = 1 / decode.totalS;
  return {
    model: r.model,
    quant,
    promptTokens: P,
    cachedTokens: C,
    prefillTokens: P - C,
    genTokens: G,
    prefillChunk: chunk,
    threads,
    prefill: {
      phase: prefill,
      predicted: prefill.totalS,
      measured: measuredPrefillS,
      error: (prefill.totalS - measuredPrefillS) / measuredPrefillS,
      intensity: prefill.flops / prefill.bytes,
      predictedGflops: prefill.flops / prefill.totalS / 1e9,
      measuredGflops: prefill.flops / measuredPrefillS / 1e9,
    },
    decode: {
      phase: decode,
      predicted: predictedTps,
      measured: e.decodeTps,
      error: (predictedTps - e.decodeTps) / e.decodeTps,
      intensity: decode.flops / decode.bytes,
      predictedGflops: decode.flops * predictedTps / 1e9,
      measuredGflops: decode.flops * e.decodeTps / 1e9,
    },
    assumptions,
    engine: {
      threads: threads !== null ? `${threads} (Ollama's log)` : `${c.threads ?? "?"} (the ceilings' thread count; Ollama's log unavailable)`,
      repack,
      ubatch: cfg?.nUbatch ? `${cfg.nUbatch} tokens (Ollama's log)` : `${CPU_PREFILL_CHUNK} tokens (llama.cpp's default)`,
    },
  };
}
