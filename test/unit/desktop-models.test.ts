import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceProfile } from "../../src/bench/types";
import type { ModelFacts, ProfileResult } from "../../src/desktop/native";
import {
  advise,
  CHAT,
  fitVerdict,
  kvBytes,
  measuredFor,
  memoryNeed,
  predictChat,
  threadAdvice,
  threadCandidates,
  type ModelRow,
  type ThreadSweep,
} from "../../src/desktop/models";

const profile = JSON.parse(readFileSync("docs/evidence/desktop-native-cpu-m6.json", "utf8")) as DeviceProfile;
const session = JSON.parse(readFileSync("docs/evidence/desktop-ollama-llama3-p128.json", "utf8")) as { result: ProfileResult; facts: ModelFacts };
const facts = session.facts;

describe("memory", () => {
  it("sizes the KV cache from the model's layers", () => {
    // Llama 3 8B: 32 layers x 8 KV heads x 128, keys and values, fp16, 4096 tokens.
    expect(kvBytes(facts, 4096)).toBe(2 * 32 * 8 * 128 * 4096 * 2);
  });

  it("matches what Ollama reported when it loaded Llama 3", () => {
    const loaded = session.result.loaded.find((m) => m.name === "llama3:latest")!.sizeBytes;
    const need = memoryNeed(facts, 4096, loaded);
    expect(Math.abs(need.total - loaded) / loaded).toBeLessThan(0.05);
  });

  it("judges the fit against free memory and total RAM", () => {
    const GB = 1e9;
    expect(fitVerdict(5.3 * GB, 16 * GB, 8 * GB)).toBe("comfortable");
    expect(fitVerdict(5.3 * GB, 16 * GB, 3 * GB)).toBe("tight");
    expect(fitVerdict(14 * GB, 16 * GB, 15 * GB)).toBe("too big");
  });
});

describe("speed", () => {
  it("predicts a chat answer for Llama 3 near what this PC measured", () => {
    const s = predictChat(facts, profile.ceilings, null);
    if ("error" in s) throw new Error(s.error);
    // Saved runs measured 11-13 tok/s; the profile was taken with the PC in a fast state.
    expect(s.decodeTps).toBeGreaterThan(10);
    expect(s.decodeTps).toBeLessThan(16);
    expect(s.answerS).toBeCloseTo(s.ttftS + (CHAT.genTokens - 1) / s.decodeTps, 6);
    expect(s.calibrated).toBeNull();
  });

  it("reads measured speeds from saved runs only for the same model", () => {
    expect(measuredFor(null, "llama3:latest")).toEqual({ runs: 0, decodeTps: null, prefillTps: null });
  });
});

describe("threads", () => {
  const sweep: ThreadSweep = {
    measuredAt: "2026-10-24T00:00:00Z",
    cpu: "test",
    points: [
      { threads: 4, gemm: 450, gemv: 50 },
      { threads: 7, gemm: 700, gemv: 57 },
      { threads: 14, gemm: 960, gemv: 64 },
    ],
  };

  it("offers llama.cpp's default, the performance cores and every processor", () => {
    expect(threadCandidates(14, 4)).toEqual([4, 7, 14]);
    expect(threadCandidates(4, 4)).toEqual([4]);
  });

  it("finds the thread count that answers fastest and says by how much", () => {
    const a = threadAdvice(sweep, 7, { ttftS: 2.2, decodeTps: 13 })!;
    expect(a.best.threads).toBe(14);
    expect(a.prefillChange).toBeCloseTo(700 / 960 - 1, 6);
    expect(a.decodeChange).toBeCloseTo(57 / 64 - 1, 6);
    expect(a.answerChange).toBeLessThan(-0.1);
    // Without a measurement at the current count there is nothing to compare against.
    expect(threadAdvice(sweep, 6, { ttftS: 2.2, decodeTps: 13 })).toBeNull();
  });
});

describe("advice", () => {
  const speed = predictChat(facts, profile.ceilings, null);
  if ("error" in speed) throw new Error(speed.error);
  const row = (name: string, fit: ModelRow["fit"], tps: number | null): ModelRow => ({
    name,
    facts,
    error: null,
    need: memoryNeed(facts),
    fit,
    speed,
    measured: { runs: tps ? 3 : 0, decodeTps: tps, prefillTps: null },
  });

  it("names the fastest model that fits, preferring measured speeds", () => {
    const a = advise([row("small", "comfortable", 30), row("llama3", "tight", 12.5), row("huge", "too big", null)], { totalRam: 16e9, freeNow: 3e9, threads: null, igpu: null });
    const fastest = a.find((x) => x.id === "fastest")!;
    expect(fastest.title).toContain("small");
    expect(fastest.basis).toBe("measured");
    expect(a.some((x) => x.id === "tight-llama3" && x.kind === "warn")).toBe(true);
    expect(a.some((x) => x.id === "big-huge" && x.kind === "warn")).toBe(true);
  });

  it("recommends a thread count only when it is meaningfully faster", () => {
    const t = threadAdvice({ measuredAt: "", cpu: "", points: [{ threads: 7, gemm: 700, gemv: 57 }, { threads: 14, gemm: 960, gemv: 64 }] }, 7, speed)!;
    const tip = advise([row("llama3", "comfortable", null)], { totalRam: 16e9, freeNow: 8e9, threads: t, igpu: null }).find((x) => x.id === "threads")!;
    expect(tip.kind).toBe("tip");
    expect(tip.body).toContain("num_thread 14");
    const same = threadAdvice({ measuredAt: "", cpu: "", points: [{ threads: 7, gemm: 700, gemv: 57 }, { threads: 14, gemm: 702, gemv: 56 }] }, 7, speed)!;
    expect(advise([row("llama3", "comfortable", null)], { totalRam: 16e9, freeNow: 8e9, threads: same, igpu: null }).find((x) => x.id === "threads")!.kind).toBe("good");
  });

  it("weighs the integrated GPU by measured bandwidth", () => {
    const faster = advise([], { totalRam: 16e9, freeNow: 8e9, threads: null, igpu: { name: "Arc", gpuGBs: 90, cpuGBs: 60 } })[0]!;
    expect(faster.kind).toBe("tip");
    expect(faster.body).toContain("OLLAMA_IGPU_ENABLE=1");
    const slower = advise([], { totalRam: 16e9, freeNow: 8e9, threads: null, igpu: { name: "Arc", gpuGBs: 40, cpuGBs: 60 } })[0]!;
    expect(slower.kind).toBe("good");
  });
});
