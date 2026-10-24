import { bytesPerWeight, QUANTS } from "./quant";
import type { ModelArch, QuantId } from "./types";

/**
 * Parameter accounting. Every count here is exact for the dense models in the data file: the
 * unit tests reproduce the engine's in-memory parameter bytes (tensor-cache.json ParamBytes).
 * Equation numbers refer to docs/MODEL.md §1.
 */

export const qDim = (m: ModelArch) => m.heads * m.headDim;
export const kvDim = (m: ModelArch) => m.kvHeads * m.headDim;

/** (A1) Attention projection weights per layer: W_Q (d x h d_h), W_K, W_V (d x h_kv d_h), W_O (h d_h x d). */
export function attnMatrixParams(m: ModelArch): number {
  return m.dModel * qDim(m) + 2 * m.dModel * kvDim(m) + qDim(m) * m.dModel;
}

/** (A2) Q/K/V bias vectors per layer (Qwen2.5 has them; most models do not). */
export function attnBiasParams(m: ModelArch): number {
  return m.qkvBias ? qDim(m) + 2 * kvDim(m) : 0;
}

/** (A3) Gated FFN weights per expert: gate + up (d x d_ff) and down (d_ff x d) = 3 d d_ff. */
export function ffnParamsPerExpert(m: ModelArch): number {
  return 3 * m.dModel * (m.moe ? m.moe.expertFfnDim : m.dFfn);
}

/** (A4) FFN weights per layer that exist in memory (all experts + router for MoE). */
export function ffnParamsTotal(m: ModelArch): number {
  if (!m.moe) return ffnParamsPerExpert(m);
  return m.moe.numExperts * ffnParamsPerExpert(m) + m.dModel * m.moe.numExperts;
}

/** (A5) FFN weights per layer that one token actually reads (k active experts + router). */
export function ffnParamsActive(m: ModelArch): number {
  if (!m.moe) return ffnParamsPerExpert(m);
  return m.moe.expertsPerToken * ffnParamsPerExpert(m) + m.dModel * m.moe.numExperts;
}

/** (A6) Norm weights: normsPerLayer vectors of size d per layer, q/k head norms, final norm. */
export function normParams(m: ModelArch): number {
  return m.layers * (m.normsPerLayer * m.dModel + (m.qkNorm ? 2 * m.headDim : 0)) + m.dModel;
}

/** (A7) Embedding table V x d; the LM head is a second V x d matrix unless tied. */
export const embeddingParams = (m: ModelArch) => m.vocab * m.dModel;
export const lmHeadParams = (m: ModelArch) => (m.tiedEmbeddings ? 0 : m.vocab * m.dModel);

/** Linear (matmul) weights per layer that live in memory, excluding biases and norms. */
export function layerLinearParams(m: ModelArch): number {
  return attnMatrixParams(m) + ffnParamsTotal(m);
}

export interface ParamCounts {
  total: number;
  nonEmbedding: number;
  /** Parameters touched per token (differs from total only for MoE). */
  active: number;
  /** Weights stored in the quantized format (all matmul weights + embedding/head). */
  quantizable: number;
  /** Small vectors kept in the model dtype (norms, biases). */
  vectors: number;
}

/** (A8) total = V d (+ V d if untied) + L (attn + ffn_total + bias) + norms. */
export function paramCounts(m: ModelArch): ParamCounts {
  const emb = embeddingParams(m) + lmHeadParams(m);
  const vectors = normParams(m) + m.layers * attnBiasParams(m);
  const layerLinear = m.layers * layerLinearParams(m);
  const total = emb + layerLinear + vectors;
  const activeLinear = m.layers * (attnMatrixParams(m) + ffnParamsActive(m));
  return {
    total,
    nonEmbedding: total - emb,
    active: emb + activeLinear + vectors,
    quantizable: emb + layerLinear,
    vectors,
  };
}

/** (A9) Weight memory: quantizable weights at b_w (Q1), vectors at the model dtype. */
export function weightBytes(m: ModelArch, quant: QuantId): number {
  // GGUF files mix tensor types: their tensor table gives the exact bytes.
  const exact = m.engine[quant]?.opBytes ? m.engine[quant]?.paramBytes : undefined;
  if (exact) return exact;
  const q = QUANTS[quant];
  const c = paramCounts(m);
  return c.quantizable * bytesPerWeight(q) + c.vectors * q.dtypeBytes;
}

/** Bytes of the largest single tensor (the embedding/LM head): must fit one storage binding. */
export function largestTensorBytes(m: ModelArch, quant: QuantId): number {
  const ob = m.engine[quant]?.opBytes;
  if (ob) return Math.max(ob.head, ob.embed);
  const q = QUANTS[quant];
  const biggestLayerMatrix = Math.max(m.dModel * qDim(m), m.dModel * (m.moe ? m.moe.expertFfnDim : m.dFfn) * 2);
  return Math.max(embeddingParams(m), biggestLayerMatrix) * bytesPerWeight(q);
}
