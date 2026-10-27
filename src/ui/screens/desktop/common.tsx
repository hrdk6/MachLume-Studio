import type { ComponentChildren } from "preact";
import type { Catalog, HardwareInfo, MetricInfo, Sample } from "../../../desktop/native";
import { metricIndex, seriesOf } from "../../../desktop/telemetry";
import { cpuIdentity, gpuByLuid, gpuIdentity, npuByLuid, npuIdentity } from "../../../desktop/vendors";
import { sig } from "../../format";
import { niceMax } from "../../components/TimeSeries";
import { HardwareMark } from "../../icons/VendorLogo";

/** Phosphor trace colours for up to six series, in a fixed order. */
export const TRACE = ["var(--trace-mem)", "var(--trace-comp)", "var(--trace-meas)", "var(--trace-bad)", "var(--scr-ink-2)", "var(--trace-dim)"];

/** Workload phase colours, shared by every chart and legend. */
export const PHASE_COLOR: Record<string, string> = {
  baseline: "var(--trace-dim)",
  load: "var(--trace-meas)",
  prefill: "var(--trace-comp)",
  decode: "var(--trace-mem)",
  tail: "var(--trace-dim)",
};

export function metricsIn(catalog: Catalog | null, group: string): MetricInfo[] {
  return catalog ? catalog.metrics.filter((m) => m.group === group) : [];
}

export function metricById(catalog: Catalog | null, id: string): MetricInfo | undefined {
  return catalog?.metrics.find((m) => m.id === id);
}

/** Hardware GPUs (not the software rasterizer), keyed by the LUID used in metric ids. */
export function gpuLuids(catalog: Catalog | null): string[] {
  const out = new Set<string>();
  for (const m of catalog?.metrics ?? []) {
    const k = m.id.match(/^gpu\.(luid_[0-9a-f_x]+)\.util$/);
    if (k) out.add(k[1]!);
  }
  return [...out];
}

/** NPUs with live counters, keyed by the LUID used in metric ids. */
export function npuLuids(catalog: Catalog | null): string[] {
  const out: string[] = [];
  for (const m of catalog?.metrics ?? []) {
    const k = m.id.match(/^npu\.(luid_[0-9a-f_x]+)\.util$/);
    if (k) out.push(k[1]!);
  }
  return out;
}

/** A tiny line of the last minute of one metric. */
export function Spark(props: { samples: Sample[]; catalog: Catalog | null; id: string; color: string; max?: number; windowMs?: number }) {
  const i = metricIndex(props.catalog, props.id);
  const pts = seriesOf(props.samples, i);
  if (pts.length < 2) return <svg class="spark" aria-hidden="true" />;
  const end = pts.at(-1)![0];
  const win = props.windowMs ?? 60_000;
  const recent = pts.filter(([t]) => t >= end - win);
  const max = props.max ?? niceMax(Math.max(...recent.map((p) => p[1]), 0) * 1.05);
  const d = recent.map(([t, v], k) => `${k ? "L" : "M"}${(((t - (end - win)) / win) * 100).toFixed(2)} ${(30 - (Math.min(v, max) / max) * 28).toFixed(2)}`).join(" ");
  return (
    <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
      <path d={d} stroke={props.color} />
    </svg>
  );
}

/**
 * A live readout: label, value with unit, a sub-line and the last minute as a sparkline. `icon` is
 * the part's mark (its maker's logo or a glyph); `activity` its particle field, beside the value.
 */
export function Tile(props: {
  label: ComponentChildren;
  value: number | null;
  unit: string;
  digits?: number;
  sub?: ComponentChildren;
  spark?: ComponentChildren;
  title?: string;
  unavailable?: string;
  icon?: ComponentChildren;
  activity?: ComponentChildren;
  class?: string;
}) {
  return (
    <div class={`tile${props.activity ? " live" : ""}${props.class ? ` ${props.class}` : ""}`} title={props.title}>
      <span class="tile-label">
        {props.icon}
        <span>{props.label}</span>
      </span>
      {props.unavailable ? (
        <span class="tile-sub">{props.unavailable}</span>
      ) : (
        <span class="tile-value">
          {props.value === null ? "–" : sig(props.value, props.digits ?? 3)}
          <small>{props.unit}</small>
        </span>
      )}
      {props.sub && <span class="tile-sub">{props.sub}</span>}
      {props.activity}
      {props.spark}
    </div>
  );
}

/** Marks at the head of a part's section (Hardware): the maker's logo or the part's glyph, a little larger than in lists. */
export const BRAND = 24;

/** Badge heights, in pixels: beside a tile's label (about its two lines), and at the head of a part's section. */
export const BADGE = 40;
export const BADGE_HEAD = 60;

/**
 * The processor's mark: its maker's logo when CPUID or the brand string names one. With `badge`
 * (a height), the processor's own badge when its name gives the badge's family, tier and generation.
 */
export function CpuMark(props: { hw: HardwareInfo | null; size?: number; label?: boolean; badge?: number }) {
  return <HardwareMark kind="cpu" id={props.hw ? cpuIdentity(props.hw.cpu) : null} size={props.size} label={props.label} badge={props.badge} />;
}

/** A part named in running text, its mark before the name and glued to its first word. */
export function PartName(props: { mark: ComponentChildren; name: string }) {
  const [first, ...rest] = props.name.split(" ");
  return (
    <span class="part">
      <span class="part-lead">
        {props.mark}
        {first}
      </span>
      {rest.length > 0 && (
        <>
          {" "}
          <ModelName name={rest.join(" ")} />
        </>
      )}
    </span>
  );
}

/** A device's name whose model numbers ("i7-1165G7") never break across lines at their hyphen. */
export function ModelName(props: { name: string }) {
  return <>{props.name.split(/(\S+-\S+)/).map((p, i) => (i % 2 ? <span class="keep">{p}</span> : p))}</>;
}

/** A graphics adapter's mark, found by the LUID in its metric ids. */
export function GpuMark(props: { hw: HardwareInfo | null; luid: string | undefined; size?: number }) {
  const g = gpuByLuid(props.hw, props.luid);
  return <HardwareMark kind="gpu" id={g ? gpuIdentity(g) : null} size={props.size} />;
}

/** An NPU's mark, found by the LUID in its metric ids. */
export function NpuMark(props: { hw: HardwareInfo | null; luid: string | undefined; size?: number }) {
  const n = npuByLuid(props.hw, props.luid);
  return <HardwareMark kind="npu" id={n ? npuIdentity(n) : null} size={props.size} />;
}

/** The lowest and highest reading of a metric in the samples held (the last ten minutes at most). */
export function rangeOf(samples: Sample[], index: number): [number, number] | null {
  if (index < 0) return null;
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of samples) {
    const v = s.values[index];
    if (v === null || v === undefined) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo <= hi ? [lo, hi] : null;
}

/** Mean of a metric over [from, to] on the collector clock, or null. */
export function meanOver(samples: Sample[], index: number, from: number, to: number): number | null {
  if (index < 0) return null;
  let s = 0;
  let n = 0;
  for (const x of samples) {
    if (x.tMs < from || x.tMs > to) continue;
    const v = x.values[index];
    if (v === null || v === undefined) continue;
    s += v;
    n++;
  }
  return n ? s / n : null;
}

export function maxOver(samples: Sample[], index: number, from: number, to: number): number | null {
  if (index < 0) return null;
  let m: number | null = null;
  for (const x of samples) {
    if (x.tMs < from || x.tMs > to) continue;
    const v = x.values[index];
    if (v === null || v === undefined) continue;
    m = m === null ? v : Math.max(m, v);
  }
  return m;
}
