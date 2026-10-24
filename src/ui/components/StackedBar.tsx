import { dur } from "../format";
import { useWidth } from "./useWidth";

export interface Segment {
  label: string;
  value: number;
  kind: "memory" | "compute" | "overhead";
  /** Overrides the colour implied by kind (used for measured kernel categories). */
  color?: string;
}

const FILL: Record<Segment["kind"], string> = {
  memory: "var(--mem)",
  compute: "var(--comp)",
  overhead: "var(--ink-3)",
};

/**
 * Horizontal stacked bar of where time goes. Colour encodes the bound (teal = memory,
 * amber = compute, grey = launch/sync overhead); segments are separated by gaps so adjacent
 * same-colour segments stay distinguishable. Text alternative: the op table next to it.
 */
export function StackedBar(props: { title: string; segments: Segment[]; scaleTo?: number }) {
  const sum = props.segments.reduce((s, x) => s + x.value, 0);
  const total = Math.max(sum, props.scaleTo ?? 0);
  // Drawn at its rendered width, so the labels keep their true size however wide the bar is.
  const [box, W] = useWidth(340);
  const H = 58;
  const segs = props.segments.filter((s) => s.value > 0);
  let x = 0;
  const gap = 2;
  return (
    <figure style={{ margin: "6px 0 10px" }}>
      <svg ref={box} class="chart bar-chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${props.title}: total ${dur(sum)}. ${segs.map((s) => `${s.label} ${dur(s.value)}`).join(", ")}.`}>
        <text x="0" y="12" class="bar-label">
          {props.title}: {dur(sum)}
        </text>
        {segs.map((s, i) => {
          const w = Math.max(0.5, (s.value / total) * W - gap);
          const r = (
            <rect class="bar-grow" x={x} y={20} width={w} height={18} style={{ fill: s.color ?? FILL[s.kind], animationDelay: `${0.15 + i * 0.09}s` }}>
              <title>{`${s.label}: ${dur(s.value)} (${((s.value / sum) * 100).toFixed(0)}%)`}</title>
            </rect>
          );
          const labelX = x;
          x += w + gap;
          return (
            <g>
              {r}
              {(s.value / total) * W > 64 && (
                <text x={labelX} y={53} class="bar-label" style={{ fontSize: "10.5px" }}>
                  {s.label.split(" ")[0]!.replace(/[,:;]+$/, "")} {((s.value / sum) * 100).toFixed(0)}%
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
