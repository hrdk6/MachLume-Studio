import { useState } from "preact/hooks";
import { axisValue, BETTER_HIGH, type Axis, type Candidate } from "../../model/recommend";
import { QUANTS } from "../../model/quant";
import { sig } from "../format";
import { useWidth } from "./useWidth";

const AXIS_LABEL: Record<Axis, string> = {
  speed: "Decode speed (tok/s)",
  memory: "Memory (GB)",
  quality: "Quality score",
  ttft: "TTFT (s)",
};

/**
 * 2-D projection of the candidates. Both axes are logarithmic except quality. Filled points are on
 * the Pareto front for the two shown axes; hollow points pass the constraints but are dominated;
 * faint points fail a constraint. Points are focusable and announce their values.
 */
export function ParetoChart(props: { cands: Candidate[]; x: Axis; y: Axis; front: Set<string> }) {
  const [focus, setFocus] = useState<string | null>(null);
  // Drawn at its rendered width, so text and marks keep their true size.
  const [box, W] = useWidth(340);
  const pts = props.cands
    .map((c) => ({ c, x: axisValue(c, props.x), y: axisValue(c, props.y) }))
    .filter((p) => p.x !== null && p.y !== null && p.x > 0 && p.y > 0) as { c: Candidate; x: number; y: number }[];
  if (!pts.length) return <p class="small muted">No configurations have a value on both axes (quality is unknown for configurations without a published score).</p>;
  const H = Math.round(Math.min(420, Math.max(240, W * 0.72)));
  const M = { l: 46, r: 10, t: 10, b: 36 };
  const logX = props.x !== "quality";
  const logY = props.y !== "quality";
  const range = (vals: number[], log: boolean): [number, number] => {
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    if (log) return [10 ** Math.floor(Math.log10(lo)), 10 ** Math.ceil(Math.log10(hi))];
    const pad = (hi - lo || 1) * 0.1;
    return [Math.max(0, lo - pad), hi + pad];
  };
  const [x0, x1] = range(pts.map((p) => p.x), logX);
  const [y0, y1] = range(pts.map((p) => p.y), logY);
  const f = (v: number, a: number, b: number, log: boolean) => (log ? (Math.log10(v) - Math.log10(a)) / (Math.log10(b) - Math.log10(a)) : (v - a) / (b - a));
  const sx = (v: number) => M.l + f(v, x0, x1, logX) * (W - M.l - M.r);
  const sy = (v: number) => H - M.b - f(v, y0, y1, logY) * (H - M.t - M.b);
  const ticks = (a: number, b: number, log: boolean) => {
    if (log) {
      const t: number[] = [];
      for (let d = Math.log10(a); d <= Math.log10(b) + 1e-9; d++) t.push(10 ** d);
      return t;
    }
    return Array.from({ length: 5 }, (_, i) => a + ((b - a) * i) / 4);
  };
  const focused = pts.find((p) => p.c.key === focus);
  const better = (a: Axis) => (BETTER_HIGH[a] ? "higher is better" : "lower is better");
  return (
    <figure class="screen">
      <svg ref={box} class="chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Trade-off chart: ${AXIS_LABEL[props.x]} (${better(props.x)}) against ${AXIS_LABEL[props.y]} (${better(props.y)}); ${props.front.size} configurations on the frontier.`}>
        {ticks(x0, x1, logX).map((t) => (
          <g>
            <line class="grid-major" x1={sx(t)} x2={sx(t)} y1={M.t} y2={H - M.b} />
            <text x={sx(t)} y={H - M.b + 13} text-anchor="middle">
              {sig(t, 2)}
            </text>
          </g>
        ))}
        {ticks(y0, y1, logY).map((t) => (
          <g>
            <line class="grid-major" x1={M.l} x2={W - M.r} y1={sy(t)} y2={sy(t)} />
            <text x={M.l - 4} y={sy(t) + 4} text-anchor="end">
              {sig(t, 2)}
            </text>
          </g>
        ))}
        <text class="axis-title" x={(W + M.l) / 2} y={H - 4} text-anchor="middle">
          {AXIS_LABEL[props.x]}
        </text>
        <text class="axis-title" transform={`translate(11 ${(H - M.b) / 2}) rotate(-90)`} text-anchor="middle">
          {AXIS_LABEL[props.y]}
        </text>
        {pts.map((p, i) => {
          const onFront = props.front.has(p.c.key);
          const passes = p.c.rejects.length === 0;
          return (
            <g
              tabIndex={0}
              role="img"
              aria-label={`${p.c.model.name} ${QUANTS[p.c.quant].label}: ${AXIS_LABEL[props.x]} ${sig(p.x)}, ${AXIS_LABEL[props.y]} ${sig(p.y)}${onFront ? ", on the frontier" : ""}${passes ? "" : ", fails a constraint"}`}
              onFocus={() => setFocus(p.c.key)}
              onBlur={() => setFocus(null)}
              onClick={() => setFocus(focus === p.c.key ? null : p.c.key)}
              style={{ opacity: passes ? 1 : 0.3 }}
            >
              <circle
                class="pop"
                cx={sx(p.x)}
                cy={sy(p.y)}
                r={onFront ? 5 : 4}
                style={{
                  fill: onFront ? "var(--meas)" : "var(--panel)",
                  stroke: onFront ? "var(--meas)" : "var(--ink-2)",
                  strokeWidth: 1.5,
                  filter: onFront ? "drop-shadow(0 0 4px var(--meas))" : undefined,
                  animationDelay: `${0.1 + Math.min(i, 40) * 0.02}s`,
                }}
              />
              <circle cx={sx(p.x)} cy={sy(p.y)} r={12} fill="transparent" />
            </g>
          );
        })}
        {focused && (
          <text class="pt-label" x={M.l + 6} y={M.t + 12}>
            {focused.c.model.name}, {QUANTS[focused.c.quant].label}
          </text>
        )}
      </svg>
      <figcaption class="legend">
        <span>● on the frontier for these two axes</span>
        <span>○ meets constraints, dominated</span>
        <span style={{ opacity: 0.5 }}>○ fails a constraint</span>
      </figcaption>
    </figure>
  );
}
