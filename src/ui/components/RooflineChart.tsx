import type { ComponentChildren } from "preact";
import { useId, useState } from "preact/hooks";
import { sig } from "../format";
import { useWidth } from "./useWidth";

export interface Roof {
  id: string;
  label: string;
  kind: "compute" | "memory";
  /** GFLOP/s for compute roofs, GB/s for memory slopes. */
  value: number;
  /** Ghost roofs are drawn dashed (reference, not the active ceiling). */
  ghost?: boolean;
}

export interface ChartPoint {
  id: string;
  label: string;
  /** Arithmetic intensity, FLOP/byte. */
  x: number;
  /** Attained or predicted GFLOP/s. */
  y: number;
  kind: "pred" | "meas";
  bound?: "compute" | "memory";
}

const M = { l: 46, r: 12, t: 12, b: 38 };

/** Decade tick label: 0.01, 0.1, 1, 10, 100, 1k, 10k, ... */
const fmtDec = (d: number) => {
  if (d < 0) return (10 ** d).toFixed(-d);
  if (d >= 6) return `${10 ** (d - 6)}M`;
  if (d >= 3) return `${10 ** (d - 3)}k`;
  return `${10 ** d}`;
};

function decadeRange(lo: number, hi: number): [number, number] {
  return [Math.floor(Math.log10(lo)), Math.ceil(Math.log10(hi))];
}

/** Remount key: a new value replays the draw-in, an unchanged one keeps the drawn line. */
const roofKey = (r: Roof) => `${r.kind}-${r.id}-${r.value.toPrecision(3)}`;

/**
 * Log-log roofline on a display screen: decades are major gridlines, 2..9 are minor lines.
 * The active roof is min(compute roof, bandwidth x intensity) using the first non-ghost roof of each kind.
 * It draws itself in order (bandwidth slope, compute roof from the ridge, references, ridge, points);
 * points glide to new positions when the inputs change.
 */
export function RooflineChart(props: {
  roofs: Roof[];
  points?: ChartPoint[];
  title: string;
  /** Show the ridge point of the active roofs. */
  showRidge?: boolean;
  empty?: string;
  /** Shown inside the empty screen, under the message (e.g. a button). */
  emptyAction?: ComponentChildren;
  /** Small caption at the top of the screen. */
  caption?: string;
  /** A measurement is in progress: show the sweep and a live indicator. */
  live?: boolean;
}) {
  const { roofs } = props;
  const points = props.points ?? [];
  const titleId = useId();
  const [focus, setFocus] = useState<string | null>(null);
  // Drawn at its rendered width (text and marks at their true size); the plot keeps a 4:3-ish shape.
  const [box, W] = useWidth(360);
  const H = Math.round(Math.min(440, Math.max(230, W * 0.74)));
  const compute = roofs.filter((r) => r.kind === "compute" && r.value > 0);
  const memory = roofs.filter((r) => r.kind === "memory" && r.value > 0);
  const activeC = compute.find((r) => !r.ghost) ?? compute[0];
  const activeM = memory.find((r) => !r.ghost) ?? memory[0];
  const hasRoof = Boolean(activeC && activeM);
  const nothing = compute.length === 0 && memory.length === 0;

  // Axis ranges: wide enough for roofs and every point, in whole decades.
  const xs = [0.1, 1000, ...points.map((p) => p.x)].filter((v) => v > 0);
  const ridgeX = hasRoof ? activeC!.value / activeM!.value : 10;
  const yHiRaw = Math.max(...compute.map((r) => r.value), ...points.map((p) => p.y), 100);
  const yLoRaw = Math.min(...memory.map((r) => r.value * 0.1), ...points.map((p) => p.y).filter((v) => v > 0), yHiRaw / 1000);
  const [x0, x1] = decadeRange(Math.min(...xs), Math.max(...xs));
  const [y0, y1] = decadeRange(Math.max(yLoRaw, 1e-3), yHiRaw * 1.2);
  const pw = W - M.l - M.r;
  const ph = H - M.t - M.b;
  const sx = (x: number) => M.l + ((Math.log10(x) - x0) / (x1 - x0)) * pw;
  const sy = (y: number) => M.t + ph - ((Math.log10(y) - y0) / (y1 - y0)) * ph;
  const clipY = (y: number) => Math.min(Math.max(y, 10 ** y0), 10 ** y1);

  const grid: preact.JSX.Element[] = [];
  for (let d = x0; d <= x1; d++) {
    grid.push(<line class="grid-major" x1={sx(10 ** d)} x2={sx(10 ** d)} y1={M.t} y2={M.t + ph} />);
    if (d < x1)
      for (let k = 2; k < 10; k++) grid.push(<line class="grid-minor" x1={sx(k * 10 ** d)} x2={sx(k * 10 ** d)} y1={M.t} y2={M.t + ph} />);
  }
  for (let d = y0; d <= y1; d++) {
    grid.push(<line class="grid-major" x1={M.l} x2={M.l + pw} y1={sy(10 ** d)} y2={sy(10 ** d)} />);
    if (d < y1)
      for (let k = 2; k < 10; k++) grid.push(<line class="grid-minor" x1={M.l} x2={M.l + pw} y1={sy(k * 10 ** d)} y2={sy(k * 10 ** d)} />);
  }

  // Memory slope y = bw * x clipped to the box; draw only up to its compute roof for the active pair.
  const slope = (r: Roof, until?: number) => {
    const xa = 10 ** x0;
    const xb = Math.min(10 ** x1, until ?? Infinity);
    const pts: [number, number][] = [];
    const n = 24;
    for (let i = 0; i <= n; i++) {
      const x = xa * (xb / xa) ** (i / n);
      const y = r.value * x;
      if (y >= 10 ** y0 && y <= 10 ** y1) pts.push([sx(x), sy(y)]);
    }
    return pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  };
  const flat = (r: Roof, from?: number) => {
    const xa = Math.max(10 ** x0, from ?? 0);
    return `M${sx(xa).toFixed(1)} ${sy(clipY(r.value)).toFixed(1)} H${(M.l + pw).toFixed(1)}`;
  };

  const desc = hasRoof
    ? `Compute roof ${sig(activeC!.value)} GFLOP/s (${activeC!.label}); memory slope ${sig(activeM!.value)} GB/s (${activeM!.label}); ridge point ${sig(ridgeX)} FLOP per byte. ${points.length} plotted points.`
    : props.empty ?? "No ceilings yet.";
  const focused = points.find((p) => p.id === focus);
  // Which side of the ridge a point falls on says which ceiling limits it.
  const focusedBound = focused?.bound ?? (focused && hasRoof ? (focused.x < ridgeX ? "memory" : "compute") : undefined);

  return (
    <figure class="screen">
      {(props.caption || props.live) && (
        <div class="screen-caption">
          <span>{props.caption}</span>
          {props.live && (
            <span class="row" style={{ gap: 6 }}>
              <span class="led" data-state="live" aria-hidden="true" />
              measuring
            </span>
          )}
        </div>
      )}
      {(props.live || nothing) && <div class="sweep" aria-hidden="true" />}
      {nothing && !props.live && (
        <div class="screen-empty">
          <div>
            <p>{props.empty ?? "Measure this device to draw its roofline"}</p>
            {props.emptyAction}
          </div>
        </div>
      )}
      <svg ref={box} class="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-labelledby={titleId}>
        <title id={titleId}>{`${props.title}. ${desc}`}</title>
        <g aria-hidden="true" style={{ opacity: nothing ? 0.5 : 1, transition: "opacity 0.6s" }}>
          {grid}
        </g>
        <g aria-hidden="true">
          {Array.from({ length: x1 - x0 + 1 }, (_, i) => x0 + i).map((d) => (
            <text x={sx(10 ** d)} y={M.t + ph + 14} text-anchor="middle">
              {fmtDec(d)}
            </text>
          ))}
          {Array.from({ length: y1 - y0 + 1 }, (_, i) => y0 + i).map((d) => (
            <text x={M.l - 5} y={sy(10 ** d) + 4} text-anchor="end">
              {fmtDec(d)}
            </text>
          ))}
          <text class="axis-title" x={M.l + pw / 2} y={H - 4} text-anchor="middle">
            Arithmetic intensity (FLOP / byte)
          </text>
          <text class="axis-title" transform={`translate(11 ${M.t + ph / 2}) rotate(-90)`} text-anchor="middle">
            GFLOP/s
          </text>
        </g>
        <g aria-hidden="true">
          {/* references first, fading in once the active lines are drawn */}
          {memory
            .filter((r) => r.ghost)
            .map((r) => (
              <path key={roofKey(r)} class="roof-mem roof-ghost fade-in" style={{ animationDelay: "1s" }} d={slope(r)} />
            ))}
          {compute
            .filter((r) => r.ghost)
            .map((r) => (
              <path key={roofKey(r)} class="roof-comp roof-ghost fade-in" style={{ animationDelay: "1s" }} d={flat(r)} />
            ))}
          {memory
            .filter((r) => !r.ghost)
            .map((r) => (
              <path key={roofKey(r)} class="roof-mem draw" pathLength={1} d={slope(r, r === activeM && activeC ? ridgeX : undefined)} />
            ))}
          {compute
            .filter((r) => !r.ghost)
            .map((r) => (
              <path
                key={roofKey(r)}
                class="roof-comp draw"
                pathLength={1}
                style={{ animationDelay: activeM ? "0.55s" : "0s" }}
                d={flat(r, r === activeC && activeM ? ridgeX : undefined)}
              />
            ))}
          {hasRoof && props.showRidge !== false && (
            <g key={`ridge-${ridgeX.toPrecision(3)}`}>
              <circle class="ridge-ping" cx={sx(ridgeX)} cy={sy(activeC!.value)} r={5} style={{ animationDelay: "1.15s" }} />
              <circle class="ridge pop" cx={sx(ridgeX)} cy={sy(activeC!.value)} r={4.5} style={{ animationDelay: "1.05s" }} />
              <text class="pt-label fade-in" style={{ animationDelay: "1.2s" }} x={sx(ridgeX) + 7} y={sy(activeC!.value) + 15}>
                ridge {sig(ridgeX, 2)}
              </text>
            </g>
          )}
        </g>
        {points.map((p, i) => {
          const cx = sx(Math.min(Math.max(p.x, 10 ** x0), 10 ** x1));
          const cy = sy(clipY(p.y));
          return (
            <g
              key={p.id}
              class="pt"
              style={{ transform: `translate(${cx}px, ${cy}px)` }}
              tabIndex={0}
              role="img"
              aria-label={`${p.kind === "meas" ? "Measured" : "Predicted"} ${p.label}: ${sig(p.x)} FLOP per byte, ${sig(p.y)} GFLOP/s${p.bound ? `, ${p.bound}-bound` : ""}`}
              onFocus={() => setFocus(p.id)}
              onBlur={() => setFocus(null)}
              onClick={() => setFocus(focus === p.id ? null : p.id)}
              onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(p.id)}
              onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}
            >
              <g class="pop" style={{ animationDelay: `${1.2 + i * 0.06}s` }}>
                {p.kind === "meas" ? <rect class="pt-meas" x={-4.5} y={-4.5} width={9} height={9} transform="rotate(45)" /> : <circle class="pt-pred" r={4.5} />}
              </g>
              <circle r={14} fill="transparent" />
              {focus === p.id && <circle class="focus-ring" r={9} />}
            </g>
          );
        })}
        {focused && (
          <text class="pt-label pt-readout" x={M.l + 6} y={M.t + 14} aria-hidden="true">
            <tspan>{focused.label}</tspan>
            <tspan x={M.l + 6} dy={14}>
              {sig(focused.y)} GFLOP/s at {sig(focused.x)} FLOP/byte
            </tspan>
            {focusedBound && (
              <tspan x={M.l + 6} dy={14}>
                {focusedBound === "memory" ? "Limited by memory bandwidth" : "Limited by compute"}
              </tspan>
            )}
          </text>
        )}
      </svg>
      {!nothing && (
        <figcaption class="legend">
          {compute.map((r) => (
            <span>
              <span class="sw" style={{ background: "var(--comp)", color: "var(--comp)", opacity: r.ghost ? 0.55 : 1 }} />
              {r.label} {sig(r.value)} GFLOP/s
            </span>
          ))}
          {memory.map((r) => (
            <span>
              <span class="sw" style={{ background: "var(--mem)", color: "var(--mem)", opacity: r.ghost ? 0.55 : 1 }} />
              {r.label} {sig(r.value)} GB/s
            </span>
          ))}
          {points.some((p) => p.kind === "pred") && <span>○ predicted</span>}
          {points.some((p) => p.kind === "meas") && <span>◆ measured</span>}
        </figcaption>
      )}
    </figure>
  );
}
