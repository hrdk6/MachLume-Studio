import type { DeviceProfile } from "../bench/types";
import type { VerifiedRun } from "../engine/types";
import { applyCalibration, fitCalibration, leaveOneOut, MIN_RUNS_FOR_CALIBRATION, type CalibFit, type CalibObs, type LooResult } from "./calibrate";
import { DEFAULT_OVERHEAD, type OverheadModel } from "./predict";
import { modelById } from "./catalog";

/** Two observations per verified run: TTFT and per-token decode time, each against its roofline time. */
export function observations(runs: VerifiedRun[]): CalibObs[] {
  return runs.flatMap((r) => [
    { runId: r.id, kind: "ttft" as const, roofS: r.predicted.ttftRoofS, measS: r.ttft.median },
    { runId: r.id, kind: "tpot" as const, roofS: r.predicted.tpotRoofS, measS: 1 / r.decodeTps.median },
  ]);
}

export interface Calibration {
  fit: CalibFit;
  loo: LooResult[];
  runs: number;
  /** Median absolute leave-one-out error per kind. */
  looMedianAbs: { ttft: number | null; tpot: number | null };
}

/** Calibration is per device profile: the roofline times it was fitted on come from those ceilings. */
export function calibrationFor(profile: DeviceProfile | null, runs: VerifiedRun[]): Calibration | null {
  if (!profile) return null;
  const mine = runs.filter((r) => r.profileId === profile.id);
  if (mine.length < MIN_RUNS_FOR_CALIBRATION) return null;
  const obs = observations(mine);
  const fit = fitCalibration(obs);
  if (!fit) return null;
  const loo = leaveOneOut(obs);
  const med = (k: "ttft" | "tpot") => {
    const v = loo.filter((l) => l.kind === k && l.relErr !== null).map((l) => Math.abs(l.relErr!)).sort((a, b) => a - b);
    return v.length ? v[Math.floor((v.length - 1) / 2)]! : null;
  };
  return { fit, loo, runs: mine.length, looMedianAbs: { ttft: med("ttft"), tpot: med("tpot") } };
}

export function calibrated(c: Calibration, roofS: number): number {
  return applyCalibration(c.fit, roofS);
}

/** Dispatches per layer as counted by the Verify worker, averaged over runs (null if never counted). */
export function countedOverhead(runs: VerifiedRun[]): (OverheadModel & { runs: number }) | null {
  const withCounts = runs.filter((r) => r.dispatch && modelById(r.modelId));
  if (!withCounts.length) return null;
  const n = withCounts.length;
  const perLayer =
    withCounts.reduce((s, r) => s + (r.dispatch!.perDecodeToken.dispatches - DEFAULT_OVERHEAD.fixedDispatches) / modelById(r.modelId)!.layers, 0) / n;
  const waits = withCounts.reduce((s, r) => s + r.dispatch!.perDecodeToken.maps + r.dispatch!.perDecodeToken.syncs, 0) / n;
  return {
    dispatchesPerLayer: Math.max(1, perLayer),
    fixedDispatches: DEFAULT_OVERHEAD.fixedDispatches,
    syncsPerForward: Math.max(1, Math.round(waits)),
    runs: n,
  };
}
