import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { native, type HardwareInfo, type NpuBenchOutput, type NpuInfo, type NpuResult, type NpuRuntimes, type RuntimeCheck } from "../../../desktop/native";
import { benchFor, bestCompute, bestStreaming, detectedStage, executionStage, npuMetrics, npuNotFound, peaks, telemetryStage, type Lamp, type Peak, type Stage } from "../../../desktop/npu";
import { useOs } from "../../../desktop/platform";
import { latest, useTelemetry } from "../../../desktop/telemetry";
import { setState, useAppState } from "../../../state/store";
import { bytes, sig } from "../../format";
import { Literal, Notice } from "../../components/bits";
import { toast } from "../../components/Toasts";
import { adapterKeyLabel, prettyName } from "../../../desktop/vendors";
import { Glyph } from "../../icons/Glyph";
import { HEAD_ICON, Spark, Tile } from "./common";

/** The runtime checks load OpenVINO, so they run once per NPU per app session unless asked again. */
const checked = new Map<string, Promise<NpuRuntimes>>();

function useRuntimes(luid: string | null): { rt: NpuRuntimes | null; error: string | null; recheck: () => void } {
  const [rt, setRt] = useState<NpuRuntimes | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const key = luid ?? "";
    if (n > 0) checked.delete(key);
    let check = checked.get(key);
    if (!check) {
      check = native.npuRuntimes(luid ?? undefined);
      checked.set(key, check);
      // A failed check is not kept, so the next look tries again.
      check.catch(() => checked.delete(key));
    }
    let live = true;
    setRt(null);
    setError(null);
    check.then((r) => live && setRt(r)).catch((e) => live && setError(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [n, luid]);
  return { rt, error, recheck: () => setN((k) => k + 1) };
}

const CHECK_LAMP: Record<RuntimeCheck["status"], Lamp> = { ready: "ok", unavailable: "bad", "not-installed": "off", "not-supported": "off" };
const CHECK_WORD: Record<RuntimeCheck["status"], string> = { ready: "Ready", unavailable: "Not available", "not-installed": "Not installed", "not-supported": "Not supported" };

function StageHead(props: { stage: Stage }) {
  return (
    <header class="npu-stage-head">
      <span class="led" data-state={props.stage.lamp === "off" ? undefined : props.stage.lamp} aria-hidden="true" />
      <h3>{props.stage.title}</h3>
    </header>
  );
}

/** A metric's label without the device name, as a sentence: "Busy", "Shared memory in use". */
function short(label: string, name: string): string {
  const s = label.replace(name, "").trim() || label;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** GB readings as bytes, so a few kilobytes read as such rather than as 0.000008 GB. */
function reading(v: number, unit: string): string {
  return unit === "GB" ? bytes(v * 1e9) : `${sig(v, 3)} ${unit}`;
}

function hex(n: number): string {
  return n.toString(16).toUpperCase().padStart(4, "0");
}

function Detected(props: { n: NpuInfo }) {
  const { n } = props;
  const st = detectedStage(n);
  const rows: [string, string | null][] = [
    ["PCI ID", `${hex(n.vendorId)}:${hex(n.deviceId)}${n.subsystem ? `, subsystem ${n.subsystem}` : ""}${n.revision !== null ? `, revision ${n.revision}` : ""}`],
    ["Generation (from the PCI ID)", n.generation],
    ["Driver", [n.driver.provider, n.driver.version, n.driver.date].filter(Boolean).join(", ") || null],
    ["Driver package", [n.driver.inf, n.driver.service && `service ${n.driver.service}`].filter(Boolean).join(", ") || null],
    ["Adapter", n.luid ? adapterKeyLabel(n.luid) : null],
    ["Shared memory limit", n.sharedMemoryBytes ? bytes(n.sharedMemoryBytes) : null],
    ["Device path", n.instanceId],
  ];
  return (
    <li class="npu-stage">
      <StageHead stage={st} />
      <p class="small">{st.detail}</p>
      <ul class="npu-evidence small">
        {n.identifiedBy.map((e) => (
          <li>{e}</li>
        ))}
      </ul>
      <details class="why">
        <summary>Identifiers and driver</summary>
        <div class="body">
          <dl class="kv small">
            {rows
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <>
                  <dt>{k}</dt>
                  <dd class={k === "Device path" ? "src" : ""}>{v}</dd>
                </>
              ))}
          </dl>
          {n.dxAttributes.length > 0 && <p class="small muted">The driver declares to DXCore: {n.dxAttributes.join(", ")}. Declared is not the same as working: the runtime checks test it.</p>}
        </div>
      </details>
    </li>
  );
}

function Live(props: { n: NpuInfo }) {
  const t = useTelemetry();
  const st = telemetryStage(t.catalog, props.n);
  const { metrics, unavailable } = npuMetrics(t.catalog, props.n);
  return (
    <li class="npu-stage">
      <StageHead stage={st} />
      <p class="small">{st.detail}</p>
      {metrics.length > 0 && (
        <table class="avail-table small">
          <tbody>
            {metrics.map((m) => {
              const v = latest(t, m.id);
              return (
                <tr>
                  <th scope="row" class="wrap" style={{ fontWeight: 500 }} title={m.note ?? undefined}>
                    {short(m.label, props.n.name)}
                  </th>
                  <td class="num">{v === null ? "no value yet" : reading(v, m.unit)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {unavailable.length > 0 && (
        <details class="why">
          <summary>Not reported ({unavailable.length})</summary>
          <div class="body">
            <dl class="kv small">
              {unavailable.map((u) => (
                <>
                  <dt>{short(u.label, props.n.name)}</dt>
                  <dd>{u.reason}</dd>
                </>
              ))}
            </dl>
          </div>
        </details>
      )}
    </li>
  );
}

function Runs(props: { n: NpuInfo; rt: NpuRuntimes | null; rtError: string | null; bench: NpuBenchOutput | null; recheck: () => void; children?: ComponentChildren }) {
  const st = executionStage(props.rt, props.bench);
  return (
    <li class="npu-stage">
      <StageHead stage={st} />
      <p class="small">{st.detail}</p>
      {props.rtError && <p class="small npu-error">The runtime check failed: {props.rtError}</p>}
      {props.rt && (
        <ul class="npu-checks">
          {props.rt.checks.map((c) => (
            <li>
              <span class="led" data-state={CHECK_LAMP[c.status] === "off" ? undefined : CHECK_LAMP[c.status]} aria-hidden="true" />
              <div>
                <b>{c.label}</b> <span class="faint small">{CHECK_WORD[c.status]}</span>
                <p class="small muted">
                  <Literal text={c.detail} />
                </p>
                {c.facts.length > 0 && (
                  <ul class="npu-facts small">
                    {c.facts.map((f) => (
                      <li class={f.label === "Folder" ? "path" : ""}>
                        <span>{f.label}</span> {f.value}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {props.children}
      <button class="btn secondary small" type="button" onClick={props.recheck} disabled={!props.rt && !props.rtError}>
        Check the runtimes again
      </button>
    </li>
  );
}

function PeakBars(props: { list: Peak[]; streaming: NpuResult | null }) {
  const max = Math.max(...props.list.map((p) => p.tops), 1e-9);
  const fp16 = props.list.find((p) => p.kind === "runtime" && p.precision === "FP16");
  const measured = props.list.find((p) => p.kind === "measured");
  return (
    <figure class="screen npu-peaks">
      <figcaption class="screen-caption">
        <span>Throughput, tera-operations per second</span>
        <span>theoretical peaks against this PC</span>
      </figcaption>
      <dl class="peak-rows">
        {props.list.map((p) => (
          <div class={`peak-row ${p.kind}`}>
            <dt>
              <b>{p.label}</b> <span class="peak-prec">{p.precision}</span>
              <small>{p.source}</small>
            </dt>
            <dd>
              <span class="peak-track">
                <span class="peak-bar" style={{ width: `${Math.max(0.5, (p.tops / max) * 100).toFixed(2)}%` }} />
              </span>
              <span class="peak-val">{sig(p.tops, 3)}</span>
            </dd>
          </div>
        ))}
      </dl>
      <p class="peak-note">
        {measured && fp16
          ? `The measured matrix multiply reached ${sig((measured.tops / fp16.tops) * 100, 2)}% of OpenVINO's FP16 peak. `
          : measured
            ? ""
            : "Run the NPU benchmark to add this PC's measurement. "}
        Published and OpenVINO figures are theoretical maxima; INT8 needs a quantised model, while these workloads run in FP16.
        {props.streaming && ` One-token work streamed weights at ${sig(props.streaming.weightGbs!, 3)} GB/s, the NPU's memory ceiling for generation.`}
      </p>
    </figure>
  );
}

function Results(props: { bench: NpuBenchOutput }) {
  const b = props.bench;
  // Windows counts NPU time per process; Linux counts it for the device only, which this benchmark
  // dominates while it runs.
  const perProcess = useOs() !== "linux";
  return (
    <>
      {b.compilerNote && (
        <Notice kind="info" title="Compiled by OpenVINO, not by the driver">
          <p class="small">{b.compilerNote} Both compile for the same NPU, so the work still ran on it.</p>
        </Notice>
      )}
      <div class="table-wrap">
        <table class="npu-results">
          <thead>
            <tr>
              <th scope="col">Workload</th>
              <th scope="col">Latency</th>
              <th scope="col">Throughput</th>
              <th scope="col">Weights read</th>
              <th scope="col">NPU busy</th>
              <th scope="col">Output check</th>
            </tr>
          </thead>
          <tbody>
            {b.results.map((r) => (
              <tr class={r.status === "ok" ? "" : "faint"}>
                <th scope="row" class="wrap">
                  {r.label}
                  <div class="small faint">
                    {r.status === "ok" ? `on ${r.executedOn}, ${r.compiler === "plugin" ? "OpenVINO's compiler" : "the driver's compiler"}, ${r.inferences} inferences` : r.error}
                  </div>
                </th>
                <td class="num">{r.latency ? `${sig(r.latency.median, 3)} ms` : "–"}</td>
                <td class="num">{r.gops === null ? "–" : r.gops >= 1000 ? `${sig(r.gops / 1e3, 3)} TOPS` : `${sig(r.gops, 3)} GOPS`}</td>
                <td class="num">{r.weightGbs === null ? "–" : `${sig(r.weightGbs, 3)} GB/s`}</td>
                <td
                  class="num"
                  title={
                    perProcess
                      ? "NPU engine time Windows attributes to MachLume Studio, per inference, and its share of the timed wall time"
                      : "NPU engine time of every program (Linux does not count it per program), per inference, and its share of the timed wall time"
                  }
                >
                  {(perProcess ? r.ownBusyMs : r.npuBusyMs) === null ? "–" : `${sig((perProcess ? r.ownBusyMs : r.npuBusyMs)!, 3)} ms`}
                  {r.busyShare !== null && <div class="small faint">{sig(r.busyShare * 100, 2)}% of the time</div>}
                </td>
                <td class="num">{r.maxRelErr === null ? "–" : <span class={r.checkOk ? "tag ok" : "tag bad"}>{r.checkOk ? "matches" : "differs"}, {sig(r.maxRelErr * 100, 2)}%</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p class="small muted">
        Latency is wall time per inference, from this app through OpenVINO to the NPU and back.{" "}
        {perProcess
          ? "NPU busy is the engine time Windows counted for this app, so the gap between them is host overhead."
          : "NPU busy is the engine time the kernel driver counted for every program together, which this benchmark dominates while it runs; the gap between them is host overhead."} Each output is compared with the same computation on the CPU; FP16 rounding over thousands of terms gives errors of a few tenths of a percent.
      </p>
    </>
  );
}

function NpuCard(props: { n: NpuInfo }) {
  const { n } = props;
  const t = useTelemetry();
  const app = useAppState();
  const { rt, error, recheck } = useRuntimes(n.luid);
  const [run, setRun] = useState<{ fraction: number; label: string } | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const bench = benchFor(app.npuBench, n);
  const util = n.luid ? `npu.${n.luid}.util` : "";
  const shared = n.luid ? latest(t, `npu.${n.luid}.mem.shared`) : null;
  const busy = util ? latest(t, util) : null;
  const ready = rt?.checks.some((c) => c.id === "openvino" && c.status === "ready") ?? false;

  const start = async () => {
    setRunError(null);
    setRun({ fraction: 0, label: "Starting" });
    try {
      const out = await native.benchNpu({}, (e) => {
        if (e.kind === "progress") setRun({ fraction: e.fraction, label: e.label });
      });
      setState((s) => ({ ...s, npuBench: out }));
      const best = bestCompute(out);
      toast({
        title: out.verified ? "Ran on the NPU" : "NPU benchmark finished",
        body: best ? `${sig(best.gops! / 1e3, 3)} TOPS at best, ${out.results.filter((r) => r.status === "ok").length} of ${out.results.length} workloads verified.` : undefined,
        kind: out.verified ? "ok" : "warn",
        ms: 6000,
      });
    } catch (e) {
      setRunError(String((e as Error)?.message ?? e));
    } finally {
      setRun(null);
    }
  };

  return (
    <section class="panel npu" aria-labelledby={`npu-${n.deviceId}`}>
      <header class="hw-head">
        <div>
          <span class="hw-kind">
            <Glyph name="npu" size={HEAD_ICON} />
            {n.kind === "npu" ? "NPU" : "Compute accelerator"}
          </span>
          <h2 id={`npu-${n.deviceId}`}>{prettyName(n.name)}</h2>
          <p class="small muted">
            {n.kind === "npu" ? "Neural processing unit" : "Compute accelerator, not identified as an NPU"}
            {n.generation ? `, ${n.generation}` : ""}
            {n.driver.version ? `, driver ${n.driver.version}` : ""}
          </p>
        </div>
        {n.luid && (
          <Tile
            class="hw-now"
            title="NPU engine busy now, and the last minute"
            label="Busy now"
            value={busy}
            digits={2}
            unit="%"
            sub={shared === null ? undefined : `${bytes(shared * 1e9)} of shared memory in use`}
            spark={<Spark samples={t.samples} catalog={t.catalog} id={util} color="var(--meas)" max={100} />}
          />
        )}
      </header>

      <ol class="npu-chain">
        <Detected n={n} />
        <Live n={n} />
        <Runs n={n} rt={rt} rtError={error} bench={bench} recheck={recheck}>
          {n.kind === "npu" && (
            <div class="npu-run">
              <button class="btn small" type="button" onClick={() => void start()} disabled={!ready || run !== null}>
                {bench ? "Run the NPU benchmark again" : "Run the NPU benchmark"}
              </button>
              <span class="small faint">{ready ? "About 15 seconds: five workloads, each compiled, checked and timed." : "Needs OpenVINO (above)."}</span>
            </div>
          )}
        </Runs>
      </ol>

      {run && (
        <div class="stack" aria-live="polite">
          <div class="progress" role="progressbar" aria-label="NPU benchmark progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(run.fraction * 100)}>
            <span style={{ width: `${(run.fraction * 100).toFixed(1)}%` }} />
          </div>
          <p class="small muted">{run.label}</p>
        </div>
      )}
      {runError && (
        <Notice kind="bad" title="The NPU benchmark did not run">
          <p class="small">{runError}</p>
        </Notice>
      )}

      {n.kind === "npu" && <PeakBars list={peaks(n, rt, bench)} streaming={bestStreaming(bench)} />}
      {n.publishedPeak && (
        <p class="small faint">
          Published peak from{" "}
          <a href={n.publishedPeak.source} target="_blank" rel="noreferrer">
            the {n.publishedPeak.processor} specification
          </a>{" "}
          ({n.publishedPeak.tops} TOPS {n.publishedPeak.precision}), checked {n.publishedPeak.checked}.
        </p>
      )}
      {bench && <Results bench={bench} />}
    </section>
  );
}

/** The NPU section of the Hardware screen: every NPU found, or why there is none. */
export function NpuSection(props: { hw: HardwareInfo }) {
  const { hw } = props;
  const none = npuNotFound(hw.npuExpected, useOs());
  if (!hw.npus.length)
    return (
      <section class="panel" id="npu" aria-labelledby="npu-h">
        <h2 id="npu-h">Neural processor (NPU)</h2>
        {none.title ? (
          <Notice kind="warn" title={none.title}>
            <p class="small">{none.text}</p>
          </Notice>
        ) : (
          <p class="small">{none.text}</p>
        )}
        <p class="small muted">{none.checked}</p>
      </section>
    );
  return (
    <div id="npu">
      {hw.npus.map((n) => (
        <NpuCard n={n} />
      ))}
    </div>
  );
}
