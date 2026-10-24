import { describe, expect, it } from "vitest";
import { deviceClass, summarize, SubmissionSchema } from "../../shared/fleet";
import type { Ceilings, DeviceProfile } from "../../src/bench/types";
import { buildPayload, validatePayload } from "../../src/fleet/client";
import { paramCounts, weightBytes } from "../../src/model/arch";
import { MODELS, modelById, verifiableModels, verifyQuantFor } from "../../src/model/catalog";
import { memoryEstimate } from "../../src/model/memory";
import { decodeOps } from "../../src/model/ops";
import { predict } from "../../src/model/predict";
import { CPU_QUANT_IDS, QUANTS } from "../../src/model/quant";
import { evaluateCandidates, type Constraints } from "../../src/model/recommend";
import { analyzeRun } from "../../src/model/errors";
import type { VerifiedRun } from "../../src/engine/types";

/** CPU ceilings shaped like the development laptop's (7 threads, Chrome 155). */
const CPU: Ceilings = {
  peakF32: 243,
  gemmF32: 196,
  dotQ8: 148,
  dotQ4: 116,
  bwRead: 47.5,
  bwGemvF32: 46.7,
  bwGemvQ8: 36.6,
  bwGemvQ4: 32.4,
  dispatchUs: 0,
  syncUs: 0,
  threads: 7,
};

const ggufModels = MODELS.filter((m) => CPU_QUANT_IDS.some((q) => m.engine[q]));

describe("GGUF builds", () => {
  it("exist for the small models and carry exact bytes from the file headers", () => {
    expect(ggufModels.map((m) => m.id)).toEqual(expect.arrayContaining(["smollm2-135m", "smollm2-360m", "qwen2.5-0.5b", "qwen3-0.6b", "llama3.2-1b"]));
    for (const m of ggufModels)
      for (const q of CPU_QUANT_IDS) {
        const b = m.engine[q];
        if (!b) continue;
        expect(b.url).toMatch(/^https:\/\/huggingface\.co\/.+\.gguf$/);
        expect(weightBytes(m, q)).toBe(b.paramBytes);
        expect(b.downloadBytes!).toBeGreaterThan(b.paramBytes!);
      }
  });

  it("per-op bytes add up to the file's tensor bytes (the rest is norms and biases)", () => {
    for (const m of ggufModels)
      for (const q of CPU_QUANT_IDS) {
        const b = m.engine[q];
        if (!b?.opBytes) continue;
        const o = b.opBytes;
        // A separate output tensor is stored in addition to the embedding; a tied head is the embedding.
        const sum = o.attn + o.ffn + o.embed + (b.headTied ? 0 : o.head);
        const vectors = paramCounts(m).vectors * 4;
        expect(Math.abs(b.paramBytes! - sum - vectors) / b.paramBytes!).toBeLessThan(0.01);
      }
  });

  it("decode uses the measured CPU ceilings of each tensor's format", () => {
    const m = modelById("qwen2.5-0.5b")!;
    // This file stores the layers in Q4_0 but its separate LM head in Q8_0.
    expect(m.engine.gguf_q4_0!.headType).toBe("Q8_0");
    const p = predict(m, "gguf_q4_0", CPU, { promptTokens: 128, genTokens: 64, kvContext: 192, batch: 1 });
    const op = (name: string) => p.decode.ops.find((o) => o.op === name)!;
    expect(op("ffn").bwUsed).toBe(CPU.bwGemvQ4);
    expect(op("ffn").computeUsed).toBe(CPU.dotQ4);
    expect(op("lm_head").bwUsed).toBe(CPU.bwGemvQ8);
    expect(op("lm_head").computeUsed).toBe(CPU.dotQ8);
    expect(op("lm_head").bytes).toBeGreaterThan(m.engine.gguf_q4_0!.opBytes!.head);
    // No GPU launch or readback cost on the CPU.
    expect(p.decode.overheadS).toBe(0);
    // Prefill matmuls run at the in-cache dot rate.
    expect(p.prefill.ops.find((o) => o.op === "ffn")!.computeUsed).toBe(CPU.dotQ4);
  });

  it("4-bit decode on this CPU is limited by arithmetic, not bandwidth", () => {
    const m = modelById("smollm2-135m")!;
    const ffn = predict(m, "gguf_q4_0", CPU, { promptTokens: 32, genTokens: 64, kvContext: 96, batch: 1 }).decode.ops.find((o) => o.op === "ffn")!;
    // 3.6 FLOP/byte x 32.4 GB/s = 115 GFLOP/s, about the 116 GFLOP/s dot rate: the two roofs nearly meet.
    expect(ffn.computeS / ffn.memoryS).toBeGreaterThan(0.9);
    expect(ffn.computeS / ffn.memoryS).toBeLessThan(1.1);
  });

  it("weight traffic matches the file, not params x bytes per weight", () => {
    const m = modelById("qwen2.5-0.5b")!;
    const ops = decodeOps(m, "gguf_q4_0", 100);
    const qkvo = ops.find((o) => o.op === "qkvo")!;
    expect(qkvo.bytes).toBeGreaterThan(m.engine.gguf_q4_0!.opBytes!.attn);
    expect(qkvo.bytes - m.engine.gguf_q4_0!.opBytes!.attn).toBeLessThan(1e6);
  });

  it("memory reserves the whole context window up front, as llama.cpp does", () => {
    const m = modelById("smollm2-360m")!;
    const mem = memoryEstimate(m, "gguf_q4_0", 200, 2048);
    expect(mem.total).toBeCloseTo(mem.weights + mem.kvStatic + mem.scratch, 0);
    expect(mem.kvStatic).toBe(2048 * mem.kvPerToken);
  });
});

describe("CPU Verify defaults and recommendations", () => {
  it("picks 4-bit GGUF builds and only models that have them", () => {
    expect(verifyQuantFor(modelById("smollm2-135m")!, false, "q4f16_1", "cpu")).toBe("gguf_q4_0");
    expect(verifiableModels("cpu").every((m) => m.engine.gguf_q4_0 || m.engine.gguf_q8_0)).toBe(true);
  });

  it("a CPU profile is only offered CPU formats", () => {
    const k: Constraints = {
      ramGB: null,
      promptTokens: 128,
      genTokens: 64,
      maxTtftS: null,
      minTps: null,
      minQuality: null,
      assumeQ4Lossless: false,
      hasF16: null,
      limits: {},
      backend: "cpu",
    };
    const c = evaluateCandidates(MODELS, CPU, k, "mmlu-5shot-base", [], null);
    expect(c.length).toBe(MODELS.length * CPU_QUANT_IDS.length);
    expect(c.every((x) => QUANTS[x.quant].backend === "cpu")).toBe(true);
  });
});

describe("CPU fleet submissions", () => {
  const profile: DeviceProfile = {
    id: "p",
    createdAt: "2026-10-24T00:00:00.000Z",
    source: "measured",
    backend: "cpu",
    label: "CPU",
    env: {
      browser: "Firefox",
      browserMajor: 145,
      os: "Linux",
      mobile: false,
      gpuVendor: "",
      gpuArchitecture: "",
      gpuDevice: "",
      gpuDescription: "",
      isFallbackAdapter: false,
      webgpu: false,
      features: [],
      limits: {},
      deviceMemoryGB: null,
      cores: 8,
    },
    ceilings: CPU,
    timing: "wall-clock",
    thermal: { start: 240, end: 238, dropPct: 0.01, warning: false },
  };
  const run = {
    modelId: "smollm2-135m",
    quant: "gguf_q4_0",
    promptTokens: 61,
    genTokens: 64,
    ttft: { median: 0.43, min: 0.42, max: 0.44, mean: 0.43, cv: 0.01, n: 3 },
    decodeTps: { median: 74, min: 73, max: 75, mean: 74, cv: 0.01, n: 3 },
    trials: [{ decodeTps: 74 }, { decodeTps: 74 }],
    predicted: { ttftS: 0.095, decodeTps: 374, ttftRoofS: 0.095, tpotRoofS: 1 / 374, overheadPrefillS: 0, overheadDecodeS: 0, assumedDispatchesPerLayer: 10 },
    engine: "wllama 3.8.1 (llama.cpp, CPU, 7 threads)",
    dispatch: null,
    profileId: "p",
  } as unknown as VerifiedRun;

  it("passes the server schema with zero dispatch and readback cost", () => {
    const p = buildPayload(profile, [run], "4f9b0f3e-7d5c-4c1e-9a55-2d1f8f7f1a10", "1.1.0");
    expect(validatePayload(p)).toEqual([]);
    expect(p.measure!.backend).toBe("cpu");
    expect(p.measure!.ceilings.syncUs).toBe(0);
    expect(SubmissionSchema.parse(p).runs[0]!.quant).toBe("gguf_q4_0");
  });

  it("groups by OS only and stays out of the GPU vendor table", () => {
    const p = buildPayload(profile, [], "4f9b0f3e-7d5c-4c1e-9a55-2d1f8f7f1a10", "1.1.0");
    expect(deviceClass(p.device, "cpu")).toBe("cpu / Linux");
    const s = summarize([p, structuredClone(p), structuredClone(p)], 3);
    expect(s.classes.map((c) => c.deviceClass)).toEqual(["cpu / Linux"]);
    expect(s.classes[0]!.ceilings.dotQ4?.median).toBe(116);
    expect(s.vendors).toEqual([]);
  });

  it("explains a CPU run with the rate the engine actually reached", () => {
    const a = analyzeRun(run, profile, [run]);
    const k = a.hypotheses.find((h) => h.id === "cpu-kernels")!;
    expect(k.verdict).toBe("supported");
    expect(a.hypotheses.some((h) => h.id === "sampling")).toBe(false);
    expect(a.decode.overheadAssumedS).toBe(0);
  });
});
