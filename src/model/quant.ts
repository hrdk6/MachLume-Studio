import type { QuantId, QuantScheme } from "./types";

import type { Backend } from "../bench/types";

const MLC_QUANT_SRC = "https://github.com/mlc-ai/mlc-llm/blob/main/python/mlc_llm/quantization/quantization.py";
const GGML_QUANT_SRC = "https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-common.h";

/**
 * Quantization schemes of the Verify engine (MLC/WebLLM). Layout read from MLC's source:
 * group quantization, group size 32, int4 symmetric (implicit offset 7, no stored zero point),
 * 8 values packed per uint32, one scale per group stored in the model dtype. Embedding and
 * final FC are quantized too. MODEL.md §2, equation (Q1).
 */
export const QUANTS: Record<QuantId, QuantScheme> = {
  q0f32: { id: "q0f32", label: "fp32 (unquantized)", weightBits: 32, groupSize: 0, scaleBytes: 0, dtypeBytes: 4, compute: "f32", dequant: false, backend: "webgpu", source_url: MLC_QUANT_SRC },
  q0f16: { id: "q0f16", label: "fp16 (unquantized)", weightBits: 16, groupSize: 0, scaleBytes: 0, dtypeBytes: 2, compute: "f16", dequant: false, backend: "webgpu", source_url: MLC_QUANT_SRC },
  q4f32_1: { id: "q4f32_1", label: "4-bit, fp32 scales", weightBits: 4, groupSize: 32, scaleBytes: 4, dtypeBytes: 4, compute: "f32", dequant: true, backend: "webgpu", source_url: MLC_QUANT_SRC },
  q4f16_1: { id: "q4f16_1", label: "4-bit, fp16 scales", weightBits: 4, groupSize: 32, scaleBytes: 2, dtypeBytes: 2, compute: "f16", dequant: true, backend: "webgpu", source_url: MLC_QUANT_SRC },
  /*
   * llama.cpp block formats (ggml-common.h): block_q4_0 = fp16 scale + 32 x 4-bit (18 B),
   * block_q8_0 = fp16 scale + 32 x int8 (34 B). The CPU kernels multiply them directly with q8_0
   * activations, so there is no separate dequantization pass (dequant: false); the measured dot
   * rates include the unpacking. The KV cache is fp16 (llama.cpp's default), hence dtypeBytes 2.
   * Files can mix types (the LM head is often Q6_K or Q8_0): ops use each file's exact bytes.
   */
  gguf_q4_0: { id: "gguf_q4_0", label: "4-bit (llama.cpp Q4_0)", weightBits: 4, groupSize: 32, scaleBytes: 2, dtypeBytes: 2, compute: "f32", dequant: false, backend: "cpu", source_url: GGML_QUANT_SRC },
  gguf_q8_0: { id: "gguf_q8_0", label: "8-bit (llama.cpp Q8_0)", weightBits: 8, groupSize: 32, scaleBytes: 2, dtypeBytes: 2, compute: "f32", dequant: false, backend: "cpu", source_url: GGML_QUANT_SRC },
};

export const GPU_QUANT_IDS: readonly QuantId[] = ["q4f16_1", "q4f32_1", "q0f16", "q0f32"];
export const CPU_QUANT_IDS: readonly QuantId[] = ["gguf_q4_0", "gguf_q8_0"];
export const QUANT_IDS: readonly QuantId[] = [...GPU_QUANT_IDS, ...CPU_QUANT_IDS];

export function quantIdsFor(backend: Backend): readonly QuantId[] {
  return backend === "cpu" ? CPU_QUANT_IDS : GPU_QUANT_IDS;
}

/**
 * (Q1) Bytes per stored weight including the group scale:
 *   b_w = bits/8 + scaleBytes/groupSize
 * q4f16_1: 0.5 + 2/32 = 0.5625 B (4.5 bits); q4f32_1: 0.625 B (5 bits); q0f16: 2 B; q0f32: 4 B.
 */
export function bytesPerWeight(q: QuantScheme): number {
  return q.weightBits / 8 + (q.groupSize > 0 ? q.scaleBytes / q.groupSize : 0);
}

/**
 * (Q2) Dequantization cost in ALU instructions per weight each time a weight is unpacked
 * (shift+mask, int->float convert, subtract the offset, multiply by the scale).
 * An assumption (see ASSUMPTIONS.md), used only for prefill: for decode the measured 4-bit GEMV
 * bandwidth already includes unpacking.
 */
export const DEQUANT_OPS_PER_WEIGHT = 4;

/**
 * (Q3) Output-row tile height assumed for prefill GEMMs: quantized weights are unpacked once
 * per tile of prompt rows, i.e. ceil(P / T) times in total.
 */
export const PREFILL_TILE_ROWS = 64;
