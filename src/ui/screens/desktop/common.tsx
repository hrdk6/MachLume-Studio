import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { Catalog, MetricInfo, Sample } from "../../../desktop/native";
import { metricIndex, retryTelemetry, seriesOf } from "../../../desktop/telemetry";
import { sig } from "../../format";
import { niceMax } from "../../components/axis";
import { Notice } from "../../components/bits";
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

/**
 * Hardware GPUs (not the software rasterizer), keyed as metric ids key them: a LUID on Windows
 * ("luid_0x..._0x..."), a PCI address on Linux ("pci_0000_00_02_0"). The key is opaque here; metric ids
 * are split at dots, so a key never holds one.
 */
export function gpuKeys(catalog: Catalog | null): string[] {
  const out = new Set<string>();
  for (const m of catalog?.metrics ?? []) {
    const k = /^gpu\.([^.]+)\.util$/.exec(m.id);
    if (k) out.add(k[1]!);
  }
  return [...out];
}

/** NPUs with live counters, keyed as metric ids key them (see `gpuKeys`). */
export function npuKeys(catalog: Catalog | null): string[] {
  const out: string[] = [];
  for (const m of catalog?.metrics ?? []) {
    const k = /^npu\.([^.]+)\.util$/.exec(m.id);
    if (k) out.push(k[1]!);
  }
  return out;
}

/** What a GPU's utilisation measures, from its label: the busiest engine (Windows) or the driver's busy figure (Linux). */
const UTIL_SUFFIX = / (busiest engine|busy)$/;

/** A GPU's name, from the label of its utilisation metric ("Intel(R) Arc(TM) 130T GPU busiest engine", "... busy"). */
export function gpuNameOf(utilLabel: string | null | undefined): string {
  return (utilLabel ?? "").replace(UTIL_SUFFIX, "");
}

/** What the utilisation of that GPU is: "busiest engine" or "busy". */
export function utilWord(utilLabel: string | null | undefined): string {
  return UTIL_SUFFIX.exec(utilLabel ?? "")?.[1] ?? "busy";
}

/**
 * Why a reading is missing, from the catalogue's list of what this PC cannot measure: the entries
 * whose label starts with one of `labels`, or failing that the entries of `group`. Undefined while
 * any of `ids` is in the catalogue (its data is on the way) or before the catalogue is known; a plain
 * "Not reported on this PC." when it is absent with no reason given.
 */
export function missingReason(catalog: Catalog | null, ids: string[], labels: string[], group?: string): string | undefined {
  if (!catalog || ids.some((id) => catalog.metrics.some((m) => m.id === id))) return undefined;
  const byLabel = catalog.unavailable.filter((u) => labels.some((l) => u.label.toLowerCase().startsWith(l.toLowerCase())));
  const found = byLabel.length ? byLabel : group ? catalog.unavailable.filter((u) => u.group === group) : [];
  if (!found.length) return "Not reported on this PC.";
  if (found.length === 1) return found[0]!.reason;
  return found.map((u) => `${u.label}: ${u.reason}`).join(" ");
}

/** Telemetry or hardware discovery that failed, with the error and a way to ask again. */
export function TelemetryProblem(props: { error: string; title?: string }) {
  const [trying, setTrying] = useState(false);
  return (
    <Notice kind="bad" title={props.title ?? "Telemetry is not running"}>
      <p class="small">{props.error}</p>
      <button
        class="btn secondary small"
        type="button"
        disabled={trying}
        onClick={async () => {
          setTrying(true);
          await retryTelemetry().catch(() => undefined);
          setTrying(false);
        }}
      >
        {trying ? "Trying again…" : "Try again"}
      </button>
    </Notice>
  );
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
