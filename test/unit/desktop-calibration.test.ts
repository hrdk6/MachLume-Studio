import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceProfile } from "../../src/bench/types";
import { applyFit, calibrate, calibratedPrediction, fitPhase, type SavedSession } from "../../src/desktop/calibration";
import type { ModelFacts, ProfileResult } from "../../src/desktop/native";

/** The native profile measured in the app on the development PC (docs/evidence/desktop-native-cpu.json). */
const profile = JSON.parse(readFileSync("docs/evidence/desktop-native-cpu.json", "utf8")) as DeviceProfile;

const load = (name: string): SavedSession => {
  const s = JSON.parse(readFileSync(`docs/evidence/desktop-ollama-llama3-${name}.json`, "utf8")) as { label: string; result: ProfileResult; facts: ModelFacts };
  return { id: name, label: s.label, result: s.result, facts: s.facts };
};
const RECORDED = ["cold", "warm", "release", "p32", "p128", "p512"].map(load);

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
    expect(cal.runs).toHaveLength(6);
    expect(cal.skipped).toHaveLength(0);
    expect(cal.models).toEqual(["llama3:latest"]);
  });

  it("finds the fixed prefill cost and beats the pure prediction out of sample", () => {
    const p = cal.prefill!;
    expect(p.fit.form).toBe("scale and offset");
    expect(p.fit.tau).toBeGreaterThan(0.05);
    expect(p.fit.tau).toBeLessThan(0.4);
    // Every run is graded by a fit that never saw it.
    expect(p.rows.every((r) => r.calS !== null)).toBe(true);
    expect(p.calMedianAbs!).toBeLessThan(p.pureMedianAbs);
  });

  it("keeps decode close: a scale near 1", () => {
    const d = cal.decode!;
    expect(d.fit.form).toBe("scale");
    expect(Math.abs(d.fit.alpha - 1)).toBeLessThan(0.08);
    expect(d.calMedianAbs!).toBeLessThan(0.05);
  });

  it("predicts a run from the others exactly as its leave-one-out row", () => {
    const run = cal.runs.find((r) => r.id === "p512")!;
    const c = calibratedPrediction(cal, { prefillS: run.prefill!.roofS, decodeS: run.decode.roofS }, "p512")!;
    expect(c.prefillS).toBeCloseTo(cal.prefill!.rows.find((r) => r.id === "p512")!.calS!, 9);
    expect(c.prefillRuns).toBe(5);
    // Without exclusion, a new run gets the fit on every saved run.
    const all = calibratedPrediction(cal, { prefillS: run.prefill!.roofS, decodeS: run.decode.roofS })!;
    expect(all.prefillS).toBeCloseTo(applyFit(cal.prefill!.fit, run.prefill!.roofS), 9);
  });
});

describe("data quality", () => {
  it("leaves out a prefill answered from Ollama's prompt cache, but keeps its decode", () => {
    // A run from before the run tag: 110 prompt tokens "evaluated" in 101 ms.
    const warm = load("warm");
    const cached: SavedSession = { ...warm, id: "cached", result: { ...warm.result, engine: { ...warm.result.engine, promptMs: 101, prefillTps: 1089 } } };
    const cal = calibrate([...RECORDED, cached], profile);
    const run = cal.runs.find((r) => r.id === "cached")!;
    expect(run.prefill).toBeNull();
    expect(run.prefillExcluded).toMatch(/cache/);
    expect(cal.prefill!.rows).toHaveLength(6);
    expect(cal.decode!.rows).toHaveLength(7);
  });

  it("needs three runs per phase", () => {
    const cal = calibrate(RECORDED.slice(0, 2), profile);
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
