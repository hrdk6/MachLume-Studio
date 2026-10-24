import type { Backend } from "../bench/types";

/**
 * Weight formats of the two Verify engines: WebLLM / MLC prebuilt builds on the GPU, and llama.cpp
 * GGUF files (through wllama) on the CPU.
 */
export type QuantId = "q0f32" | "q0f16" | "q4f32_1" | "q4f16_1" | "gguf_q4_0" | "gguf_q8_0";

export interface QuantScheme {
  id: QuantId;
  label: string;
  /** Bits per stored weight value before scales. */
  weightBits: number;
  /** Weights per scale (group size); 0 = no grouping (unquantized). */
  groupSize: number;
  /** Bytes per group scale (fp16 = 2, fp32 = 4); 0 if unquantized. */
  scaleBytes: number;
  /** Bytes per element for activations, KV cache and norm weights (the model dtype). */
  dtypeBytes: number;
  /** Precision the matmuls run in. */
  compute: "f32" | "f16";
  /** Whether matmuls must unpack and rescale weights first. */
  dequant: boolean;
  /** Which engine runs this format: WebLLM on WebGPU, or llama.cpp on the CPU. */
  backend: Backend;
  source_url: string;
}

export interface MoEConfig {
  numExperts: number;
  expertsPerToken: number;
  /** FFN width of one expert. */
  expertFfnDim: number;
}

export interface EngineBuild {
  /** WebLLM model_id. */
  modelId: string;
  /** WebLLM's own memory estimate at its default context (MB); absent for GGUF builds. */
  vramMB?: number;
  /** Bytes of parameters in GPU memory per the build's tensor-cache.json metadata. */
  paramBytes?: number;
  /** Download size (sum of shard bytes in tensor-cache.json). */
  downloadBytes?: number;
  requiresF16: boolean;
  defaultContext: number;
  /** Max tokens per prefill forward pass in this build (prefill_chunk_size). */
  prefillChunk?: number;
  /** GGUF builds: the file the CPU engine downloads. */
  url?: string;
  /** GGUF builds: exact bytes per operation class, summed from the file's tensor table. */
  opBytes?: { attn: number; ffn: number; head: number; embed: number };
  /** Exact weight counts per operation class from the tensor table (FLOPs without shape assumptions). */
  opParams?: { attn: number; ffn: number; head: number; embed: number };
  /** Query and key widths summed over all layers, from the attn_q / attn_k shapes (layers can differ). */
  attnDims?: { q: number; kv: number };
  /** GGUF builds: ggml tensor types of the layer matrices and of the LM head. */
  layerTypes?: string[];
  headType?: string;
  /** GGUF builds: true when the file has no output tensor and the embedding doubles as the LM head. */
  headTied?: boolean;
}

export interface ModelArch {
  id: string;
  name: string;
  family: string;
  /** Official model page / config the numbers were read from. */
  source_url: string;
  config_url: string;
  retrieved_on: string;
  layers: number;
  dModel: number;
  heads: number;
  kvHeads: number;
  headDim: number;
  dFfn: number;
  vocab: number;
  tiedEmbeddings: boolean;
  qkvBias: boolean;
  /** Per-head RMSNorm on q and k (Qwen3). */
  qkNorm: boolean;
  /** Norm weight vectors of size d per layer (2 for pre-norm blocks, 4 for Gemma 2). */
  normsPerLayer: number;
  maxContext: number;
  moe?: MoEConfig;
  /** Parameter counts as stated on the model card, for tests. */
  card?: { totalParamsB?: number; nonEmbeddingParamsB?: number; activeParamsB?: number; card_url: string };
  engine: Partial<Record<QuantId, EngineBuild>>;
  notes?: string;
}

/** Operation classes the model reports separately. */
export type OpClass = "qkvo" | "ffn" | "attention" | "lm_head" | "other";

export interface OpCost {
  op: OpClass;
  label: string;
  /** Floating-point operations (multiply-add = 2). */
  flops: number;
  /** Extra ALU instructions for unpacking/rescaling quantized weights. */
  dequantOps: number;
  /** Bytes moved to/from DRAM under the model's traffic assumptions. */
  bytes: number;
}

export interface OpTiming extends OpCost {
  /** FLOP per byte. */
  intensity: number;
  computeS: number;
  memoryS: number;
  timeS: number;
  bound: "compute" | "memory";
  /** Bandwidth (GB/s) and compute (GFLOP/s) ceilings that were applied. */
  bwUsed: number;
  computeUsed: number;
}

export interface PhasePrediction {
  ops: OpTiming[];
  /** Σ max(compute, memory) over op classes (seconds). */
  roofS: number;
  dispatches: number;
  overheadS: number;
  totalS: number;
  flops: number;
  bytes: number;
}

export interface Workload {
  promptTokens: number;
  genTokens: number;
  /** Context length used for KV-cache sizing (memory view). */
  kvContext: number;
  batch: number;
}
