import { attnBiasParams, attnMatrixParams, ffnParamsActive, ffnParamsPerExpert, kvDim, qDim } from "./arch";
import { bytesPerWeight, DEQUANT_OPS_PER_WEIGHT, PREFILL_TILE_ROWS, QUANTS } from "./quant";
import type { ModelArch, OpCost, QuantId } from "./types";

/**
 * FLOPs and DRAM bytes per operation class. docs/MODEL.md §3 (decode) and §4 (prefill).
 * Conventions: a multiply-add is 2 FLOPs; logits are f32 (4 B); activations and the KV cache use
 * the scheme's model dtype a (2 B for *f16 schemes, 4 B for *f32 schemes).
 */

const LOGIT_BYTES = 4;

/** (O1) Expected distinct experts touched by n tokens when each picks k of E uniformly. */
export function distinctExperts(m: ModelArch, tokens: number): number {
  if (!m.moe) return 1;
  const { numExperts: E, expertsPerToken: k } = m.moe;
  return E * (1 - (1 - k / E) ** tokens);
}

/** Lumped "other" work per token per layer: RMSNorms, RoPE, residual adds, gated activation. */
function otherPerTokenLayer(m: ModelArch): { flops: number; elems: number } {
  const d = m.dModel;
  const ff = m.moe ? m.moe.expertFfnDim * m.moe.expertsPerToken : m.dFfn;
  return {
    // 2 norms (~4 FLOP/elem), RoPE on q and k (~3 FLOP/elem), 2 residual adds, SiLU*up (~4 FLOP/elem)
    flops: m.normsPerLayer * 4 * d + 3 * (qDim(m) + kvDim(m)) + 2 * d + 4 * ff,
    // elementwise reads + writes of those vectors
    elems: m.normsPerLayer * 2 * d + 2 * (qDim(m) + kvDim(m)) + 4 * d + 3 * ff,
  };
}

/**
 * Decode one token per sequence, batch b, with c tokens in the KV cache (including this one).
 * (D1) qkvo:      F = 2 b L N_attn,              B = L (N_attn b_w + bias a) + act
 * (D2) ffn:       F = 2 b L N_ffn,active,         B = L N_ffn,read b_w + act   (N_ffn,read: experts touched)
 * (D3) attention: F = 4 b L h d_h c,              B = 2 b L h_kv d_h c a  (read K and V)
 * (D4) lm_head:   F = 2 b V d,                    B = V d b_w + b V 4
 * (D5) other:     lumped elementwise work (norms, RoPE, residuals, activation, attention softmax)
 *                 + the sampler's softmax over the vocabulary: 5 b V FLOPs, 2 b V 4 bytes (WebLLM's
 *                 sampler runs softmax, a full-vocabulary argsort and top-p on the GPU every token;
 *                 the argsort is not modelled: see MODEL.md §9)
 */
export function decodeOps(m: ModelArch, quant: QuantId, c: number, b = 1): OpCost[] {
  const q = QUANTS[quant];
  const bw = bytesPerWeight(q);
  const a = q.dtypeBytes;
  const L = m.layers;
  const d = m.dModel;
  const attnW = attnMatrixParams(m);
  const ffnRead = m.moe ? distinctExperts(m, b) * ffnParamsPerExpert(m) + d * m.moe.numExperts : ffnParamsActive(m);
  const ffn = m.moe ? m.moe.expertFfnDim : m.dFfn;
  const other = otherPerTokenLayer(m);
  return [
    {
      op: "qkvo",
      label: "Q/K/V/O projections",
      flops: 2 * b * L * attnW,
      dequantOps: 0,
      bytes: L * (attnW * bw + attnBiasParams(m) * a) + b * L * (2 * d + 2 * qDim(m) + 2 * kvDim(m)) * a,
    },
    {
      op: "ffn",
      label: m.moe ? "FFN (active experts)" : "FFN (gate, up, down)",
      flops: 2 * b * L * ffnParamsActive(m),
      dequantOps: 0,
      bytes: L * ffnRead * bw + b * L * (2 * d + 3 * ffn * (m.moe ? m.moe.expertsPerToken : 1)) * a,
    },
    {
      op: "attention",
      label: "Attention over KV cache",
      flops: 4 * b * L * m.heads * m.headDim * c,
      dequantOps: 0,
      bytes: 2 * b * L * kvDim(m) * c * a + b * L * (2 * qDim(m) + 2 * kvDim(m)) * a,
    },
    {
      op: "lm_head",
      label: "LM head (logits)",
      flops: 2 * b * m.vocab * d,
      dequantOps: 0,
      // The head is a V x d matrix whether or not it is tied to the embedding.
      bytes: m.vocab * d * bw + b * (m.vocab * LOGIT_BYTES + d * a),
    },
    {
      op: "other",
      label: "Norms, RoPE, softmax, residuals",
      flops: b * L * (other.flops + 5 * m.heads * c) + b * 5 * m.vocab,
      dequantOps: 0,
      bytes: b * L * other.elems * a + b * d * bw + b * 2 * m.vocab * LOGIT_BYTES,
    },
  ];
}

/**
 * Prefill of P prompt tokens (batch 1) that follow `offset` tokens already in the cache (offset > 0
 * only when a long prompt is split into chunks). Weights are read once per call (ideal reuse), every
 * matmul runs P rows, attention is causal and fused (scores never touch DRAM), and the LM head
 * runs only for the last position (MLC's prefill uses index_last_token).
 * (P1) qkvo:      F = 2 P L N_attn,               B = L N_attn b_w + P L (...) a
 * (P2) ffn:       F = 2 P L N_ffn,active,         B = L N_ffn,read(P) b_w + P L (...) a
 * (P3) attention: F = 2 L h d_h [(s+P)(s+P+1) - s(s+1)]  [= Σ 4 h d_h i over i = s+1..s+P, causal; s = offset],
 *                 B = L P (2 h d_h + 4 h_kv d_h) a + 2 L h_kv d_h s a  (Q,K,V,O, new K/V, cached K/V)
 * (P4) lm_head:   F = 2 V d,                      B = V d b_w + V 4
 * (P5) other:     lumped, P x per-token elementwise work + first-token sampler softmax
 * (Q2/Q3) dequantization ALU work for quantized weights: N_w x ceil(P / T) x ops/weight.
 */
export function prefillOps(m: ModelArch, quant: QuantId, P: number, offset = 0, includeHead = true): OpCost[] {
  const q = QUANTS[quant];
  const bw = bytesPerWeight(q);
  const a = q.dtypeBytes;
  const L = m.layers;
  const d = m.dModel;
  const attnW = attnMatrixParams(m);
  const ffnRead = m.moe ? distinctExperts(m, P) * ffnParamsPerExpert(m) + d * m.moe.numExperts : ffnParamsActive(m);
  const ffn = m.moe ? m.moe.expertFfnDim * m.moe.expertsPerToken : m.dFfn;
  const unpacks = q.dequant ? Math.ceil(P / PREFILL_TILE_ROWS) * DEQUANT_OPS_PER_WEIGHT : 0;
  const other = otherPerTokenLayer(m);
  const head = m.vocab * d;
  return [
    {
      op: "qkvo",
      label: "Q/K/V/O projections",
      flops: 2 * P * L * attnW,
      dequantOps: L * attnW * unpacks,
      bytes: L * (attnW * bw + attnBiasParams(m) * a) + P * L * (2 * d + 2 * qDim(m) + 2 * kvDim(m)) * a,
    },
    {
      op: "ffn",
      label: m.moe ? "FFN (active experts)" : "FFN (gate, up, down)",
      flops: 2 * P * L * ffnParamsActive(m),
      dequantOps: L * ffnRead * unpacks,
      bytes: L * ffnRead * bw + P * L * (2 * d + 3 * ffn) * a,
    },
    {
      op: "attention",
      label: "Causal attention",
      flops: 2 * L * m.heads * m.headDim * ((offset + P) * (offset + P + 1) - offset * (offset + 1)),
      dequantOps: 0,
      bytes: L * P * (2 * qDim(m) + 4 * kvDim(m)) * a + 2 * L * kvDim(m) * offset * a,
    },
    {
      op: "lm_head",
      label: "LM head (last token)",
      flops: includeHead ? 2 * m.vocab * d : 0,
      dequantOps: includeHead && q.dequant ? head * DEQUANT_OPS_PER_WEIGHT : 0,
      bytes: includeHead ? head * bw + m.vocab * LOGIT_BYTES : 0,
    },
    {
      op: "other",
      label: "Norms, RoPE, softmax, residuals",
      flops: P * L * other.flops + (L * 5 * m.heads * ((offset + P) * (offset + P + 1) - offset * (offset + 1))) / 2 + (includeHead ? 5 * m.vocab : 0),
      dequantOps: 0,
      bytes: P * L * other.elems * a + P * d * bw + (includeHead ? 2 * m.vocab * LOGIT_BYTES : 0),
    },
  ];
}

/** KV-cache bytes per token: (K1) 2 L h_kv d_h a. */
export function kvBytesPerToken(m: ModelArch, quant: QuantId): number {
  return 2 * m.layers * kvDim(m) * QUANTS[quant].dtypeBytes;
}
