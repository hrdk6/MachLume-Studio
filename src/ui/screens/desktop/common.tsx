import type { ComponentChildren } from "preact";
import type { Catalog, MetricInfo, Sample } from "../../../desktop/native";
import { metricIndex, seriesOf } from "../../../desktop/telemetry";
import { sig } from "../../format";
import { niceMax } from "../../components/axis";
import { Glyph, type GlyphName } from "../../icons/Glyph";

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

/**
 * The last minute of one metric: a line over a flat fill, standing on a baseline so its height reads as
 * a level, with the minute's peak underneath to give the line a scale.
 */
export function Spark(props: { samples: Sample[]; catalog: Catalog | null; id: string; color: string; max?: number; windowMs?: number }) {
  const i = metricIndex(props.catalog, props.id);
  const pts = seriesOf(props.samples, i);
  if (pts.length < 2) return <svg class="spark" aria-hidden="true" />;
  const end = pts.at(-1)![0];
  const win = props.windowMs ?? 60_000;
  const recent = pts.filter(([t]) => t >= end - win);
  const peak = Math.max(...recent.map((p) => p[1]), 0);
  const max = props.max ?? niceMax(peak * 1.05);
  const x = (t: number) => (((t - (end - win)) / win) * 100).toFixed(2);
  const d = recent.map(([t, v], k) => `${k ? "L" : "M"}${x(t)} ${(30 - (Math.min(v, max) / max) * 28).toFixed(2)}`).join(" ");
  return (
    <>
      <svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
        <path class="spark-area" d={`${d} L${x(end)} 32 L${x(recent[0]![0])} 32 Z`} fill={props.color} />
        <path class="spark-line" d={d} stroke={props.color} />
      </svg>
      <span class="spark-peak" title="The highest reading in the last minute">
        peak {sig(peak, 3)} {props.catalog?.metrics[i]?.unit}
      </span>
    </>
  );
}

/** A live readout: label with the part's icon, value with unit, a sub-line and the last minute as a sparkline. */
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
  class?: string;
}) {
  return (
    <div class={`tile${props.class ? ` ${props.class}` : ""}`} title={props.title}>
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
      {props.spark}
    </div>
  );
}

/** Icons at the head of a part's section (Hardware), a little larger than in lists. */
export const HEAD_ICON = 24;

/** A part named in running text, its icon before the name and glued to its first word. */
export function PartName(props: { glyph: GlyphName; name: string }) {
  const [first, ...rest] = props.name.split(" ");
  return (
    <span class="part">
      <span class="part-lead">
        <Glyph name={props.glyph} size={18} />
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
