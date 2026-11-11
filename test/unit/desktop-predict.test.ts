import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Ceilings } from "../../src/bench/types";
import type { ModelFacts, ProfileResult } from "../../src/desktop/native";
import { archFromFacts, dominantLayerType, predictRun } from "../../src/desktop/predict";
import { paramCounts } from "../../src/model/arch";

/**
 * Native ceilings from the development PC (Core Ultra 5 225H, 7 threads, AVX2 + AVX-VNNI). The 4-bit
 * prefill GEMM ranged from 480 to 800 GFLOP/s across runs as Windows placed the threads; 650 is mid-range.
 */
const NATIVE: Ceilings = {
  peakF32: 965,
  gemmF32: 360,
  dotF16: 256,
  dotQ8: 146,
  dotQ4: 125,
  gemmQ4x8: 650,
  bwRead: 62,
  bwGemvF32: 64,
  bwGemvQ8: 47,
  bwGemvQ4: 32,
  bwGemvQ4x8: 57,
  dispatchUs: 0,
  syncUs: 0,
  threads: 7,
};

const session = (name: string) => JSON.parse(readFileSync(`docs/evidence/desktop-ollama-llama3-${name}.json`, "utf8")) as { result: ProfileResult; facts: ModelFacts };

describe("model facts to a roofline architecture", () => {
  const { facts } = session("warm");

  it("rebuilds Llama 3 8B with its exact tensor bytes", () => {
    const built = archFromFacts(facts, 4096);
    expect("error" in built).toBe(false);
    if ("error" in built) return;
    expect(built.quant).toBe("gguf_q4_0");
    expect(built.arch.engine.gguf_q4_0?.opBytes).toEqual(facts.opBytes);
    // 8.03 B parameters on Meta's model card; the shape alone reproduces them.
    expect(paramCounts(built.arch).total / 1e9).toBeCloseTo(8.03, 1);
    // Older sessions have no norm count: the pre-norm default of 2 applies.
    expect(built.arch.normsPerLayer).toBe(2);
    expect(built.assumptions.some((a) => a.includes("Q6_K"))).toBe(true);
  });

  it("maps K-quants to the 4-bit kernels and says so", () => {
    const f: ModelFacts = { ...facts, layerTypes: ["Q4_K", "Q6_K"], bytesByType: { Q4_K: 3e9, Q6_K: 1e9, F32: 1e6 } };
    expect(dominantLayerType(f)).toBe("Q4_K");
    const built = archFromFacts(f, 4096);
    if ("error" in built) throw new Error(built.error);
    expect(built.quant).toBe("gguf_q4_0");
    expect(built.assumptions.join(" ")).toMatch(/Q4_K weights are timed with llama.cpp's Q4_0 kernels/);
  });

  it("takes FLOPs and KV widths from the tensor table when Ollama provides them", () => {
    // Llama 3's layers are uniform, so the tensor table's counts equal the shape's.
    const L = facts.layers;
    const uniform = { attn: L * 4096 * (4096 + 2 * 1024 + 4096), ffn: L * 3 * 4096 * 14336, head: 128256 * 4096, embed: 128256 * 4096 };
    const a = archFromFacts(facts, 4096);
    const b = archFromFacts({ ...facts, opParams: uniform, attnDims: { q: L * 4096, kv: L * 1024 } }, 4096);
    if ("error" in a || "error" in b) throw new Error("arch failed");
    const { result } = session("warm");
    const pa = predictRun(result, facts, NATIVE);
    const pb = predictRun(result, { ...facts, opParams: uniform, attnDims: { q: L * 4096, kv: L * 1024 } }, NATIVE);
    if ("error" in pa || "error" in pb) throw new Error("prediction failed");
    expect(pb.prefill.phase.flops).toBeCloseTo(pa.prefill.phase.flops, -6);
    // Non-uniform layers (Gemma's global layers are wider than its sliding-window ones): the table wins.
    const narrow = predictRun(result, { ...facts, opParams: { ...uniform, attn: uniform.attn / 2 }, attnDims: { q: L * 2048, kv: L * 512 } }, NATIVE);
    if ("error" in narrow) throw new Error(narrow.error);
    const qkvo = (p: typeof pa) => p.prefill.phase.ops.find((o) => o.op === "qkvo")!.flops;
    expect(qkvo(narrow)).toBeCloseTo(qkvo(pa) / 2, -6);
    const attnBytes = (p: typeof pa) => p.decode.phase.ops.find((o) => o.op === "attention")!.bytes;
    expect(attnBytes(narrow)).toBeCloseTo(attnBytes(pa) / 2, -3);
  });

  it("refuses weight types without a native benchmark", () => {
    const built = archFromFacts({ ...facts, layerTypes: ["F16"], bytesByType: { F16: 1 } }, 4096);
    expect("error" in built && built.error).toMatch(/F16/);
  });
});

describe("prediction for a recorded Ollama run", () => {
  for (const name of ["cold", "warm", "release"]) {
    it(`predicts the ${name} Llama 3 run within the platform's spread`, () => {
      const { result, facts } = session(name);
      const p = predictRun(result, facts, NATIVE);
      if ("error" in p) throw new Error(p.error);
      // Decode is memory-bound: weights at the repacked GEMV rate.
      expect(p.decode.phase.ops.filter((o) => o.op === "ffn" || o.op === "qkvo").every((o) => o.bound === "memory")).toBe(true);
      expect(Math.abs(p.decode.error)).toBeLessThan(0.15);
      // Prefill of ~120 tokens is compute-bound: the repacked GEMM rate.
      expect(p.prefill.phase.ops.find((o) => o.op === "ffn")!.bound).toBe("compute");
      expect(Math.abs(p.prefill.error)).toBeLessThan(0.3);
      // No log in these older sessions: the defaults are named.
      expect(p.assumptions.join(" ")).toMatch(/log was not readable/);
      expect(p.prefillChunk).toBe(512);
    });
  }

  it("uses the plain kernels when Ollama's log shows no repacking", () => {
    const { result, facts } = session("warm");
    const cfg = { fromThisRun: true, modelBlob: null, cpuBackend: "haswell", threads: 7, threadsBatch: 7, hardwareThreads: 14, features: [], repackMib: null, cpuBufferMib: 4400, gpuLayers: "0/33", nCtx: 4096, nBatch: 512, nUbatch: 512, flashAttn: "auto", igpuDropped: null };
    const repacked = predictRun({ ...result, engineConfig: { ...cfg, repackMib: 3744 } }, facts, NATIVE);
    const plain = predictRun({ ...result, engineConfig: cfg }, facts, NATIVE);
    if ("error" in repacked || "error" in plain) throw new Error("prediction failed");
    expect(plain.engine.repack).toMatch(/off/);
    expect(repacked.engine.repack).toMatch(/3744 MiB/);
    // The plain 4-bit kernels are slower both ways on this CPU.
    expect(plain.decode.predicted).toBeLessThan(repacked.decode.predicted);
    expect(plain.prefill.predicted).toBeGreaterThan(repacked.prefill.predicted);
  });

  it("flags a thread-count mismatch and declines GPU runs", () => {
    const { result, facts } = session("warm");
    const cfg = { fromThisRun: true, modelBlob: null, cpuBackend: "alderlake", threads: 4, threadsBatch: 4, hardwareThreads: 14, features: ["REPACK"], repackMib: 3744, cpuBufferMib: 694, gpuLayers: "0/33", nCtx: 4096, nBatch: 512, nUbatch: 256, flashAttn: "auto", igpuDropped: null };
    const p = predictRun({ ...result, engineConfig: cfg }, facts, NATIVE);
    if ("error" in p) throw new Error(p.error);
    expect(p.assumptions.join(" ")).toMatch(/4 threads but the ceilings were measured on 7/);
    expect(p.prefillChunk).toBe(256);
    const gpu = predictRun({ ...result, loaded: [{ name: result.model, sizeBytes: 100, sizeVramBytes: 60 }] }, facts, NATIVE);
    expect("error" in gpu && gpu.error).toMatch(/60% of the model on the GPU/);
  });

  it("predicts only the prompt tokens Ollama evaluated, with the ones it reused as context", () => {
    // Ollama 0.40.15 on a warm run: 10 of the prompt's tokens came from its cache, and its timer left them out.
    const { result, facts } = session("warm");
    const all = predictRun(result, facts, NATIVE);
    const reused = predictRun({ ...result, engine: { ...result.engine, promptCached: 10 } }, facts, NATIVE);
    if ("error" in all || "error" in reused) throw new Error("prediction failed");
    expect([all.cachedTokens, all.prefillTokens]).toEqual([0, result.engine.promptTokens]);
    expect([reused.cachedTokens, reused.prefillTokens]).toEqual([10, result.engine.promptTokens - 10]);
    expect(reused.prefill.predicted).toBeLessThan(all.prefill.predicted);
    // The evaluated tokens still attend to the reused ones, so it is more than a fresh prompt of that length.
    const fresh = predictRun({ ...result, engine: { ...result.engine, promptTokens: result.engine.promptTokens - 10 } }, facts, NATIVE);
    if ("error" in fresh) throw new Error(fresh.error);
    expect(reused.prefill.phase.flops).toBeGreaterThan(fresh.prefill.phase.flops);
    expect(reused.assumptions.join(" ")).toMatch(/reused 10 of the 120 prompt tokens/);
    // Decode attends to every prompt token either way.
    expect(reused.decode.predicted).toBe(all.decode.predicted);
  });

  it("ignores a log block that belongs to another model", () => {
    const { result, facts } = session("warm");
    const cfg = { fromThisRun: false, modelBlob: "aaaa", cpuBackend: "alderlake", threads: 7, threadsBatch: 7, hardwareThreads: 14, features: [], repackMib: 3744, cpuBufferMib: 694, gpuLayers: "0/33", nCtx: 2048, nBatch: 512, nUbatch: 128, flashAttn: "auto", igpuDropped: null };
    const p = predictRun({ ...result, engineConfig: cfg }, { ...facts, blob: "bbbb" }, NATIVE);
    if ("error" in p) throw new Error(p.error);
    expect(p.prefillChunk).toBe(512);
    expect(p.assumptions.join(" ")).toMatch(/different model/);
  });
});

describe("llama.cpp's defaults, when Ollama's log is missing", () => {
  const { result, facts } = session("warm");
  const cpu = { logicalProcessors: 14, physicalCores: 10, coreClasses: [{ efficiencyClass: 1, cores: 4, logicalProcessors: 8 }, { efficiencyClass: 0, cores: 6, logicalProcessors: 6 }] };

  it("names the rule, and the count when the CPU is known", () => {
    const plain = predictRun({ ...result, engineConfig: null }, facts, NATIVE);
    if ("error" in plain) throw new Error(plain.error);
    expect(plain.assumptions.join(" ")).toContain("llama.cpp's defaults are assumed: half the logical processors as threads,");
    const linux = predictRun({ ...result, engineConfig: null }, facts, NATIVE, { cpu: { ...cpu, defaultThreads: 4 }, os: "linux" });
    if ("error" in linux) throw new Error(linux.error);
    expect(linux.assumptions.join(" ")).toContain("llama.cpp's defaults are assumed: its default of 4 threads (one per performance core),");
    // The ceilings were measured on 7 threads: the like-for-like advice names llama.cpp's default.
    expect(linux.assumptions.join(" ")).toContain("llama.cpp's default here is 4 threads but the ceilings were measured on 7; measure again at 4");
  });

  it("says why the log could not be read", () => {
    const p = predictRun({ ...result, engineConfig: null, engineConfigNote: "Ollama's log is in the systemd journal, which this user may not read." }, facts, NATIVE);
    if ("error" in p) throw new Error(p.error);
    expect(p.assumptions.join(" ")).toContain("Ollama's log was not readable (Ollama's log is in the systemd journal, which this user may not read), so llama.cpp's defaults are assumed");
  });
});
