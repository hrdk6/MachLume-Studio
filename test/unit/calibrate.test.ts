import { describe, expect, it } from "vitest";
import { applyCalibration, fitCalibration, leaveOneOut, type CalibObs } from "../../src/model/calibrate";

const synth = (alpha: number, tau: number): CalibObs[] =>
  [0.002, 0.004, 0.01, 0.05, 0.2, 0.4].map((roofS, i) => ({ runId: `r${i >> 1}`, kind: i % 2 ? "ttft" : "tpot", roofS, measS: alpha * roofS + tau }));

describe("two-parameter calibration", () => {
  it("recovers α and τ from exact data", () => {
    const fit = fitCalibration(synth(1.6, 0.003))!;
    expect(fit.alpha).toBeCloseTo(1.6, 9);
    expect(fit.tau).toBeCloseTo(0.003, 9);
    expect(applyCalibration(fit, 0.1)).toBeCloseTo(0.163, 9);
  });
  it("needs two distinct roof times", () => {
    expect(fitCalibration([{ runId: "a", kind: "tpot", roofS: 0.01, measS: 0.02 }])).toBeNull();
    expect(
      fitCalibration([
        { runId: "a", kind: "tpot", roofS: 0.01, measS: 0.02 },
        { runId: "b", kind: "tpot", roofS: 0.01, measS: 0.03 },
      ]),
    ).toBeNull();
  });
  it("never returns a negative overhead", () => {
    // Measured faster than the roofline at small times would imply τ < 0; clamp to τ = 0.
    const obs: CalibObs[] = [
      { runId: "a", kind: "tpot", roofS: 0.01, measS: 0.008 },
      { runId: "b", kind: "ttft", roofS: 0.1, measS: 0.15 },
    ];
    const fit = fitCalibration(obs)!;
    expect(fit.tau).toBe(0);
    expect(fit.alpha).toBeGreaterThan(0);
  });
  it("leave-one-run-out never grades a run with a fit that saw it", () => {
    const obs = synth(2, 0.001);
    obs[0] = { ...obs[0]!, measS: obs[0]!.measS * 3 }; // corrupt run r0's first observation
    const loo = leaveOneOut(obs);
    // r0 is predicted from r1 and r2 only, which are exact: its prediction is the true line, so the
    // corrupted point shows a large error instead of being absorbed into the fit.
    expect(Math.abs(loo[0]!.relErr!)).toBeGreaterThan(0.5);
    expect(Math.abs(loo[5]!.relErr!)).toBeLessThan(0.35);
  });
});
