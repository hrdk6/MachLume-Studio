/** Number formatting with a fixed number of significant digits (instrument style). */
/** A data rate from MB/s, switching to KB/s below 1 MB/s so small rates stay readable. */
export function rate(mbPerS: number | null): string {
  if (mbPerS === null || !Number.isFinite(mbPerS)) return "–";
  if (mbPerS >= 1) return `${sig(mbPerS)} MB/s`;
  const kb = mbPerS * 1000;
  return kb < 0.1 ? "0 KB/s" : `${sig(kb)} KB/s`;
}

/** Watts, with near-zero readings shown as such rather than as 4-digit fractions. */
export function watts(w: number | null): string {
  if (w === null || !Number.isFinite(w)) return "–";
  return w < 0.1 ? "under 0.1 W" : `${sig(w)} W`;
}

export function sig(x: number, digits = 3): string {
  if (!Number.isFinite(x)) return "–";
  if (x === 0) return "0";
  const a = Math.abs(x);
  if (a >= 10 ** digits) return Math.round(x).toLocaleString("en-US");
  const d = Math.max(0, digits - 1 - Math.floor(Math.log10(a)));
  return x.toFixed(Math.min(d, 6));
}

export function bytes(b: number): string {
  if (!Number.isFinite(b)) return "–";
  const a = Math.abs(b);
  if (a >= 1e9) return `${sig(b / 1e9)} GB`;
  if (a >= 1e6) return `${sig(b / 1e6)} MB`;
  if (a >= 1e3) return `${sig(b / 1e3)} kB`;
  return `${Math.round(b)} B`;
}

/** Seconds -> readable duration. */
export function dur(s: number): string {
  if (!Number.isFinite(s)) return "–";
  if (s >= 1) return `${sig(s)} s`;
  if (s >= 1e-3) return `${sig(s * 1e3)} ms`;
  return `${sig(s * 1e6)} µs`;
}

export function pct(x: number, digits = 2): string {
  if (!Number.isFinite(x)) return "–";
  return `${x >= 0 ? "+" : ""}${sig(x * 100, digits)}%`;
}

/** Signed relative error (predicted - measured) / measured. */
export function relErr(pred: number, meas: number): number {
  return (pred - meas) / meas;
}

export function flops(f: number): string {
  if (f >= 1e12) return `${sig(f / 1e12)} TFLOP`;
  if (f >= 1e9) return `${sig(f / 1e9)} GFLOP`;
  if (f >= 1e6) return `${sig(f / 1e6)} MFLOP`;
  return `${sig(f)} FLOP`;
}

export function params(n: number): string {
  if (n >= 1e9) return `${sig(n / 1e9)} B`;
  return `${sig(n / 1e6)} M`;
}
