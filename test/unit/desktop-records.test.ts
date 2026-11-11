import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SavedSession } from "../../src/desktop/calibration";
import { bestDecode, energyPerToken, experiments, personalBests } from "../../src/desktop/records";
import { matchScore } from "../../src/ui/components/CommandPalette";

/** Every Llama 3 run recorded on the development PC, at Ollama's default and at forced thread counts. */
const RUNS: SavedSession[] = readdirSync("docs/evidence")
  .filter((f) => /^desktop-(ollama|threads)-llama3-.*\.json$/.test(f))
  .map((f, i) => {
    const s = JSON.parse(readFileSync(`docs/evidence/${f}`, "utf8")) as SavedSession;
    return { ...s, id: f, createdMs: s.createdMs ?? i };
  });

describe("personal bests", () => {
  const b = personalBests(RUNS)!;

  it("are taken within the most-run model", () => {
    expect(b.model).toBe("llama3:latest");
    expect(b.runs).toBe(RUNS.length);
  });

  it("find the fastest generation and prompt processing actually measured", () => {
    const decode = Math.max(...RUNS.map((s) => s.result.engine.decodeTps));
    expect(b.decode!.value).toBe(decode);
    // Prompt processing counts warm runs only, and never a prompt Ollama answered from its cache.
    expect(b.prefill!.value).toBeGreaterThan(40);
    expect(b.prefill!.value).toBeLessThan(120);
  });

  it("find the least energy per generated token", () => {
    const all = RUNS.map(energyPerToken).filter((v): v is number => v !== null);
    expect(all.length).toBeGreaterThan(5);
    expect(b.energy!.value).toBe(Math.min(...all));
    expect(b.energy!.value).toBeGreaterThan(2);
    expect(b.energy!.value).toBeLessThan(6);
  });

  it("ignore a value far beyond the rest, which is a measurement gone wrong", () => {
    const glitch = { ...RUNS[0]!, id: "glitch", result: { ...RUNS[0]!.result, engine: { ...RUNS[0]!.result.engine, decodeTps: 400 } } };
    expect(bestDecode([...RUNS, glitch], "llama3:latest")!.value).toBeLessThan(20);
    expect(bestDecode(RUNS, "other")).toBeNull();
  });

  it("are null without any runs", () => {
    expect(personalBests([])).toBeNull();
  });
});

describe("next experiments", () => {
  const base = { sessions: RUNS, models: ["llama3:latest"], profileAgeDays: 1, logical: 14, performanceCores: 4 };

  it("start with a model that was never profiled", () => {
    const e = experiments({ ...base, models: ["llama3:latest", "gemma4:12b"] });
    expect(e[0]!.id).toBe("profile-gemma4:12b");
    expect(e[0]!.action).toEqual({ label: "Profile gemma4:12b", route: "profiler", params: { model: "gemma4:12b" } });
  });

  it("suggest a thread count not tried yet, and nothing already done", () => {
    const e = experiments(base);
    const threads = e.find((x) => x.id === "threads")!;
    // 7 and 14 were profiled; 4 (one per performance core) was not.
    expect(threads.action.params).toEqual({ model: "llama3:latest", threads: "4" });
    // A 2,048-token prompt was already profiled.
    expect(e.find((x) => x.id === "long-prompt")).toBeUndefined();
    expect(e.at(-1)!.id).toBe("beat");
  });

  it("ask for a fresh measurement when the ceilings are old", () => {
    expect(experiments({ ...base, profileAgeDays: 30 }).some((x) => x.id === "remeasure")).toBe(true);
    expect(experiments({ ...base, profileAgeDays: 30, os: "windows" }).find((x) => x.id === "remeasure")!.body).toBe(
      "Every prediction uses ceilings measured 30 days ago. Drivers, power plans and firmware updates move them.",
    );
    expect(experiments({ ...base, profileAgeDays: 30, os: "linux" }).find((x) => x.id === "remeasure")!.body).toBe(
      "Every prediction uses ceilings measured 30 days ago. Kernel updates, power profiles and firmware updates move them.",
    );
    expect(experiments(base).some((x) => x.id === "remeasure")).toBe(false);
  });

  it("offer only profiling when nothing was recorded yet", () => {
    expect(experiments({ ...base, sessions: [] }).map((x) => x.id)).toEqual(["profile-llama3:latest"]);
  });
});

describe("command palette matching", () => {
  it("ranks a prefix above a word start above a substring above scattered letters", () => {
    const s = (q: string) => matchScore(q, "Live monitor charts telemetry")!;
    expect(s("live")).toBe(0);
    expect(s("monitor")).toBe(1);
    expect(s("onit")).toBeGreaterThan(1);
    expect(s("lmc")).toBe(5);
    expect(matchScore("xyz", "Live monitor")).toBeNull();
    expect(matchScore("", "anything")).toBe(0);
  });
});
