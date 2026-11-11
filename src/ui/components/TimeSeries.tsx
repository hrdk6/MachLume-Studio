import type { ComponentChildren } from "preact";
import { useEffect, useId } from "preact/hooks";
import { sig } from "../format";
import { nearest, niceMax, niceTicks, tickLabel } from "./axis";
import { getCursor, setCursor, useCursor } from "./timeCursor";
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

/** The cursor on one chart: a hairline at the sample's time, a mark on each trace, and the time on the axis. */
function Cursor(props: {
  series: Series[];
  x: (t: number) => number;
  y: (v: number) => number;
  top: number;
  bottom: number;
  right: number;
  startMs: number;
  endMs: number;
  within: number;
  /** Where the axis's time labels sit, as [from, to] in pixels. */
  labels: [number, number][];
  bands?: Band[];
  endLabel?: string;
}) {
  const t = useCursor();
  if (t === null || t < props.startMs || t > props.endMs) return null;
  const x = props.x(t);
  const phase = props.bands?.find((b) => t >= b.startMs && t <= b.endMs)?.label;
  const moment = props.endMs - t < 50 ? (props.endLabel ?? "now") : `−${((props.endMs - t) / 1000).toFixed(1)} s`;
  const label = phase ? `${phase}, ${moment}` : moment;
  // SVG text has no box of its own, and this redraws too often to measure: Archivo at this size averages 5.7px.
  const w = label.length * 5.7 + 12;
  const tagX = Math.min(Math.max(x - w / 2, 0), props.right - w);
  return (
    <g class="cursor" aria-hidden="true">
      <line class="cursor-line" x1={x} x2={x} y1={props.top} y2={props.bottom} />
      {props.series.map((s) => {
        const p = nearest(s.points, t, props.within);
        return p && <circle class="cursor-mark" cx={props.x(p[0])} cy={props.y(p[1])} r={3.75} fill={s.color} />;
      })}
      {/* A time label the tag would cut in half goes whole. */}
      {props.labels
        .filter(([from, to]) => from < tagX + w && to > tagX)
        .map(([from, to]) => (
          <rect class="cursor-clear" x={from} y={props.bottom + 2} width={to - from} height={16} />
        ))}
      <rect class="cursor-tag" x={tagX} y={props.bottom + 2} width={w} height={16} rx={8} />
      <text class="cursor-time" x={tagX + w / 2} y={props.bottom + 14} text-anchor="middle">
        {label}
      </text>
    </g>
  );
}

/** Each series with its latest value, or its value at the cursor while the cursor is on this chart. */
function Legend(props: { series: Series[]; unit: string; startMs: number; endMs: number; within: number }) {
  const t = useCursor();
  const at = t !== null && t >= props.startMs && t <= props.endMs ? t : null;
  return (
    <div class="legend ts-legend">
      {props.series.map((s) => {
        const value = at === null ? s.points.at(-1)?.[1] : nearest(s.points, at, props.within)?.[1];
        return (
          <span>
            <span class="sw" style={{ background: s.color, color: s.color }} />
            {s.label} <b class="num">{value === undefined ? "–" : `${sig(value, 3)} ${props.unit}`}</b>
          </span>
        );
      })}
    </div>
  );
}

/**
 * Time-series chart on a display screen. The x axis is time relative to `endMs` (seconds before now,
 * or before the end of a recording); optional bands mark workload phases on the same clock. Pointing
 * at it, or the arrow keys when it has focus, reads every chart on the screen at that moment.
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
  /**
   * Why this PC cannot supply the reading at all (the catalogue's reason, common.tsx `missingReason`): shown
   * instead of `empty` while there is no data, so the chart does not wait for data that never comes.
   */
  unavailable?: string;
  /** Label of the right edge: "now" for live charts, "end" for recordings. */
  endLabel?: string;
  /** The part the chart is about, as a glyph before the title. */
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
  const ticks = niceTicks(yMax);
  const secs = props.windowMs / 1000;
  const step = secs > 300 ? 60 : secs > 120 ? 30 : secs > 40 ? 10 : 5;
  const xticks: number[] = [];
  for (let s = 0; s <= secs; s += step) xticks.push(s);
  // The right-hand label ends at the axis's end; the others are centred on their tick.
  const xlabels = xticks.map((s): [number, number] => {
    const at = sx(props.endMs - s * 1000);
    return s === 0 ? [at - 26, at + 2] : [at - 20, at + 20];
  });
  const path = (pts: [number, number][]) => pts.map(([t, v], i) => `${i ? "L" : "M"}${sx(Math.max(t, startMs)).toFixed(1)} ${sy(v).toFixed(1)}`).join(" ");
  const summary = visible
    .map((s) => {
      const v = s.points.map((p) => p[1]);
      return v.length ? `${s.label}: latest ${sig(v.at(-1)!)} ${props.unit}, range ${sig(Math.min(...v))} to ${sig(Math.max(...v))}` : `${s.label}: no data`;
    })
    .join("; ");
  const empty = all.length === 0;
  // The cursor lands on samples, from the series that has the most of them; a gap in a series reads as no value.
  const track = visible.reduce<[number, number][]>((a, s) => (s.points.length > a.length ? s.points : a), []);
  const within = Math.max(2000, props.windowMs / 100);

  useEffect(() => () => setCursor(null), []);

  const onPoint = (e: PointerEvent) => {
    const r = (e.currentTarget as Element).getBoundingClientRect();
    setCursor(nearest(track, startMs + ((e.clientX - r.left - M.l) / pw) * props.windowMs)?.[0] ?? null);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") return setCursor(null);
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const now = getCursor();
    const i = now === null ? track.length : track.findIndex(([t]) => t >= now);
    setCursor(track[Math.max(0, Math.min(track.length - 1, i + (e.key === "ArrowLeft" ? -1 : 1)))]?.[0] ?? null);
  };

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
          {props.unavailable ? (
            <div style={{ maxWidth: "52ch" }}>
              <p>Not available on this PC</p>
              <small class="muted" style={{ display: "block" }}>
                {props.unavailable}
              </small>
            </div>
          ) : (
            <div>
              <p>{props.empty ?? "Waiting for data"}</p>
            </div>
          )}
        </div>
      )}
      <svg
        ref={box}
        class="chart"
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-labelledby={titleId}
        aria-keyshortcuts="ArrowLeft ArrowRight Escape"
        tabIndex={empty ? undefined : 0}
        onPointerMove={onPoint}
        onPointerLeave={() => setCursor(null)}
        onKeyDown={onKey}
        onBlur={() => setCursor(null)}
      >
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
                {tickLabel(v)}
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
        <Cursor series={visible} x={sx} y={sy} top={M.t} bottom={M.t + ph} right={W} startMs={startMs} endMs={props.endMs} within={within} labels={xlabels} bands={props.bands} endLabel={props.endLabel} />
      </svg>
      <Legend series={visible} unit={props.unit} startMs={startMs} endMs={props.endMs} within={within} />
    </figure>
  );
}
