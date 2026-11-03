/** Scales and lookups for the charts. Pure functions, unit-tested in test/unit/chart-axis.test.ts. */

/** A tidy upper bound for the y axis: 1, 2, 2.5 or 5 × 10^k at or above the maximum. */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= v) return m * e;
  return 10 * e;
}

/** Gridlines from 0 up to `max` at round steps, so an axis never reads 12.5, 37.5. */
export function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0];
  const e = 10 ** Math.floor(Math.log10(max));
  const m = max / e;
  const step = (m <= 1 ? 0.25 : m <= 2.5 ? 0.5 : m <= 5 ? 1 : 2.5) * e;
  const n = Math.floor(max / step + 1e-9);
  return Array.from({ length: n + 1 }, (_, i) => Number((i * step).toPrecision(6)));
}

/** An axis label: no trailing zeros, thousands compacted ("500k"). */
export function tickLabel(v: number): string {
  const n = Number(v.toPrecision(3));
  if (Math.abs(n) >= 1e6) return `${n / 1e6}M`;
  if (Math.abs(n) >= 1e3) return `${n / 1e3}k`;
  return String(n);
}

/** The point nearest `t` in a series sorted by time, or null when even that one is further than `within`. */
export function nearest(points: [number, number][], t: number, within = Infinity): [number, number] | null {
  if (!points.length) return null;
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]![0] < t) lo = mid + 1;
    else hi = mid;
  }
  const after = points[lo]!;
  const before = points[lo - 1];
  const p = before && t - before[0] < after[0] - t ? before : after;
  return Math.abs(p[0] - t) <= within ? p : null;
}
