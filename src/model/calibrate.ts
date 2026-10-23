/**
 * Calibrated prediction with exactly two fitted parameters. docs/MODEL.md §7.
 * (C1) t_cal = α · t_roof + τ
 *   α: efficiency factor (1/α = fraction of the measured ceilings the engine reaches)
 *   τ: fixed overhead per forward pass (per decoded token, or once for the prefill)
 * Fitted by weighted least squares on relative error (weights 1/t_meas²) over every verified run's
 * TTFT and per-token decode time. Evaluated with leave-one-run-out so a run is never graded by a
 * fit that saw it.
 */

export interface CalibObs {
  runId: string;
  kind: "ttft" | "tpot";
  /** Pure roofline time without the overhead term (seconds). */
  roofS: number;
  /** Measured time (seconds). */
  measS: number;
}

export interface CalibFit {
  alpha: number;
  tau: number;
  n: number;
}

/** Minimum number of verified runs before a calibrated prediction is shown. */
export const MIN_RUNS_FOR_CALIBRATION = 3;

export function fitCalibration(obs: CalibObs[]): CalibFit | null {
  if (obs.length < 2) return null;
  let sxx = 0;
  let sx = 0;
  let sw = 0;
  let sxy = 0;
  let sy = 0;
  for (const o of obs) {
    const w = 1 / (o.measS * o.measS);
    sxx += w * o.roofS * o.roofS;
    sx += w * o.roofS;
    sw += w;
    sxy += w * o.roofS * o.measS;
    sy += w * o.measS;
  }
  const det = sxx * sw - sx * sx;
  if (Math.abs(det) < 1e-12 * sxx * sw) return null; // all roof times equal: α and τ not identifiable
  let alpha = (sxy * sw - sx * sy) / det;
  let tau = (sxx * sy - sx * sxy) / det;
  // Physical constraints: α > 0, τ >= 0. Refit one parameter if violated.
  if (tau < 0) {
    tau = 0;
    alpha = sxy / sxx;
  }
  if (alpha <= 0) {
    alpha = 0;
    tau = sy / sw;
  }
  return { alpha, tau, n: obs.length };
}

export function applyCalibration(fit: CalibFit, roofS: number): number {
  return fit.alpha * roofS + fit.tau;
}

export interface LooResult extends CalibObs {
  predS: number | null;
  relErr: number | null;
}

/** Leave-one-run-out: predict each run's observations from a fit on all other runs. */
export function leaveOneOut(obs: CalibObs[]): LooResult[] {
  const runs = [...new Set(obs.map((o) => o.runId))];
  return obs.map((o) => {
    const fit = runs.length > 1 ? fitCalibration(obs.filter((x) => x.runId !== o.runId)) : null;
    const predS = fit ? applyCalibration(fit, o.roofS) : null;
    return { ...o, predS, relErr: predS === null ? null : (predS - o.measS) / o.measS };
  });
}
