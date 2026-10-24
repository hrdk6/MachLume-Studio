import type { DeviceProfile } from "../../bench/types";
import type { VerifiedRun } from "../../engine/types";
import { analyzeRun, type RunErrors } from "../../model/errors";
import type { Calibration } from "../../model/runs";
import { modelById } from "../../model/catalog";
import { QUANTS } from "../../model/quant";
import { dur, pct, sig } from "../format";
import { SourceTag, Why } from "./bits";
import { StackedBar, type Segment } from "./StackedBar";

function Err(props: { e: number | null }) {
  if (props.e === null || !Number.isFinite(props.e)) return <span class="faint">–</span>;
  return <span class={props.e > 0 ? "err-pos" : "err-neg"}>{pct(props.e)}</span>;
}

const VERDICT_CLASS = { supported: "bad", "not supported": "ok", "not enough evidence": "" } as const;

const CAT_COLOR: Record<string, string> = {
  matmul: "var(--mem)",
  attention: "var(--comp)",
  sampling: "var(--meas)",
};

/** Predicted vs measured decode-token time, side by side on one scale. */
function MeasuredBreakdown(props: { a: RunErrors }) {
  const d = props.a.decode;
  const predicted: Segment[] = [
    { label: "Roofline kernels", value: d.roofS, kind: "memory" },
    { label: "Launch + sync (assumed)", value: d.overheadAssumedS, kind: "overhead" },
  ];
  const measured: Segment[] = [];
  if (d.categories && d.gpuBusyS !== null && d.gpuWaitS !== null && d.cpuS !== null) {
    for (const c of d.categories) measured.push({ label: `GPU ${c.category}`, value: c.s, kind: "overhead", color: CAT_COLOR[c.category] ?? "var(--trace-dim)" });
    measured.push({ label: "Waiting, GPU idle", value: Math.max(0, d.gpuWaitS - d.gpuBusyS), kind: "overhead", color: "var(--bad)" });
    measured.push({ label: "CPU", value: d.cpuS, kind: "overhead", color: "var(--ink-2)" });
  } else if (d.gpuWaitS !== null && d.cpuS !== null) {
    measured.push({ label: "Waiting for the GPU", value: d.gpuWaitS, kind: "memory" });
    measured.push({ label: "CPU", value: d.cpuS, kind: "overhead", color: "var(--ink-2)" });
  } else if (d.overheadAssumedS === 0) {
    // CPU engine: llama.cpp reports totals only, so the measured bar is one segment.
    measured.push({ label: "Measured (llama.cpp timer)", value: d.measuredS, kind: "overhead", color: "var(--meas)" });
  } else return null;
  const scale = Math.max(d.measuredS, d.roofS + d.overheadAssumedS);
  return (
    <div style={{ marginTop: 10 }}>
      <div class="screen bars">
      <StackedBar title="Predicted time per decoded token" segments={predicted} scaleTo={scale} />
      <StackedBar title="Measured time per decoded token" segments={measured} scaleTo={scale} />
      <div class="legend">
        {d.categories ? (
          <>
            <span>
              <span class="sw" style={{ background: "var(--mem)" }} />
              matmul kernels
            </span>
            <span>
              <span class="sw" style={{ background: "var(--comp)" }} />
              attention
            </span>
            <span>
              <span class="sw" style={{ background: "var(--meas)" }} />
              sampling
            </span>
            <span>
              <span class="sw" style={{ background: "var(--trace-dim)" }} />
              small kernels
            </span>
            <span>
              <span class="sw" style={{ background: "var(--bad)" }} />
              waiting, GPU idle
            </span>
            <span>
              <span class="sw" style={{ background: "var(--ink-2)" }} />
              CPU
            </span>
          </>
        ) : d.gpuWaitS === null ? (
          <span>The CPU engine reports totals only; the analysis below compares the rate it reached with the measured ceilings.</span>
        ) : (
          <span>No kernel profile on this device (needs timestamp-query); waiting and CPU time are from call instrumentation.</span>
        )}
      </div>
      </div>
      {d.categories && (
        <div class="table-wrap" style={{ marginTop: 6 }}>
          <table>
            <caption>Measured GPU time per decoded token by kernel category, from a separate profiled generation (timestamp queries).</caption>
            <tbody>
              {d.categories.map((c) => (
                <tr>
                  <th scope="row" style={{ fontWeight: 500 }}>
                    {c.category}
                  </th>
                  <td>{dur(c.s)}</td>
                </tr>
              ))}
              <tr>
                <th scope="row">Waiting with the GPU idle</th>
                <td>{dur(Math.max(0, d.gpuWaitS! - d.gpuBusyS!))}</td>
              </tr>
              <tr>
                <th scope="row">CPU</th>
                <td>{dur(d.cpuS!)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One verified run: predicted (pure, calibrated) vs measured, then the error analysis. */
export function RunCard(props: { run: VerifiedRun; profile: DeviceProfile | null; allRuns: VerifiedRun[]; cal: Calibration | null; open?: boolean }) {
  const { run: r, profile } = props;
  const m = modelById(r.modelId);
  const a = analyzeRun(r, profile, props.allRuns);
  const loo = props.cal?.loo.filter((l) => l.runId === r.id) ?? [];
  const looTtft = loo.find((l) => l.kind === "ttft");
  const looTpot = loo.find((l) => l.kind === "tpot");
  const calTps = looTpot?.predS ? 1 / looTpot.predS : null;
  return (
    <section class="panel" aria-label={`Run ${r.engineModelId}, prompt ${r.promptTokens} tokens`}>
      <h3 style={{ marginBottom: 4 }}>
        {m?.name ?? r.modelId}, {QUANTS[r.quant].label}
      </h3>
      <p class="small muted">
        Prompt {r.promptTokens} tokens (bucket ≈{r.promptBucket}, counted by the engine incl. chat template), {r.genTokens} generated, greedy,{" "}
        {r.trials.length} measured trials after 1 warm-up. Model load {sig(r.loadS, 3)} s{r.fromCache ? " (from cache)" : " (incl. download)"}, never
        counted in TTFT. {new Date(r.createdAt).toLocaleString()}.
      </p>
      <div class="table-wrap">
        <table>
          <caption>Measured values are medians over the trials; the spread is min–max.</caption>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              <th scope="col">Measured</th>
              <th scope="col">
                Pure <span class="sr-only">prediction</span>
              </th>
              <th scope="col">Error</th>
              <th scope="col">Calibrated (LOO)</th>
              <th scope="col">Error</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">TTFT</th>
              <td>
                <b>{dur(r.ttft.median)}</b>
                <div class="small faint">
                  {dur(r.ttft.min)}–{dur(r.ttft.max)}
                </div>
              </td>
              <td>{dur(r.predicted.ttftS)}</td>
              <td>
                <Err e={a.ttftErr} />
              </td>
              <td>{looTtft?.predS ? dur(looTtft.predS) : <span class="faint">needs 3+ runs</span>}</td>
              <td>
                <Err e={looTtft?.relErr ?? null} />
              </td>
            </tr>
            <tr>
              <th scope="row">Decode</th>
              <td>
                <b>{sig(r.decodeTps.median)} tok/s</b>
                <div class="small faint">
                  {sig(r.decodeTps.min)}–{sig(r.decodeTps.max)}
                </div>
              </td>
              <td>{sig(r.predicted.decodeTps)} tok/s</td>
              <td>
                <Err e={a.decodeErr} />
              </td>
              <td>{calTps ? `${sig(calTps)} tok/s` : <span class="faint">needs 3+ runs</span>}</td>
              <td>
                <Err e={looTpot?.predS ? (calTps! - r.decodeTps.median) / r.decodeTps.median : null} />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="small" style={{ marginTop: 8 }}>
        <SourceTag kind="verified" /> Error = (predicted − measured) / measured. Positive TTFT error means the model expected it to take longer; positive
        decode error means the model expected more tokens per second.
      </p>
      <MeasuredBreakdown a={a} />
      <Why title="Why is the prediction off? (error analysis)" open={props.open}>
        <p class="small">
          Measured time per decoded token: <b>{dur(a.decode.measuredS)}</b>.{" "}
          {a.decode.gpuWaitS !== null && a.decode.cpuS !== null && (
            <>
              The engine spent {dur(a.decode.gpuWaitS)} of it waiting for the GPU and {dur(a.decode.cpuS)} on the CPU.{" "}
            </>
          )}
          The pure model expected {dur(a.decode.roofS)} of kernel time on the roofline plus {dur(a.decode.overheadAssumedS)} of launch and round-trip
          overhead{a.decode.overheadCountedS !== null && <> ({dur(a.decode.overheadCountedS)} with the calls actually counted)</>}.
        </p>
        <ul class="small" style={{ paddingLeft: 18 }}>
          {a.hypotheses.map((h) => (
            <li style={{ marginBottom: 8 }}>
              <b>{h.title}</b> ({h.phase}): <span class={`tag ${VERDICT_CLASS[h.verdict]}`}>{h.verdict}</span>
              <div>{h.evidence}</div>
            </li>
          ))}
        </ul>
        <p class="src">These are hypotheses tested against what was measured; "supported" means the evidence points that way, not proof.</p>
      </Why>
    </section>
  );
}
