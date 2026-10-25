/**
 * How busy a component is, as the 0-to-1 load that drives its activity particles. These are
 * display scales, not measurements: each one is stated where the field is drawn. A missing
 * reading is 0, so a part without data stays calm rather than guessing.
 */
const clamp01 = (x: number) => (x > 0 ? (x < 1 ? x : 1) : 0);
const ok = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** A percentage: utilisation, memory in use. */
export function share(pct: number | null | undefined): number {
  return ok(pct) ? clamp01(pct / 100) : 0;
}

/** A transfer rate on a log scale, so kB/s and GB/s both register; `full` MB/s is the most intense. */
export function throughput(mbps: number | null | undefined, full: number): number {
  return ok(mbps) && mbps > 0 ? clamp01(Math.log10(1 + mbps) / Math.log10(1 + full)) : 0;
}

/** A temperature: 30 °C and below is calm, 100 °C is the most intense. */
export function heat(celsius: number | null | undefined): number {
  return ok(celsius) ? clamp01((celsius - 30) / 70) : 0;
}

/**
 * A reading against the range seen recently (lowest to highest, at least `span` apart): processor
 * power has no fixed full scale, and an idle desktop draws more than a busy laptop.
 */
export function withinRange(v: number | null | undefined, lo: number | null | undefined, hi: number | null | undefined, span: number): number {
  if (!ok(v)) return 0;
  const low = ok(lo) ? Math.min(lo, v) : v;
  const high = ok(hi) ? Math.max(hi, v) : v;
  return clamp01((v - low) / Math.max(span, high - low));
}

/** Full scales for the rates, in MB/s: a fast NVMe drive, and a gigabit link. */
export const DISK_FULL = 3000;
export const NET_FULL = 125;
/** Processor power: the smallest range that counts as the full scale, in watts. */
export const POWER_SPAN = 10;
