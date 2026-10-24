import type { Ceilings, Stat } from "../../../bench/types";
import type { EngineConfig } from "../../../desktop/native";
import type { RunPrediction } from "../../../desktop/predict";
import { QUANTS } from "../../../model/quant";
import { RooflineChart, type ChartPoint } from "../../components/RooflineChart";
import { sig } from "../../format";
import { cpuRoofs } from "../../roofs";
import { Tile } from "./common";

/** The native profile a prediction was made with, frozen into the session. */
export interface PredictionSource {
  id: string;
  label: string;
  createdAt: string;
  ceilings: Ceilings;
  /** Spread of the prefill ceiling between benchmark samples, when measured. */
  gemmStat?: Stat;
}

const signed = (x: number) => `${x >= 0 ? "+" : "−"}${sig(Math.abs(x) * 100, 2)}%`;
const ms = (s: number) => (s >= 1 ? `${sig(s, 3)} s` : `${sig(s * 1e3, 3)} ms`);
const TOLERANCE = 0.15;

function agreement(p: RunPrediction): string {
  const off = [
    { name: "Prefill", err: -p.prefill.error },
    { name: "Decode", err: p.decode.error },
  ].filter((x) => Math.abs(x.err) > TOLERANCE);
  if (!off.length) return `Both phases land within ${TOLERANCE * 100}% of the roofline: the run went about as fast as this PC's measured ceilings allow.`;
  return (
    off.map((x) => `${x.name} ran ${sig(Math.abs(x.err) * 100, 2)}% ${x.err > 0 ? "slower" : "faster"} than predicted.`).join(" ") +
    " The observations show what else was happening during the run (memory pressure, clocks, other load); a ceiling measured under different conditions also shifts the prediction."
  );
}

export function PredictionPanel(props: { p: RunPrediction; source: PredictionSource; frozen: boolean }) {
  const { p, source } = props;
  const bits = QUANTS[p.quant].weightBits === 8 ? 8 : 4;
  const points: ChartPoint[] = [
    { id: "prefill-pred", label: `Prefill, predicted (${p.promptTokens} tokens)`, x: p.prefill.intensity, y: p.prefill.predictedGflops, kind: "pred", bound: "compute" },
    { id: "prefill-meas", label: "Prefill, this run", x: p.prefill.intensity, y: p.prefill.measuredGflops, kind: "meas" },
    { id: "decode-pred", label: "Decode, predicted", x: p.decode.intensity, y: p.decode.predictedGflops, kind: "pred", bound: "memory" },
    { id: "decode-meas", label: "Decode, this run", x: p.decode.intensity, y: p.decode.measuredGflops, kind: "meas" },
  ];
  const rows = p.decode.phase.ops.map((d, i) => ({ d, f: p.prefill.phase.ops[i]! }));
  const date = new Date(source.createdAt).toLocaleDateString();
  return (
    <section class="panel" aria-labelledby="pred-h">
      <h2 id="pred-h">Prediction vs this run</h2>
      <p class="small">
        Predicted from the model's tensor table, this PC's native CPU ceilings and llama.cpp's configuration. The run's own timings are not used; they
        are only compared at the end.
      </p>
      <div class="tiles">
        <Tile label="Prefill, predicted" value={p.prefill.predicted} unit="s" sub={<>measured {sig(p.prefill.measured, 3)} s, {signed(p.prefill.error)}</>} />
        <Tile label="Decode, predicted" value={p.decode.predicted} unit="tok/s" sub={<>measured {sig(p.decode.measured, 3)} tok/s, {signed(p.decode.error)}</>} />
        <Tile label="Read per token" value={p.decode.phase.bytes / 1e9} unit="GB" sub="weights, KV cache and activations" />
        <Tile label="Prefill work" value={p.prefill.phase.flops / 1e9} unit="GFLOP" sub={<>{p.promptTokens} prompt tokens</>} />
      </div>
      <p class="small" style={{ marginTop: 10 }}>
        {agreement(p)}
      </p>

      <div class="pred-roof">
        <RooflineChart title={`Roofline of this PC with the run's prefill and decode`} caption={source.label} roofs={cpuRoofs(source.ceilings, bits)} points={points} />
      </div>

      <div class="table-wrap">
        <table>
          <caption>Where the predicted time goes. Each operation takes the longer of its compute time and its memory time.</caption>
          <thead>
            <tr>
              <th scope="col">Operation</th>
              <th scope="col">Decode, per token</th>
              <th scope="col">Prefill, whole prompt</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ d, f }) => (
              <tr>
                <th scope="row" style={{ fontWeight: 500 }}>
                  {d.label}
                </th>
                <td>
                  {ms(d.timeS)} <span class="faint">{d.bound}</span>
                </td>
                <td>
                  {ms(f.timeS)} <span class="faint">{f.bound}</span>
                </td>
              </tr>
            ))}
            <tr>
              <th scope="row">Total</th>
              <td>{ms(p.decode.phase.totalS)}</td>
              <td>{ms(p.prefill.phase.totalS)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3 class="small muted" style={{ marginTop: 14 }}>
        What the prediction rests on
      </h3>
      <ul class="small">
        <li>
          Ceilings: {source.label}, measured {date}.
          {source.gemmStat && ` The prefill ceiling varied by ${sig(source.gemmStat.cv * 100, 2)}% (CV) between benchmark samples.`}
        </li>
        <li>Threads: {p.engine.threads}.</li>
        <li>4-bit weight repacking: {p.engine.repack}.</li>
        <li>
          Prefill micro-batch: {p.engine.ubatch}; decode is timed at the mean context, {p.promptTokens} + {p.genTokens}/2 tokens.
        </li>
        {p.assumptions.map((a) => (
          <li>{a}</li>
        ))}
      </ul>
      <p class="small faint">
        {props.frozen
          ? "Made when the run was recorded and saved with it, so later measurements do not change it."
          : "Computed now with the current native profile: this session was recorded before predictions were saved with sessions."}
      </p>
    </section>
  );
}

const BUILD: Record<string, string> = {
  alderlake: "AVX2 + AVX-VNNI",
  haswell: "AVX2",
  skylakex: "AVX-512",
  icelake: "AVX-512 + VNNI",
  sapphirerapids: "AVX-512 + AMX",
  sandybridge: "AVX",
};

/** How llama.cpp inside Ollama was configured, from Ollama's own log. */
export function EngineConfigPanel(props: { cfg: EngineConfig; matches: boolean }) {
  const c = props.cfg;
  const row = (k: string, v: string | null | undefined) =>
    v ? (
      <tr>
        <th scope="row" style={{ fontWeight: 500 }}>
          {k}
        </th>
        <td class="wrap">{v}</td>
      </tr>
    ) : null;
  return (
    <section class="panel" aria-labelledby="engine-h">
      <h2 id="engine-h">How Ollama ran the model</h2>
      <p class="small">
        From Ollama's own log, which llama.cpp writes when it loads a model{c.fromThisRun ? " (this run's load)" : " (an earlier load; this run reused the loaded model)"}.
        {!props.matches && " The log's latest load is a different model, so these lines do not describe this run."} Only these fields are read.
      </p>
      <div class="table-wrap">
        <table>
          <tbody>
            {row("CPU build of ggml", c.cpuBackend ? `${c.cpuBackend}${BUILD[c.cpuBackend] ? ` (${BUILD[c.cpuBackend]})` : ""}` : null)}
            {row("Threads", c.threads ? `${c.threads} for decode, ${c.threadsBatch ?? c.threads} for prefill, of ${c.hardwareThreads ?? "?"} logical processors` : null)}
            {row("Repacked weights", c.repackMib ? `${sig(c.repackMib / 1024, 3)} GiB in the CPU_REPACK buffer` : c.cpuBufferMib ? "none" : null)}
            {row("Other weights on the CPU", c.cpuBufferMib ? `${sig(c.cpuBufferMib / 1024, 3)} GiB` : null)}
            {row("Layers on the GPU", c.gpuLayers)}
            {row("Context", c.nCtx ? `${c.nCtx.toLocaleString("en-US")} tokens` : null)}
            {row("Micro-batch", c.nUbatch ? `${c.nUbatch} tokens (batch ${c.nBatch ?? "?"})` : null)}
            {row("Flash attention", c.flashAttn)}
            {row("Enabled in the build", c.features.length ? c.features.join(", ") : null)}
            {row("Integrated GPU", c.igpuDropped ? `not used: ${c.igpuDropped}` : null)}
          </tbody>
        </table>
      </div>
    </section>
  );
}
