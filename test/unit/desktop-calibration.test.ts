import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceProfile } from "../../src/bench/types";
import { applyFit, calibrate, calibratedPrediction, fitPhase, type SavedSession } from "../../src/desktop/calibration";
import type { ModelFacts, ProfileResult } from "../../src/desktop/native";
import { predictRun } from "../../src/desktop/predict";

/** The native profile measured in the app for milestone 6, with the attention ceiling (docs/evidence). */
const profile = JSON.parse(readFileSync("docs/evidence/desktop-native-cpu-m6.json", "utf8")) as DeviceProfile;

const PREFIX = "desktop-ollama-llama3-";
const load = (name: string): SavedSession => {
  const s = JSON.parse(readFileSync(`docs/evidence/${PREFIX}${name}.json`, "utf8")) as { label: string; result: ProfileResult; facts: ModelFacts };
  return { id: name, label: s.label, result: s.result, facts: s.facts };
};
/** Every recorded Llama 3 run on the development PC: 44 to 1,652 prompt tokens, warm and cold. */
const RECORDED = readdirSync("docs/evidence")
  .filter((f) => f.startsWith(PREFIX))
  .map((f) => load(f.slice(PREFIX.length, -".json".length)));

describe("fitting one phase", () => {
  it("recovers a scale and a fixed cost when the roofline times span enough", () => {
    const obs = [0.5, 1, 2, 4, 8].map((x) => ({ roofS: x, measS: 1.05 * x + 0.2 }));
    const f = fitPhase(obs)!;
    expect(f.form).toBe("scale and offset");
    expect(f.alpha).toBeCloseTo(1.05, 6);
    expect(f.tau).toBeCloseTo(0.2, 6);
  });

  it("fits a scale alone on runs of nearly equal length (decode)", () => {
    const obs = [0.078, 0.079, 0.0795].map((x, i) => ({ roofS: x, measS: x * (1.02 + 0.01 * i) }));
    const f = fitPhase(obs)!;
    expect(f.form).toBe("scale");
    expect(f.tau).toBe(0);
    expect(f.alpha).toBeGreaterThan(1.01);
    expect(f.alpha).toBeLessThan(1.05);
  });
});

describe("calibration from the recorded Llama 3 runs", () => {
  const cal = calibrate(RECORDED, profile);

  it("recomputes every run's pure prediction with the profile", () => {
    expect(cal.runs.length).toBe(RECORDED.length);
    expect(cal.runs.length).toBeGreaterThanOrEqual(16);
    expect(cal.skipped).toHaveLength(0);
    expect(cal.models).toEqual(["llama3:latest"]);
  });

  it("finds that prefill falls short of the roofline by a scale, not a fixed cost", () => {
    const p = cal.prefill!;
    // Warm runs from 42 to 1,652 tokens span far more than 2x, so τ was free to be fitted, and came out 0.
    expect(p.fit.form).toBe("scale");
    expect(p.fit.alpha).toBeGreaterThan(1);
    expect(p.fit.alpha).toBeLessThan(1.15);
    // Every run is graded by a fit that never saw it.
    expect(p.rows.every((r) => r.calS !== null)).toBe(true);
    expect(p.calMedianAbs!).toBeLessThan(p.pureMedianAbs);
    expect(p.calMedianAbs!).toBeLessThan(0.04);
  });

  it("corrects decode for a profile measured in a different state of the PC", () => {
    const d = cal.decode!;
    expect(d.fit.form).toBe("scale");
    expect(d.calMedianAbs!).toBeLessThan(d.pureMedianAbs);
    expect(d.calMedianAbs!).toBeLessThan(0.06);
  });

  it("reports the cold-start penalty against the warm fit", () => {
    expect(cal.coldStart.runs).toBe(4);
    expect(cal.coldStart.medianExtra!).toBeGreaterThan(0.05);
    expect(cal.coldStart.medianExtra!).toBeLessThan(0.3);
    expect(cal.runs.filter((r) => r.coldStart).every((r) => r.prefill === null && r.prefillExcluded?.includes("first prompt"))).toBe(true);
  });

  it("predicts a run from the others exactly as its leave-one-out row", () => {
    const run = cal.runs.find((r) => r.id === "p512")!;
    const c = calibratedPrediction(cal, { prefillS: run.prefill!.roofS, decodeS: run.decode.roofS }, "p512")!;
    expect(c.prefillS).toBeCloseTo(cal.prefill!.rows.find((r) => r.id === "p512")!.calS!, 9);
    expect(c.prefillRuns).toBe(cal.prefill!.rows.length - 1);
    // Without exclusion, a new run gets the fit on every saved run.
    const all = calibratedPrediction(cal, { prefillS: run.prefill!.roofS, decodeS: run.decode.roofS })!;
    expect(all.prefillS).toBeCloseTo(applyFit(cal.prefill!.fit, run.prefill!.roofS), 9);
  });
});

describe("decode attention at long context", () => {
  // Three runs back to back, so the PC's state is shared: 120, 1,652 and 120 prompt tokens.
  const [short1, long, short2] = ["bracket1-128", "bracket2-2048", "bracket3-128"].map(load);
  const ratio = (c: DeviceProfile["ceilings"]) => {
    const s = predictRun(short1!.result, short1!.facts!, c);
    const l = predictRun(long!.result, long!.facts!, c);
    if ("error" in s || "error" in l) throw new Error("prediction failed");
    return l.decode.predicted / s.decode.predicted;
  };
  const measured = long!.result.engine.decodeTps / ((short1!.result.engine.decodeTps + short2!.result.engine.decodeTps) / 2);

  it("slows decode as much as the measured runs once llama.cpp's attention loop is timed", () => {
    expect(measured).toBeLessThan(0.9);
    // Timed as an f16 dot product, attention barely slows decode; as llama.cpp's loop, with its memory
    // time added, the predicted slowdown lands near the measured one.
    expect(Math.abs(ratio({ ...profile.ceilings, attnF16: undefined }) - measured)).toBeGreaterThan(0.05);
    expect(Math.abs(ratio(profile.ceilings) - measured)).toBeLessThan(0.04);
  });
});

describe("data quality", () => {
  it("leaves out a prefill answered from Ollama's prompt cache, but keeps its decode", () => {
    // A run from before the run tag: 110 prompt tokens "evaluated" in 101 ms.
    const warm = load("warm");
    const cached: SavedSession = { ...warm, id: "cached", result: { ...warm.result, engine: { ...warm.result.engine, promptMs: 101, prefillTps: 1089 } } };
    const before = calibrate(RECORDED, profile);
    const cal = calibrate([...RECORDED, cached], profile);
    const run = cal.runs.find((r) => r.id === "cached")!;
    expect(run.prefill).toBeNull();
    expect(run.prefillExcluded).toMatch(/cache/);
    expect(cal.prefill!.rows).toHaveLength(before.prefill!.rows.length);
    expect(cal.decode!.rows).toHaveLength(before.decode!.rows.length + 1);
  });

  it("needs three runs per phase", () => {
    const cal = calibrate([load("warm"), load("p128")], profile);
    expect(cal.prefill).toBeNull();
    expect(cal.decode).toBeNull();
    expect(calibratedPrediction(cal, { prefillS: 1, decodeS: 0.08 })).toBeNull();
  });

  it("skips sessions without a tensor table or with GPU placement, saying why", () => {
    const gpu = load("warm");
    const cal = calibrate(
      [
        { ...load("cold"), id: "nofacts", facts: null },
        { ...gpu, id: "gpu", result: { ...gpu.result, loaded: [{ name: gpu.result.model, sizeBytes: 100, sizeVramBytes: 100 }] } },
      ],
      profile,
    );
    expect(cal.runs).toHaveLength(0);
    expect(cal.skipped.map((s) => s.reason).join(" ")).toMatch(/tensor table.*GPU|GPU.*tensor table/s);
  });
});
