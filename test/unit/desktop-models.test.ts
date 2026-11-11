import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceProfile } from "../../src/bench/types";
import type { ModelFacts, ProfileResult } from "../../src/desktop/native";
import {
  advise,
  CHAT,
  fitVerdict,
  kvBytes,
  forcedThreads,
  measuredByThreads,
  measuredFor,
  measuredThreadAdvice,
  memoryNeed,
  ollamaDefaultThreads,
  predictChat,
  threadAdvice,
  threadCandidates,
  type ModelRow,
  type ThreadSweep,
} from "../../src/desktop/models";
import { calibrate, type SavedSession } from "../../src/desktop/calibration";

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

  /** Llama 3 profiled at 7 and at 14 threads on the development PC (docs/evidence/desktop-threads-llama3-*). */
  const runs: SavedSession[] = ["t7-a-cold", "t7-b", "t14-a", "t14-b-cold", "t14-c"].map((n) => {
    const s = JSON.parse(readFileSync(`docs/evidence/desktop-threads-llama3-${n}.json`, "utf8")) as SavedSession & { id: string };
    return { ...s, id: n };
  });
  const p128 = { id: "p128", label: "llama3:latest, ≈128-token prompt, 64 tokens", result: session.result, facts };

  it("tells forced thread counts from Ollama's own", () => {
    expect(runs.map(forcedThreads)).toEqual([7, 7, 14, 14, 14]);
    expect(forcedThreads({ ...p128, prompt: { numThread: 14 } })).toBe(14);
    expect(forcedThreads(p128)).toBeNull();
    // Newest first, as the app lists them: the forced 14-thread runs do not count as Ollama's default.
    const newestFirst = runs.map((_, i) => runs[runs.length - 1 - i]!);
    expect(ollamaDefaultThreads(newestFirst)).toBeNull();
    expect(ollamaDefaultThreads(newestFirst.concat(p128))).toBe(7);
  });

  it("compares thread counts on warm runs only", () => {
    const m = measuredByThreads(runs, "llama3:latest");
    expect(m.map((r) => [r.threads, r.runs])).toEqual([
      [7, 1],
      [14, 2],
    ]);
    expect(measuredByThreads(runs, "other")).toEqual([]);
    // Medians: 14 threads processed prompts 46.3 -> 62.6 tok/s; generation 11.9 -> 11.4 tok/s.
    expect(m[1]!.prefillTps).toBeCloseTo((60.0 + 65.2) / 2, 0);
    const a = measuredThreadAdvice(m, 7, "llama3:latest")!;
    expect(a.basis).toBe("measured");
    // A chat reply is mostly generation, so it is no faster at 14 threads; prompts are.
    expect(Math.abs(a.answerChange)).toBeLessThan(0.05);
    expect(a.fastestPrompts.threads).toBe(14);
    expect(a.fastestPrompts.prefillChange).toBeLessThan(-0.2);
    expect(Math.abs(a.fastestPrompts.decodeChange)).toBeLessThan(0.1);
    const tip = advise([], { totalRam: 16e9, freeNow: 8e9, threads: a, igpu: null }).find((x) => x.id === "threads")!;
    expect(tip.kind).toBe("tip");
    expect(tip.basis).toBe("measured");
    expect(tip.title).toBe("For long prompts, run llama.cpp on 14 threads");
    expect(tip.body).toContain("In your saved runs of llama3:latest");
    expect(tip.body).toContain("num_thread 14");
    // The app cannot change Ollama's settings, so the advice's action is to measure it, set up in the profiler.
    expect(tip.action).toEqual({ label: "Profile at 14 threads", route: "profiler", params: { model: "llama3:latest", threads: "14" } });
    expect(tip.figures?.map((f) => f.label)).toEqual(["Prompts", "Generation"]);
    expect(tip.figures?.[0]?.unit).toBe("faster");
    expect(measuredThreadAdvice(m, 4, "llama3:latest")).toBeNull();
  });

  it("keeps runs on another thread count out of calibration, saying why", () => {
    const cal = calibrate(runs, profile);
    expect(cal.runs.map((r) => r.id)).toEqual(["t7-a-cold", "t7-b"]);
    expect(cal.skipped.map((s) => s.reason)).toEqual(Array(3).fill("it ran llama.cpp on 14 threads and the ceilings were measured on 7"));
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

  it("says what the OS does when memory runs short", () => {
    const rows = [row("llama3", "tight", 12.5), row("huge", "too big", null)];
    const win = advise(rows, { totalRam: 16e9, freeNow: 3e9, threads: null, igpu: null, os: "windows" });
    expect(win.find((x) => x.id === "big-huge")!.body).toContain("Windows would page constantly;");
    expect(win.find((x) => x.id === "tight-llama3")!.body).toContain("Windows will page other programs, or parts of the model, to disk while it runs");
    const linux = advise(rows, { totalRam: 16e9, freeNow: 3e9, threads: null, igpu: null, os: "linux" });
    expect(linux.find((x) => x.id === "big-huge")!.body).toContain("The system would swap constantly;");
    expect(linux.find((x) => x.id === "tight-llama3")!.body).toContain("The system will swap other programs out");
    expect(linux.map((x) => x.body).join(" ")).not.toContain("Windows");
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
    const faster = advise([], { totalRam: 16e9, freeNow: 8e9, threads: null, igpu: { name: "Arc", gpuGBs: 90, cpuGBs: 60 }, os: "windows" })[0]!;
    expect(faster.kind).toBe("tip");
    expect(faster.body).toContain("set OLLAMA_IGPU_ENABLE=1 for Ollama, restart it and profile a run.");
    // On Linux the setting belongs in the Ollama service's environment.
    const linux = advise([], { totalRam: 16e9, freeNow: 8e9, threads: null, igpu: { name: "Arc", gpuGBs: 90, cpuGBs: 60 }, os: "linux" })[0]!;
    expect(linux.body).toContain('run sudo systemctl edit ollama.service, add Environment="OLLAMA_IGPU_ENABLE=1" under [Service], restart it with sudo systemctl restart ollama');
    const slower = advise([], { totalRam: 16e9, freeNow: 8e9, threads: null, igpu: { name: "Arc", gpuGBs: 40, cpuGBs: 60 } })[0]!;
    expect(slower.kind).toBe("good");
  });
});
