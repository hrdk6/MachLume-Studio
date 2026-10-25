import type { ComponentChildren } from "preact";
import { useId } from "preact/hooks";
import { sig } from "../format";
import { useWidth } from "./useWidth";

export interface Series {
  label: string;
  /** [t in ms on the collector clock, value] */
  points: [number, number][];
  /** A CSS colour (normally a token such as "var(--trace-mem)"). */
  color: string;
  dashed?: boolean;
}

export interface Band {
  label: string;
  startMs: number;
  endMs: number;
  /** A CSS colour for the band's tint and label. */
  color: string;
}

const M = { l: 40, r: 10, t: 10, b: 22 };

/** A tidy upper bound for the y axis: 1, 2 or 5 × 10^k at or above the maximum. */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const e = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= v) return m * e;
  return 10 * e;
}

/**
 * Time-series chart on a display screen. The x axis is time relative to `endMs` (seconds before now,
 * or before the end of a recording); optional bands mark workload phases on the same clock.
 */
export function TimeSeries(props: {
  title: string;
  unit: string;
  series: Series[];
  /** Right edge of the time axis, on the collector clock (ms). */
  endMs: number;
  windowMs: number;
  /** Fixed y range; otherwise 0 to a tidy maximum of the data. */
  yMax?: number;
  height?: number;
  bands?: Band[];
  /** Small text at the top of the screen. */
  caption?: string;
  /** Shown instead of lines when there is no data. */
  empty?: string;
  /** Label of the right edge: "now" for live charts, "end" for recordings. */
  endLabel?: string;
  /** The part the chart is about: its maker's logo or a glyph, before the title. */
  icon?: ComponentChildren;
}) {
  const H = props.height ?? 150;
  const titleId = useId();
  const [box, W] = useWidth(480);
  const startMs = props.endMs - props.windowMs;
  const visible = props.series.map((s) => ({ ...s, points: s.points.filter(([t]) => t >= startMs - 1000 && t <= props.endMs) }));
  const all = visible.flatMap((s) => s.points.map((p) => p[1]));
  const yMax = props.yMax ?? niceMax(Math.max(...all, 0) * 1.05);
  const pw = W - M.l - M.r;
  const ph = H - M.t - M.b;
  const sx = (t: number) => M.l + ((t - startMs) / props.windowMs) * pw;
  const sy = (v: number) => M.t + ph - (Math.min(Math.max(v, 0), yMax) / yMax) * ph;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
  const secs = props.windowMs / 1000;
  const step = secs > 300 ? 60 : secs > 120 ? 30 : secs > 40 ? 10 : 5;
  const xticks: number[] = [];
  for (let s = 0; s <= secs; s += step) xticks.push(s);
  const path = (pts: [number, number][]) => pts.map(([t, v], i) => `${i ? "L" : "M"}${sx(Math.max(t, startMs)).toFixed(1)} ${sy(v).toFixed(1)}`).join(" ");
  const summary = visible
    .map((s) => {
      const v = s.points.map((p) => p[1]);
      return v.length ? `${s.label}: latest ${sig(v.at(-1)!)} ${props.unit}, range ${sig(Math.min(...v))} to ${sig(Math.max(...v))}` : `${s.label}: no data`;
    })
    .join("; ");
  const empty = all.length === 0;
  return (
    <figure class="screen ts">
      <div class="screen-caption">
        <span class="caption-title">
          {props.icon}
          <span>{props.title}</span>
        </span>
        {props.caption && <span>{props.caption}</span>}
      </div>
      {empty && (
        <div class="screen-empty">
          <div>
            <p>{props.empty ?? "Waiting for data"}</p>
          </div>
        </div>
      )}
      <svg ref={box} class="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={titleId}>
        <title id={titleId}>{`${props.title} (${props.unit}). ${summary}.`}</title>
        <g aria-hidden="true">
          {(props.bands ?? [])
            .filter((b) => b.endMs > startMs && b.startMs < props.endMs)
            .map((b) => {
              const x0 = sx(Math.max(b.startMs, startMs));
              const x1 = sx(Math.min(b.endMs, props.endMs));
              return (
                <g>
                  <rect x={x0} y={M.t} width={Math.max(1, x1 - x0)} height={ph} fill={b.color} opacity={0.12} />
                  <line x1={x0} x2={x0} y1={M.t} y2={M.t + ph} stroke={b.color} stroke-width={1} opacity={0.6} />
                  {x1 - x0 > 26 && (
                    <text x={x0 + 4} y={M.t + 11} class="band-label" fill={b.color}>
                      {b.label}
                    </text>
                  )}
                </g>
              );
            })}
          {ticks.map((v) => (
            <g>
              <line class="grid-major" x1={M.l} x2={M.l + pw} y1={sy(v)} y2={sy(v)} />
              <text x={M.l - 5} y={sy(v) + 4} text-anchor="end">
                {sig(v, 3)}
              </text>
            </g>
          ))}
          {xticks.map((s) => (
            <text x={sx(props.endMs - s * 1000)} y={H - 6} text-anchor={s === 0 ? "end" : "middle"}>
              {s === 0 ? (props.endLabel ?? "now") : `−${s}s`}
            </text>
          ))}
        </g>
        <g aria-hidden="true">
          {visible.map((s) =>
            s.points.length > 1 ? (
              s.dashed ? (
                <path class="trace" d={path(s.points)} stroke={s.color} stroke-dasharray="4 3" />
              ) : (
                // Drawn in once when the chart appears; live updates then extend it in place.
                <path class="trace draw" pathLength={1} d={path(s.points)} stroke={s.color} />
              )
            ) : null,
          )}
        </g>
      </svg>
      <div class="legend ts-legend">
        {visible.map((s) => {
          const last = s.points.at(-1)?.[1];
          return (
            <span>
              <span class="sw" style={{ background: s.color, color: s.color }} />
              {s.label} <b class="num">{last === undefined ? "–" : `${sig(last, 3)} ${props.unit}`}</b>
            </span>
          );
        })}
      </div>
    </figure>
  );
}
