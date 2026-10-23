import { largestTensorBytes, weightBytes, kvDim, qDim } from "./arch";
import { kvBytesPerToken } from "./ops";
import { QUANTS } from "./quant";
import type { ModelArch, QuantId } from "./types";

/** KV-cache page size used by the engine's paged KV cache (MLC uses 16-token pages). */
export const KV_PAGE_TOKENS = 16;

export interface MemoryEstimate {
  weights: number;
  kvPerToken: number;
  /** (K2) Paged allocation: whole pages only, waste < one page per sequence. */
  kvPaged: number;
  /** (K3) Naive static allocation: every sequence reserves the full max context up front. */
  kvStatic: number;
  /** Bytes the static layout reserves but never fills at this context (fragmentation). */
  kvStaticWaste: number;
  /** Rough activation workspace for one prefill chunk plus logits; an estimate. */
  scratch: number;
  total: number;
  largestTensor: number;
}

/**
 * Memory for weights + KV + scratch. docs/MODEL.md §6.
 * (K1) KV per token = 2 L h_kv d_h a
 * (K2) paged = ceil(ctx / 16) · 16 · KV/token · batch
 * (K3) static = maxCtx · KV/token · batch
 * (K4) scratch ≈ C (2d + h d_h + 2 h_kv d_h + 3 d_ff) a + V · 4,  C = min(prefill chunk, ctx)
 */
export function memoryEstimate(m: ModelArch, quant: QuantId, ctx: number, maxCtx: number, batch = 1, prefillChunk = 1024): MemoryEstimate {
  const a = QUANTS[quant].dtypeBytes;
  const per = kvBytesPerToken(m, quant);
  const kvPaged = Math.ceil(ctx / KV_PAGE_TOKENS) * KV_PAGE_TOKENS * per * batch;
  const kvStatic = Math.max(ctx, maxCtx) * per * batch;
  const C = Math.min(prefillChunk, ctx);
  const ffn = m.moe ? m.moe.expertFfnDim * m.moe.expertsPerToken : m.dFfn;
  const scratch = C * (2 * m.dModel + qDim(m) + 2 * kvDim(m) + 3 * ffn) * a + m.vocab * 4 * batch;
  const weights = weightBytes(m, quant);
  return {
    weights,
    kvPerToken: per,
    kvPaged,
    kvStatic,
    kvStaticWaste: kvStatic - ctx * per * batch,
    scratch,
    total: weights + kvPaged + scratch,
    largestTensor: largestTensorBytes(m, quant),
  };
}

export interface FitCheck {
  ok: boolean;
  reasons: string[];
}

/** Compare a configuration with device limits and the user's RAM budget. */
export function fitCheck(mem: MemoryEstimate, limits: Record<string, number>, ramGB: number | null): FitCheck {
  const reasons: string[] = [];
  const binding = limits.maxStorageBufferBindingSize;
  if (binding && mem.largestTensor > binding)
    reasons.push(`Largest tensor (${(mem.largestTensor / 2 ** 20).toFixed(0)} MiB) exceeds maxStorageBufferBindingSize (${(binding / 2 ** 20).toFixed(0)} MiB).`);
  if (ramGB && mem.total > ramGB * 1e9) reasons.push(`Needs ${(mem.total / 1e9).toFixed(2)} GB, above the ${ramGB} GB budget.`);
  return { ok: reasons.length === 0, reasons };
}
