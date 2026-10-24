import type { VerifiedRun } from "../../engine/types";
import { sig } from "../format";
import { useWidth } from "./useWidth";

/**
 * Predicted vs measured on log-log axes with the y = x line. Points above the line are
 * over-predictions (too slow), below are under-predictions. TTFT and time per token share the
 * same seconds axis. Text alternative: the runs table.
 */
export function PredVsMeas(props: { runs: VerifiedRun[] }) {
  // Square, drawn at its rendered width so text and marks keep their true size.
  const [box, W] = useWidth(300);
  const pts = props.runs.flatMap((r) => [
    { kind: "ttft" as const, meas: r.ttft.median, pred: r.predicted.ttftS, label: `${r.engineModelId} P=${r.promptTokens} TTFT` },
    { kind: "tpot" as const, meas: 1 / r.decodeTps.median, pred: 1 / r.predicted.decodeTps, label: `${r.engineModelId} P=${r.promptTokens} time/token` },
  ]);
  if (!pts.length) return null;
  const all = pts.flatMap((p) => [p.meas, p.pred]);
  const lo = 10 ** Math.floor(Math.log10(Math.min(...all)));
  const hi = 10 ** Math.ceil(Math.log10(Math.max(...all)));
  const M = 54;
  const s = (v: number) => M + ((Math.log10(v) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - M - 10);
  const ys = (v: number) => W - M - (s(v) - M);
  const decades: number[] = [];
  for (let d = Math.log10(lo); d <= Math.log10(hi) + 1e-9; d++) decades.push(10 ** d);
  const lbl = (v: number) => (v >= 1 ? `${v}s` : `${sig(v * 1e3)}ms`);
  return (
    <figure class="screen">
      <svg
        ref={box}
        class="chart"
        width={W}
        height={W}
        viewBox={`0 0 ${W} ${W}`}
        style={{ maxWidth: 460 }}
        role="img"
        aria-label={`Predicted versus measured for ${props.runs.length} runs; points on the diagonal are exact predictions.`}
      >
        {decades.map((d) => (
          <g>
            <line class="grid-major" x1={s(d)} x2={s(d)} y1={10} y2={W - M} />
            <line class="grid-major" x1={M} x2={W - 10} y1={ys(d)} y2={ys(d)} />
            <text x={s(d)} y={W - M + 14} text-anchor="middle">
              {lbl(d)}
            </text>
            <text x={M - 4} y={ys(d) + 4} text-anchor="end">
              {lbl(d)}
            </text>
          </g>
        ))}
        <line x1={s(lo)} y1={ys(lo)} x2={s(hi)} y2={ys(hi)} style={{ stroke: "var(--ink-3)", strokeDasharray: "4 3" }} />
        <text class="axis-title" x={(W + M) / 2} y={W - 6} text-anchor="middle">
          measured
        </text>
        <text class="axis-title" transform={`translate(9 ${(W - M) / 2}) rotate(-90)`} text-anchor="middle">
          predicted (pure)
        </text>
        {pts.map((p, i) => (
          <g class="pop" style={{ animationDelay: `${0.2 + Math.min(i, 20) * 0.05}s` }} tabIndex={0} role="img" aria-label={`${p.label}: predicted ${sig(p.pred * 1e3)} ms, measured ${sig(p.meas * 1e3)} ms`}>
            {p.kind === "ttft" ? (
              <rect x={s(p.meas) - 4} y={ys(p.pred) - 4} width={8} height={8} style={{ fill: "var(--comp)" }} />
            ) : (
              <rect x={s(p.meas) - 4} y={ys(p.pred) - 4} width={8} height={8} style={{ fill: "var(--mem)" }} />
            )}
            <title>{`${p.label}: predicted ${sig(p.pred * 1e3)} ms, measured ${sig(p.meas * 1e3)} ms`}</title>
          </g>
        ))}
      </svg>
      <figcaption class="legend">
        <span>
          <span class="sw" style={{ background: "var(--comp)", height: 8, width: 8 }} />
          TTFT
        </span>
        <span>
          <span class="sw" style={{ background: "var(--mem)", height: 8, width: 8 }} />
          time per decoded token
        </span>
        <span>dashed: prediction = measurement</span>
      </figcaption>
    </figure>
  );
}
