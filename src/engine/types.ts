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
  /** GPU dispatches and queue submits counted in the worker during this trial. */
  dispatches?: { total: number; submits: number };
}

export interface DispatchCounts {
  /** Dispatches in one prefill forward (incl. first-token sampling). */
  prefill: number;
  /** Average dispatches per decoded token. */
  perDecodeToken: number;
  /** Average queue submits (sync points) per decoded token. */
  submitsPerDecodeToken: number;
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
  load(engineModelId: string, contextWindow: number, onProgress: (p: EngineProgress) => void): Promise<{ loadS: number }>;
  generate(req: GenerateRequest): Promise<Trial>;
  interrupt(): Promise<void>;
  unload(): Promise<void>;
}
