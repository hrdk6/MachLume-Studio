import { describe, expect, it } from "vitest";
import { attnMatrixParams, paramCounts, weightBytes } from "../../src/model/arch";
import { MODELS, modelById, verifyQuantFor } from "../../src/model/catalog";
import { memoryEstimate } from "../../src/model/memory";
import { decodeOps, kvBytesPerToken, prefillOps } from "../../src/model/ops";
import { bytesPerWeight, QUANTS, QUANT_IDS } from "../../src/model/quant";
import { predictDecode, predictPrefill, timeOp } from "../../src/model/predict";
import type { ModelArch } from "../../src/model/types";
import type { Ceilings } from "../../src/bench/types";

const byId = (id: string) => {
  const m = modelById(id);
  if (!m) throw new Error(id);
  return m;
};

/** A tiny model small enough to check every number by hand (see the comments in each test). */
const TINY: ModelArch = {
  id: "tiny",
  name: "tiny",
  family: "test",
  source_url: "",
  config_url: "",
  retrieved_on: "",
  layers: 2,
  dModel: 8,
  heads: 2,
  kvHeads: 1,
  headDim: 4,
  dFfn: 16,
  vocab: 10,
  tiedEmbeddings: true,
  qkvBias: false,
  qkNorm: false,
  normsPerLayer: 2,
  maxContext: 64,
  engine: {},
};

const CEIL: Ceilings = {
  peakF32: 4000,
  peakF16: 8000,
  gemmF32: 2000,
  gemmF16: 3000,
  bwRead: 60,
  bwGemvF32: 70,
  bwGemvF16: 70,
  bwGemvQ4: 70,
  dispatchUs: 3,
  syncUs: 3000,
};

describe("quantization layout (MLC q4*_1: group 32, packed int4, one scale per group)", () => {
  it("bytes per weight", () => {
    expect(bytesPerWeight(QUANTS.q4f16_1)).toBe(0.5625);
    expect(bytesPerWeight(QUANTS.q4f32_1)).toBe(0.625);
    expect(bytesPerWeight(QUANTS.q0f16)).toBe(2);
    expect(bytesPerWeight(QUANTS.q0f32)).toBe(4);
  });
});

describe("parameter counts", () => {
  // Cards round to 2-3 significant digits, so 3% relative tolerance.
  const withCard = MODELS.filter((m) => m.card?.totalParamsB);
  it.each(withCard.map((m) => [m.id, m] as const))("%s total matches the model card", (_id, m) => {
    expect(paramCounts(m).total / 1e9 / m.card!.totalParamsB!).toBeCloseTo(1, 1);
    expect(Math.abs(paramCounts(m).total / 1e9 / m.card!.totalParamsB! - 1)).toBeLessThan(0.03);
  });
  it.each(MODELS.filter((m) => m.card?.nonEmbeddingParamsB).map((m) => [m.id, m] as const))("%s non-embedding matches the model card", (_id, m) => {
    expect(Math.abs(paramCounts(m).nonEmbedding / 1e9 / m.card!.nonEmbeddingParamsB! - 1)).toBeLessThan(0.03);
  });
  it("MoE: active params (Qwen3-30B-A3B card: 3.3B activated of 30.5B)", () => {
    const m = byId("qwen3-30b-a3b");
    const c = paramCounts(m);
    expect(Math.abs(c.active / 3.3e9 - 1)).toBeLessThan(0.03);
    expect(c.total / c.active).toBeGreaterThan(8);
  });
  it("tiny model by hand: 80 (emb) + 2 x (192 attn + 384 ffn) + 40 (norms) = 1272", () => {
    expect(attnMatrixParams(TINY)).toBe(192); // 8*8 + 2*8*4 + 8*8
    expect(paramCounts(TINY).total).toBe(1272);
  });
});

describe("weight bytes reproduce the engine's in-memory parameter bytes (tensor-cache.json)", () => {
  const cases = MODELS.flatMap((m) => Object.entries(m.engine).filter(([, b]) => b?.paramBytes).map(([q, b]) => [`${m.id} ${q}`, m, q, b!.paramBytes!] as const));
  it.each(cases)("%s", (_name, m, q, paramBytes) => {
    const ours = weightBytes(m, q as keyof typeof QUANTS);
    expect(Math.abs(ours / paramBytes - 1)).toBeLessThan(0.001);
  });
  it("Qwen2.5-0.5B q4f16_1 is exact: 277,996,288 bytes", () => {
    expect(weightBytes(byId("qwen2.5-0.5b"), "q4f16_1")).toBe(277_996_288);
  });
});

const decodeAttention = (m: ModelArch) => decodeOps(m, "q0f16", 2048).find((o) => o.op === "attention")!;

describe("KV cache", () => {
  it("hand-computed sizes: 2 L h_kv d_h a", () => {
    // Qwen2.5-0.5B: 2 * 24 * 2 * 64 * 2 B = 12,288 B per token -> 48 MiB at 4096 tokens
    expect(kvBytesPerToken(byId("qwen2.5-0.5b"), "q4f16_1")).toBe(12_288);
    expect(memoryEstimate(byId("qwen2.5-0.5b"), "q4f16_1", 4096, 4096).kvPaged).toBe(48 * 2 ** 20);
    // Llama-3.2-1B: 2 * 16 * 8 * 64 * 2 B = 32 KiB per token; fp32 doubles it
    expect(kvBytesPerToken(byId("llama3.2-1b"), "q0f16")).toBe(32_768);
    expect(kvBytesPerToken(byId("llama3.2-1b"), "q4f32_1")).toBe(65_536);
  });
  it("paged allocation wastes less than one page; static reserves max context", () => {
    const m = byId("qwen2.5-0.5b");
    const e = memoryEstimate(m, "q4f16_1", 100, 4096);
    expect(e.kvPaged).toBe(112 * 12_288); // ceil(100/16)*16 = 112 tokens
    expect(e.kvStatic).toBe(4096 * 12_288);
    expect(e.kvStaticWaste).toBe((4096 - 100) * 12_288);
  });
  it("GQA vs MHA: same FLOPs, KV traffic scales with h / h_kv", () => {
    const gqa = byId("llama3.2-1b"); // 32 query heads, 8 KV heads
    const mha: ModelArch = { ...gqa, kvHeads: gqa.heads };
    expect(kvBytesPerToken(mha, "q0f16") / kvBytesPerToken(gqa, "q0f16")).toBe(4);
    expect(decodeAttention(mha).flops).toBe(decodeAttention(gqa).flops);
    expect(decodeAttention(mha).bytes / decodeAttention(gqa).bytes).toBeGreaterThan(3.9);
  });
});

describe("per-op costs on the tiny model (hand-checked, q0f32: b_w = a = 4 B)", () => {
  const ops = decodeOps(TINY, "q0f32", 5);
  const get = (op: string) => ops.find((o) => o.op === op)!;
  it("decode at context 5", () => {
    // qkvo: F = 2 L N_attn = 2*2*192; B = L*192*4 + L*(2d + 2 q + 2 kv)*a = 1536 + 2*40*4
    expect(get("qkvo").flops).toBe(768);
    expect(get("qkvo").bytes).toBe(1856);
    // ffn: F = 2*2*384; B = 2*384*4 + 2*(2*8 + 3*16)*4
    expect(get("ffn").flops).toBe(1536);
    expect(get("ffn").bytes).toBe(3584);
    // attention: F = 4 L h d_h c = 4*2*2*4*5; B = 2 L kv c a + L (2q + 2kv) a = 320 + 192
    expect(get("attention").flops).toBe(320);
    expect(get("attention").bytes).toBe(512);
    // lm_head: F = 2 V d; B = V d 4 + (V*4 + d*4)
    expect(get("lm_head").flops).toBe(160);
    expect(get("lm_head").bytes).toBe(392);
  });
  it("prefill attention is causal: sum over i=1..P of 4 L h d_h i", () => {
    const P = 3;
    const causal = prefillOps(TINY, "q0f32", P).find((o) => o.op === "attention")!;
    expect(causal.flops).toBe(4 * 2 * 2 * 4 * (1 + 2 + 3));
    // Chunked: 2 tokens then 1 token after an offset of 2 gives the same attention FLOPs.
    const a1 = prefillOps(TINY, "q0f32", 2, 0, false).find((o) => o.op === "attention")!;
    const a2 = prefillOps(TINY, "q0f32", 1, 2).find((o) => o.op === "attention")!;
    expect(a1.flops + a2.flops).toBe(causal.flops);
  });
});

describe("roofline bound selection", () => {
  const ceil = { bw: 100, compute: 1000, dequantRate: 2000 };
  it("high intensity is compute-bound", () => {
    const t = timeOp({ op: "ffn", label: "", flops: 100e9, dequantOps: 0, bytes: 1e9 }, ceil);
    expect(t.bound).toBe("compute");
    expect(t.timeS).toBeCloseTo(0.1);
    expect(t.intensity).toBe(100);
  });
  it("low intensity is memory-bound", () => {
    const t = timeOp({ op: "ffn", label: "", flops: 1e9, dequantOps: 0, bytes: 1e9 }, ceil);
    expect(t.bound).toBe("memory");
    expect(t.timeS).toBeCloseTo(0.01);
  });
  it("decode of a real model sits far left of the ridge; long prefill is compute-bound", () => {
    const m = byId("qwen2.5-1.5b");
    for (const o of predictDecode(m, "q0f16", CEIL, { promptTokens: 128, genTokens: 64, kvContext: 192, batch: 1 }).ops) {
      // Weight streaming: ~2 FLOP per weight over 2 bytes per weight -> about 1 FLOP/byte.
      if (o.op === "qkvo" || o.op === "ffn" || o.op === "lm_head") {
        expect(o.intensity).toBeLessThan(1.1);
        expect(o.bound).toBe("memory");
      }
      // Attention over the KV cache: 4 h d_h c FLOPs over 2 h_kv d_h c a bytes = 2 (h/h_kv) / a.
      // GQA (12 query heads share 2 KV heads) raises it to ~6 FLOP/byte, still left of the ridge.
      if (o.op === "attention") {
        expect(o.intensity).toBeGreaterThan(5);
        expect(o.intensity).toBeLessThan((2 * (m.heads / m.kvHeads)) / 2);
        expect(o.bound).toBe("memory");
      }
    }
    const ffn = predictPrefill(m, "q0f16", CEIL, 512).ops.find((o) => o.op === "ffn")!;
    expect(ffn.bound).toBe("compute");
  });
});

describe("monotonicity", () => {
  it("more context never reduces KV bytes or decode time", () => {
    for (const m of MODELS) {
      let lastKv = 0;
      let lastT = 0;
      for (const ctx of [1, 16, 17, 100, 1000, 4096]) {
        const kv = memoryEstimate(m, "q4f16_1", ctx, 4096).kvPaged;
        const t = predictDecode(m, "q4f16_1", CEIL, { promptTokens: ctx, genTokens: 2, kvContext: ctx, batch: 1 }).totalS;
        expect(kv).toBeGreaterThanOrEqual(lastKv);
        expect(t).toBeGreaterThanOrEqual(lastT);
        lastKv = kv;
        lastT = t;
      }
    }
  });
  it("lower bit-width never increases weight bytes", () => {
    for (const m of MODELS) {
      const [q4h, q4f, f16, f32] = QUANT_IDS.map((q) => weightBytes(m, q));
      expect(q4h).toBeLessThanOrEqual(q4f!);
      expect(q4f).toBeLessThanOrEqual(f16!);
      expect(f16).toBeLessThanOrEqual(f32!);
    }
  });
  it("longer prompts never reduce prefill FLOPs or TTFT", () => {
    const m = byId("qwen3-0.6b");
    let last = 0;
    for (const P of [1, 32, 128, 512, 1024, 1025, 3000]) {
      const t = predictPrefill(m, "q4f16_1", CEIL, P).totalS;
      expect(t).toBeGreaterThanOrEqual(last);
      last = t;
    }
  });
});

describe("Verify build selection", () => {
  it("uses q4f32_1 when shader-f16 is missing, q4f16_1 when present", () => {
    const m = byId("smollm2-360m");
    expect(verifyQuantFor(m, true)).toBe("q4f16_1");
    expect(verifyQuantFor(m, false)).toBe("q4f32_1");
    expect(verifyQuantFor(byId("qwen3-30b-a3b"), true)).toBeNull();
  });
});
