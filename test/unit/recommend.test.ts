import { describe, expect, it } from "vitest";
import { MODELS, modelById } from "../../src/model/catalog";
import { evaluateCandidates, paretoFront, QUALITY, QUALITY_METRICS, qualityFor, rankPassing, type Candidate, type Constraints } from "../../src/model/recommend";

const C = { peakF32: 4000, peakF16: 8000, gemmF32: 2000, gemmF16: 3000, bwRead: 60, bwGemvF32: 70, bwGemvF16: 70, bwGemvQ4: 70, dispatchUs: 3, syncUs: 3000 };
const base: Constraints = {
  ramGB: null,
  promptTokens: 128,
  genTokens: 64,
  maxTtftS: null,
  minTps: null,
  minQuality: null,
  assumeQ4Lossless: false,
  hasF16: true,
  limits: {},
};

describe("quality data", () => {
  it("every entry has a source URL, retrieval date and a defined metric", () => {
    for (const q of QUALITY) {
      expect(q.source_url).toMatch(/^https:\/\//);
      expect(q.retrieved_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(QUALITY_METRICS[q.metric]).toBeDefined();
      expect(modelById(q.model)).toBeDefined();
    }
  });
  it("4-bit builds have unknown quality unless the optimistic assumption is on", () => {
    const m = modelById("qwen2.5-0.5b")!;
    expect(qualityFor(m, "q4f16_1", "mmlu-5shot-base", false)).toBeNull();
    expect(qualityFor(m, "q4f16_1", "mmlu-5shot-base", true)).toMatchObject({ value: 47.5, assumed: true });
    expect(qualityFor(m, "q0f16", "mmlu-5shot-base", false)).toMatchObject({ value: 47.5, assumed: false });
    expect(qualityFor(m, "q0f16", "mmlu-5shot-instruct", false)).toBeNull();
  });
});

describe("candidates and constraints", () => {
  const all = evaluateCandidates(MODELS, C, base, "mmlu-5shot-base", [], null);
  it("covers every model x quantization", () => {
    expect(all.length).toBe(MODELS.length * 4);
  });
  it("a RAM budget eliminates big configurations with a stated reason", () => {
    const cands = evaluateCandidates(MODELS, C, { ...base, ramGB: 1 }, "mmlu-5shot-base", [], null);
    const moe = cands.find((c) => c.key === "qwen3-30b-a3b/q4f16_1")!;
    expect(moe.rejects[0]).toMatch(/above the 1 GB budget/);
    expect(cands.find((c) => c.key === "smollm2-135m/q4f16_1")!.rejects).toEqual([]);
  });
  it("a quality floor excludes unknown-quality configs instead of guessing", () => {
    const cands = evaluateCandidates(MODELS, C, { ...base, minQuality: { metric: "mmlu-5shot-base", value: 50 } }, "mmlu-5shot-base", [], null);
    const q4 = cands.find((c) => c.key === "qwen3-4b/q4f16_1")!;
    expect(q4.rejects.join()).toMatch(/quality unknown/);
    const passing = rankPassing(cands, "mmlu-5shot-base");
    expect(passing.length).toBeGreaterThan(0);
    for (const p of passing) expect(p.quality!.value).toBeGreaterThanOrEqual(50);
  });
  it("f16 builds are rejected on devices without shader-f16", () => {
    const cands = evaluateCandidates(MODELS, C, { ...base, hasF16: false }, "mmlu-5shot-base", [], null);
    expect(cands.find((c) => c.key === "qwen2.5-0.5b/q4f16_1")!.rejects[0]).toMatch(/shader-f16/);
    expect(cands.find((c) => c.key === "qwen2.5-0.5b/q4f32_1")!.rejects).toEqual([]);
  });
});

describe("pareto front", () => {
  const mk = (key: string, tps: number, gb: number): Candidate =>
    ({ key, tps, ttftS: 1, mem: { total: gb * 1e9 }, quality: null, rejects: [] }) as unknown as Candidate;
  it("keeps only non-dominated points", () => {
    const pts = [mk("a", 100, 1), mk("b", 50, 0.5), mk("c", 40, 1), mk("d", 100, 2)];
    expect([...paretoFront(pts, ["speed", "memory"])].sort()).toEqual(["a", "b"]);
  });
  it("drops points with an unknown value on an axis", () => {
    const pts = [mk("a", 100, 1), mk("b", 50, 0.5)];
    expect(paretoFront(pts, ["speed", "quality"]).size).toBe(0);
  });
});
