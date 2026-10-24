import type { Stat } from "../bench/types";
import type { QuantId } from "../model/types";

/** One measured generation (after the warm-up trial). Values come from the engine's own counters. */
export interface Trial {
  promptTokens: number;
  completionTokens: number;
  ttftS: number;
  decodeTps: number;
  /** Per-token decode time in seconds, as reported by the engine. */
  tpotS: number;
  e2eS: number;
  /** WebGPU calls counted in the worker during this trial. */
  gpu?: GpuCounts;
}

/** Counts of WebGPU calls (and ms blocked on GPU promises) made by the engine. */
export interface GpuCounts {
  dispatches: number;
  submits: number;
  /** queue.writeBuffer: small CPU->GPU uploads (token ids, positions, sampler parameters). */
  writes: number;
  /** buffer.mapAsync: GPU->CPU readbacks. */
  maps: number;
  /** queue.onSubmittedWorkDone: explicit waits for the GPU to finish. */
  syncs: number;
  /** Time spent blocked on mapAsync / onSubmittedWorkDone promises. */
  waitMs: number;
}

/** Raw profile of one generation from the worker's timestamp instrumentation. */
export interface RawKernelProfile {
  available: boolean;
  passes: number;
  busyNs: number;
  spanNs: number;
  encoders: number;
  kernels: { name: string; passes: number; ns: number }[];
}

export type KernelCategory = "matmul" | "attention" | "sampling" | "norm" | "rope / kv append" | "elementwise" | "other";

/** GPU time per decoded token by kernel category, from (G-token profile − 1-token profile) / (G − 1). */
export interface DecodeKernelProfile {
  /** Sum of compute-pass durations per token (µs). */
  busyUs: number;
  /** First pass start to last pass end, summed over command buffers, per token (µs). */
  spanUs: number;
  categories: { category: KernelCategory; usPerToken: number; passesPerToken: number }[];
  top: { name: string; usPerToken: number; passesPerToken: number }[];
}

export interface DispatchCounts {
  /** One prefill forward including first-token sampling (from a 1-token generation). */
  prefill: GpuCounts;
  /** Averages per decoded token (warm-up generation minus the prefill-only generation). */
  perDecodeToken: GpuCounts;
}

/** Predictions frozen at the moment of the run so later model changes cannot rewrite history. */
export interface FrozenPrediction {
  ttftS: number;
  decodeTps: number;
  /** Roofline-only part (no overhead term), needed for the calibrated fit. */
  ttftRoofS: number;
  tpotRoofS: number;
  overheadPrefillS: number;
  overheadDecodeS: number;
  assumedDispatchesPerLayer: number;
}

export interface VerifiedRun {
  id: string;
  createdAt: string;
  profileId: string;
  modelId: string;
  quant: QuantId;
  engineModelId: string;
  engine: string;
  promptBucket: number;
  genTokens: number;
  contextWindow: number;
  loadS: number;
  fromCache: boolean;
  warmup: Trial | null;
  trials: Trial[];
  ttft: Stat;
  decodeTps: Stat;
  promptTokens: number;
  dispatch: DispatchCounts | null;
  predicted: FrozenPrediction;
  /** Quick bandwidth probe (GEMV GB/s) just before and after the trials: thermal evidence. */
  probe?: { before: number; after: number };
  /** GPU time per decoded token by kernel, from a separate profiled generation (not a trial). */
  kernels?: DecodeKernelProfile | null;
  /** GPU time of one prefill (+ first-token sampling) by kernel, from a profiled 1-token generation. */
  prefillKernels?: DecodeKernelProfile | null;
  note?: string;
}

export interface EngineProgress {
  phase: "download" | "load" | "warmup" | "trial" | "done";
  progress: number;
  text: string;
}

export interface GenerateRequest {
  prompt: string;
  maxTokens: number;
}

/** The Verify engine sits behind this interface so it can be swapped (e.g. transformers.js). */
export interface InferenceEngine {
  readonly name: string;
  /** True when trials carry WebGPU call counts (then a prefill-only generation separates prefill from decode). */
  readonly countsCalls?: boolean;
  load(engineModelId: string, contextWindow: number, onProgress: (p: EngineProgress) => void): Promise<{ loadS: number }>;
  generate(req: GenerateRequest): Promise<Trial>;
  /** Optional: one generation with per-kernel GPU timestamps (never used as a timing trial). */
  profile?(req: GenerateRequest): Promise<RawKernelProfile | null>;
  interrupt(): Promise<void>;
  unload(): Promise<void>;
}
