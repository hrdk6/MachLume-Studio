import { useEffect, useRef, useState } from "preact/hooks";
import { observe, phaseOf, stat, weightBytesPerToken, type Observation } from "../../../desktop/analysis";
import { native, type ModelFacts, type OllamaStatus, type ProfileEvent, type ProfileResult, type SessionMeta } from "../../../desktop/native";
import { metricIndex, seriesOf, useTelemetry } from "../../../desktop/telemetry";
import { promptFor } from "../../../engine/prompts";
import { profileBackend, type DeviceProfile } from "../../../bench/types";
import { calibrate, calibratedPrediction, COLD_LOAD_MS, type CalibratedPrediction, type OllamaCalibration } from "../../../desktop/calibration";
import { threadCandidates } from "../../../desktop/models";
import { predictRun, type RunPrediction } from "../../../desktop/predict";
import { useAppState } from "../../../state/store";
import { bytes, dur, sig } from "../../format";
import { href } from "../../router";
import { Field, Finding, Literal, Notice, Segmented } from "../../components/bits";
import { toast } from "../../components/Toasts";
import { bestDecode } from "../../../desktop/records";
import { TimeSeries, type Band, type Series } from "../../components/TimeSeries";
import { Glyph } from "../../icons/Glyph";
import { gpuKeys, PHASE_COLOR, Tile } from "./common";
import { hueOf, huesOf } from "./hues";
import { CalibrationPanel } from "./CalibrationPanel";
import { CompareSessions } from "./Compare";
import { saveReport } from "./report";
import { EngineConfigPanel, PredictionPanel, type PredictionSource, type ShownCalibration } from "./RunPrediction";
import { isUsableSession, loadSavedSessions, nativeProfileOf, sessionsChanged, useOllamaCalibration, useSavedSessions } from "./useCalibration";

const message = (e: unknown) => String((e as Error)?.message ?? e);

// Longer prompts span several of llama.cpp's 512-token micro-batches; Ollama's default context is 4096.
const LENGTHS = [
  { value: "32", label: "≈32" },
  { value: "128", label: "≈128" },
  { value: "512", label: "≈512" },
  { value: "1024", label: "≈1024" },
  { value: "2048", label: "≈2048" },
];
const GEN = [
  { value: "32", label: "32" },
  { value: "64", label: "64" },
  { value: "128", label: "128" },
];
const PHASES = ["baseline", "load", "prefill", "decode"] as const;
/** In the order they matter: what may have cost speed, what happened, then what was ruled out or could not be read. */
const FINDINGS: { title: string; has: (o: Observation) => boolean }[] = [
  { title: "May have slowed this run", has: (o) => Boolean(o.concern) },
  { title: "What happened", has: (o) => !o.concern && (o.verdict === "measured" || o.verdict === "consistent") },
  { title: "Checked, nothing found", has: (o) => !o.concern && o.verdict === "not observed" },
  { title: "Could not be read on this PC", has: (o) => !o.concern && o.verdict === "unknown" },
];


interface Session {
  label: string;
  result: ProfileResult;
  facts: ModelFacts | null;
  observations: Observation[];
  /** `numThread` is set when the run overrode Ollama's thread count. */
  prompt: { bucket: number; genTokens: number; coldStart: boolean; numThread?: number | null };
  /** The roofline prediction made when the run was recorded, and the native profile it used. */
  prediction?: RunPrediction | null;
  predictedWith?: PredictionSource | null;
  /** Why no prediction was made (unsupported weights, GPU placement, ...). */
  predictionError?: string | null;
  /** The calibrated prediction made when the run was recorded, from the runs saved before it. */
  calibrated?: (CalibratedPrediction & { coldStart?: ShownCalibration["coldStart"] }) | null;
}

const coldStartOf = (r: ProfileResult, cal: OllamaCalibration): ShownCalibration["coldStart"] =>
  r.engine.loadMs > COLD_LOAD_MS ? { extra: cal.coldStart.medianExtra, runs: cal.coldStart.runs } : null;

/**
 * The calibrated prediction shown with a session: the one saved at recording time if there is one,
 * otherwise one computed now from the other saved runs (never from the run itself).
 */
function shownCalibration(s: Session, cal: OllamaCalibration | null, profile: DeviceProfile | undefined, savedId: string | null): ShownCalibration | null {
  if (s.calibrated) return { ...s.calibrated, frozen: true };
  if (!cal || !profile || !s.facts) return null;
  const p = predictRun(s.result, s.facts, profile.ceilings);
  if ("error" in p) return null;
  const c = calibratedPrediction(cal, { prefillS: p.prefill.predicted, decodeS: 1 / p.decode.predicted }, savedId ?? undefined);
  return c ? { ...c, frozen: false, coldStart: coldStartOf(s.result, cal) } : null;
}


/** Prediction for a run with a native profile, frozen with the profile's identity and ceilings. */
function predictionFor(r: ProfileResult, facts: ModelFacts | null, profile: DeviceProfile | undefined): Pick<Session, "prediction" | "predictedWith" | "predictionError"> {
  if (!profile) return { prediction: null, predictedWith: null, predictionError: null };
  if (!facts) return { prediction: null, predictedWith: null, predictionError: "Ollama did not return this model's tensor table, which the prediction needs." };
  const p = predictRun(r, facts, profile.ceilings);
  if ("error" in p) return { prediction: null, predictedWith: null, predictionError: p.error };
  return { prediction: p, predictedWith: { id: profile.id, label: profile.label, createdAt: profile.createdAt, ceilings: profile.ceilings, gemmStat: profile.stats?.gemmQ4x8 }, predictionError: null };
}

/** Bands for the workload's phases on the collector clock. */
function bands(r: ProfileResult): Band[] {
  return r.phases.filter((p) => p.name !== "tail" && p.name !== "baseline").map((p) => ({ label: p.name, startMs: p.startMs, endMs: p.endMs, color: PHASE_COLOR[p.name]! }));
}

/** Chart icons sit in the caption, at its text size. */
const ICON = 16;

/** An engine's name as a chart legend shows it: "3d" as "3D", "video-enhance" as "Video enhance". */
function engineLabel(engine: string): string {
  if (engine === "3d") return "3D";
  const words = engine.replace(/[-_]/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function RunCharts(props: { r: ProfileResult }) {
  const { r } = props;
  const end = r.phases.at(-1)?.endMs ?? r.doneMs;
  const start = r.phases[0]?.startMs ?? r.requestMs;
  const windowMs = Math.max(5000, end - start);
  const s = (ids: string[], labels: string[]): Series[] => {
    const shown = ids.map((id, k) => ({ id, i: metricIndex(r.catalog, id), k })).filter(({ i }) => i >= 0);
    const hues = huesOf(shown.map((x) => x.id));
    return shown.map(({ i, k }, n) => ({ label: labels[k]!, points: seriesOf(r.samples, i), color: hues[n]! }));
  };
  const b = bands(r);
  const luid = gpuKeys(r.catalog)[0];
  // The GPU's busy share and every engine its driver reports (Windows: 3d, compute, copy...; Linux: render,
  // copy, video..., or gfx, compute, dma... on AMD), as the Live monitor draws them.
  const gpuIds = luid ? [`gpu.${luid}.util`, ...r.catalog.metrics.filter((m) => m.group === "gpu" && m.id.startsWith(`gpu.${luid}.`) && !m.id.endsWith(".util")).map((m) => m.id)] : [];
  const gpuLabels = gpuIds.map((id) => (id.endsWith(".util") ? "Busy" : engineLabel(id.slice(`gpu.${luid}.`.length))));
  return (
    <div class="charts-grid">
      <TimeSeries title="CPU utilisation" icon={<Glyph name="cpu" size={ICON} />} unit="%" yMax={100} endMs={end} windowMs={windowMs} endLabel="end" bands={b} series={s(["cpu.util"], ["CPU"])} />
      <TimeSeries title="CPU clock" icon={<Glyph name="cpu" size={ICON} />} unit="GHz" endMs={end} windowMs={windowMs} endLabel="end" bands={b} series={s(["cpu.freq"], ["Effective"])} />
      <TimeSeries title="Processor power" icon={<Glyph name="power" size={ICON} />} unit="W" endMs={end} windowMs={windowMs} endLabel="end" bands={b} series={s(["power.package", "power.cores", "power.igpu"], ["Package", "Cores", "Integrated GPU"])} />
      <TimeSeries title="Memory" icon={<Glyph name="memory" size={ICON} />} unit="GB" endMs={end} windowMs={windowMs} endLabel="end" bands={b} series={s(["mem.available"], ["Available"])} />
      <TimeSeries title="Disk read" icon={<Glyph name="storage" size={ICON} />} unit="MB/s" endMs={end} windowMs={windowMs} endLabel="end" bands={b} series={s(["disk.read"], ["Read"])} />
      {luid && (
        <TimeSeries
          title="GPU"
          icon={<Glyph name="gpu" size={ICON} />}
          unit="%"
          yMax={100}
          endMs={end}
          windowMs={windowMs}
          endLabel="end"
          bands={b}
          series={s(gpuIds, gpuLabels)}
        />
      )}
    </div>
  );
}

function PhaseTable(props: { r: ProfileResult }) {
  const { r } = props;
  const luid = gpuKeys(r.catalog)[0];
  const rows: [string, string, string, number][] = [
    ["cpu.util", "CPU utilisation", "%", 3],
    ["cpu.freq", "CPU clock", "GHz", 3],
    ["power.package", "Package power", "W", 3],
    ["power.cores", "Core power", "W", 3],
    ["mem.available", "Memory available", "GB", 3],
    ["mem.hard_faults", "Hard page faults", "/s", 3],
    ["disk.read", "Disk read", "MB/s", 3],
  ];
  if (luid) {
    rows.push([`gpu.${luid}.util`, "GPU busiest engine", "%", 3]);
    rows.push([`gpu.${luid}.mem.shared`, "GPU shared memory", "GB", 3]);
  }
  return (
    <div class="table-wrap">
      <table>
        <caption>Mean of each metric within each phase. Phases come from Ollama's own timers, placed on the collector's clock.</caption>
        <thead>
          <tr>
            <th scope="col">Metric</th>
            {PHASES.map((p) => (
              <th scope="col">
                <span class="phase-key" style={{ background: PHASE_COLOR[p] }} />
                {p}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows
            .filter(([id]) => metricIndex(r.catalog, id) >= 0)
            .map(([id, label, unit, d]) => (
              <tr>
                <th scope="row" style={{ fontWeight: 500 }}>
                  {label}
                </th>
                {PHASES.map((p) => {
                  const m = stat(r, id, p).mean;
                  return <td>{m === null ? "–" : `${sig(m, d)} ${unit}`}</td>;
                })}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

function Result(props: { s: Session; onSave?: () => void; saved?: SessionMeta | null; frozen: boolean; hasNative: boolean; cal: ShownCalibration | null }) {
  const { result: r, facts, observations } = props.s;
  const s = props.s;
  const e = r.engine;
  const placement = r.loaded.find((m) => m.name === r.model);
  const load = phaseOf(r, "load");
  const root = useRef<HTMLDivElement>(null);
  const [exported, setExported] = useState<{ ok: boolean; text: string } | null>(null);
  const exportReport = async () => {
    if (!root.current) return;
    const when = new Date(r.samples[0]?.wallMs ?? Date.now()).toLocaleString();
    try {
      const path = await saveReport(root.current, `${r.model}, ${e.promptTokens} prompt tokens`, `${s.label}. Recorded ${when}.`);
      setExported({ ok: true, text: `Saved as ${path}` });
      toast({ title: "Report saved", body: path, ms: 6000 });
    } catch (err) {
      setExported({ ok: false, text: `Could not save the report: ${(err as Error)?.message ?? err}` });
    }
  };
  return (
    <div ref={root}>
      <section class="panel" aria-labelledby="res-h">
        <h2 id="res-h">{r.model}</h2>
        <div class="tiles">
          <Tile
            label="Load (request to prefill)"
            value={load ? (load.endMs - load.startMs >= 1000 ? (load.endMs - load.startMs) / 1e3 : load.endMs - load.startMs) : null}
            unit={load && load.endMs - load.startMs >= 1000 ? "s" : "ms"}
            sub={<>Ollama counts {dur(e.loadMs / 1e3)} of loading</>}
            icon={<Glyph name="timer" />}
          />
          <Tile
            label="Prefill"
            value={e.prefillTps}
            unit="tok/s"
            sub={
              e.promptCached ? (
                <>
                  {e.promptTokens - e.promptCached} of {e.promptTokens} prompt tokens in {sig(e.promptMs, 3)} ms; Ollama reused {e.promptCached} from its cache
                </>
              ) : (
                <>
                  {e.promptTokens} prompt tokens in {sig(e.promptMs, 3)} ms
                </>
              )
            }
            icon={<Glyph name="prefill" />}
          />
          <Tile label="Decode" value={e.decodeTps} unit="tok/s" sub={<>{e.evalTokens} tokens in {sig(e.evalMs / 1e3, 3)} s</>} icon={<Glyph name="decode" />} />
          <Tile
            icon={<Glyph name="layers" />}
            label="Placement"
            value={placement && placement.sizeBytes ? (100 * placement.sizeVramBytes) / placement.sizeBytes : null}
            unit="% on GPU"
            sub={placement ? <>{bytes(placement.sizeBytes)} loaded</> : "not reported"}
          />
        </div>
        <p class="small faint" style={{ marginTop: 10 }}>
          Engine timings are Ollama's own counters (llama.cpp). First token seen over HTTP at {r.firstTokenMs === null ? "–" : `${sig((r.firstTokenMs - r.requestMs) / 1e3, 3)} s`}{" "}
          after the request. Ollama {r.ollamaVersion ?? "?"}.
        </p>
      </section>

      {s.prediction && s.predictedWith ? (
        <PredictionPanel p={s.prediction} source={s.predictedWith} frozen={props.frozen} cal={props.cal} />
      ) : s.predictionError ? (
        <Notice kind="info" title="No roofline prediction for this run">
          <p class="small">{s.predictionError}</p>
        </Notice>
      ) : (
        !props.hasNative && (
          <Notice kind="info" title="Measure the CPU natively to predict runs">
            <p class="small">
              With this PC's native CPU ceilings (about 30 s on the <a href={href("measure")}>Measure</a> screen), the profiler predicts every run's prefill
              and decode speed from the roofline and shows how close the run came.
            </p>
          </Notice>
        )
      )}

      <section class="panel" aria-labelledby="obs-h">
        <h2 id="obs-h">What the measurements show</h2>
        {FINDINGS.map((g) => {
          const list = observations.filter(g.has);
          return (
            list.length > 0 && (
              <>
                <h3 class="findings-group">{g.title}</h3>
                <ul class="findings">
                  {/* Colour follows meaning: a problem is a warning; facts, including good news, are neutral. */}
                  {list.map((o) => (
                    <Finding state={o.concern ? "warn" : undefined} title={o.title} tag={o.verdict === "consistent" && <span class="tag estimate">consistent</span>} figures={o.figures}>
                      <p class="small">
                        <Literal text={o.evidence} />
                      </p>
                    </Finding>
                  ))}
                </ul>
              </>
            )
          );
        })}
        <p class="small faint">Every finding is a direct reading or worked out from readings, unless marked "consistent": those readings fit the explanation and line up in time, which does not prove cause.</p>
      </section>

      {r.engineConfig && <EngineConfigPanel cfg={r.engineConfig} matches={!r.engineConfig.modelBlob || !facts?.blob || r.engineConfig.modelBlob === facts.blob} />}
      {!r.engineConfig && r.engineConfigNote && (
        <Notice kind="info" title="llama.cpp's configuration is not known for this run">
          <p class="small">{r.engineConfigNote} Without Ollama's log the prediction assumes llama.cpp's defaults.</p>
        </Notice>
      )}

      <section class="panel" aria-labelledby="tl-h">
        <h2 id="tl-h">Hardware during the run</h2>
        <div class="legend" style={{ marginBottom: 8 }}>
          {(["load", "prefill", "decode"] as const).map((p) => (
            <span>
              <span class="phase-key" style={{ background: PHASE_COLOR[p] }} />
              {p}
            </span>
          ))}
        </div>
        <RunCharts r={r} />
        <PhaseTable r={r} />
      </section>

      {facts && (
        <section class="panel" aria-labelledby="facts-h">
          <h2 id="facts-h">The model, from its tensor table</h2>
          <p class="small">
            {facts.architecture}, {facts.layers} layers, d = {facts.dModel}, {facts.heads} query heads / {facts.kvHeads} KV heads, vocabulary {facts.vocab.toLocaleString("en-US")}.
            Weights: {bytes(facts.tensorBytes)} ({Object.entries(facts.bytesByType).map(([k, v]) => `${k} ${bytes(v)}`).join(", ")}). Each decoded token reads{" "}
            {bytes(weightBytesPerToken(facts))} of them.
          </p>
          {facts.unknownTypes.length > 0 && <p class="small faint">Tensors of unknown type (not counted): {facts.unknownTypes.join(", ")}.</p>}
        </section>
      )}

      <div class="row no-export" style={{ marginBottom: 18, gap: 10, flexWrap: "wrap" }}>
        {props.onSave && (
          <button class="btn secondary" type="button" disabled={Boolean(props.saved)} onClick={props.onSave}>
            {props.saved ? "Saved" : "Save this session"}
          </button>
        )}
        <button class="btn secondary" type="button" onClick={exportReport}>
          Export report
        </button>
        {props.saved && <span class="small muted">Stored on this PC as {props.saved.id}.</span>}
        {exported && (
          <span class={`small ${exported.ok ? "muted" : ""}`} role="status">
            {exported.text}
          </span>
        )}
      </div>
    </div>
  );
}

/** Profile a local model: run it in Ollama while the collector records, then line the two up. */
export function Profiler() {
  const t = useTelemetry();
  const app = useAppState();
  const [status, setStatus] = useState<OllamaStatus | null>(null);
  const [model, setModel] = useState<string>("");
  const [bucket, setBucket] = useState("128");
  const [gen, setGen] = useState("64");
  const [cold, setCold] = useState(true);
  /** llama.cpp threads for the run: "" leaves Ollama's own choice. */
  const [threadSel, setThreadSel] = useState("");
  const [running, setRunning] = useState(false);
  const [events, setEvents] = useState<ProfileEvent[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  /** What went wrong, under a title that says what was being done (a run, saving, opening, ...). */
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  /** Set when Stop was pressed, so the run's end reads as stopped, not failed. */
  const stopping = useRef(false);
  const [saved, setSaved] = useState<SessionMeta | null>(null);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  /** The saved session on screen, so its calibrated value is fitted without it. */
  const [openedId, setOpenedId] = useState<string | null>(null);
  /** Saved sessions ticked for comparison, and the one whose Delete awaits a second click. */
  const [picked, setPicked] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  /** Set when the run just recorded generated faster than every saved run of its model. */
  const [newBest, setNewBest] = useState<{ model: string; value: number; previous: number } | null>(null);
  const savedSessions = useSavedSessions();
  const comparing = (savedSessions ?? []).filter((s) => picked.includes(s.id));

  const refresh = async () => {
    try {
      const s = await native.ollamaStatus();
      setStatus(s);
      // A model named in the link (from Your models, the Overview or the palette) first, else the smallest one.
      const asked = new URLSearchParams(location.hash.split("?")[1] ?? "").get("model");
      if (!model && s.models.length) setModel(s.models.some((m) => m.name === asked) ? asked! : [...s.models].sort((a, b) => a.sizeBytes - b.sizeBytes)[0]!.name);
      setSessions(await native.sessionsList());
    } catch (e) {
      setError({ title: "Ollama or the saved runs could not be read", detail: message(e) });
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  // Settings named in the link (?model=, ?threads=, ?bucket=), also when it changes while this screen is
  // open. Each link applies once, so a choice made afterwards is never overwritten.
  const appliedLink = useRef<string | null>(null);
  useEffect(() => {
    const apply = () => {
      if (!status || appliedLink.current === location.hash) return;
      appliedLink.current = location.hash;
      const p = new URLSearchParams(location.hash.split("?")[1] ?? "");
      const m = p.get("model");
      if (m && status.models.some((x) => x.name === m)) setModel(m);
      const th = p.get("threads");
      if (th && /^\d+$/.test(th)) setThreadSel(th);
      const b = p.get("bucket");
      if (b && LENGTHS.some((l) => l.value === b)) setBucket(b);
    };
    apply();
    addEventListener("hashchange", apply);
    return () => removeEventListener("hashchange", apply);
  }, [status]);

  const hw = t.hardware;
  const threadOptions = hw ? threadCandidates(hw.cpu.logicalProcessors, hw.cpu.coreClasses.length > 1 ? hw.cpu.coreClasses[0]!.cores : 0) : [];
  // The CPU's streaming bandwidth: native ceilings when measured, else the newest WebAssembly CPU measurement.
  const nativeProfile = nativeProfileOf(app.profiles);
  const cpuProfile = nativeProfile ?? app.profiles.find((p) => profileBackend(p) === "cpu" && p.source === "measured");
  const [frozen, setFrozen] = useState(true);
  const calibration = useOllamaCalibration(nativeProfile);

  const run = async () => {
    setRunning(true);
    setError(null);
    setSession(null);
    setSaved(null);
    setNewBest(null);
    setEvents([]);
    stopping.current = false;
    const label = `${model}, ≈${bucket}-token prompt, ${gen} tokens${cold ? ", cold start" : ""}${threadSel ? `, ${threadSel} threads` : ""}`;
    const prompt = { bucket: Number(bucket), genTokens: Number(gen), coldStart: cold, numThread: threadSel ? Number(threadSel) : null };
    try {
      const [result, facts] = await Promise.all([
        native.profileOllama(
          { model, prompt: promptFor(Number(bucket)), numPredict: Number(gen), unloadBefore: cold, baselineS: 5, numThread: threadSel ? Number(threadSel) : undefined },
          (ev) => setEvents((x) => [...x, ev]),
        ),
        native.ollamaModel(model).catch(() => null),
      ]);
      setFrozen(true);
      setOpenedId(null);
      try {
        const file = status?.models.find((m) => m.name === model)?.sizeBytes ?? null;
        const observations = observe(result, facts, { streamGBs: cpuProfile?.ceilings.bwRead ?? null, fileBytes: file });
        const predicted = predictionFor(result, facts, nativeProfile);
        // The calibrated prediction comes from the runs saved before this one, and is saved with it.
        let calibrated: Session["calibrated"] = null;
        if (nativeProfile && predicted.prediction) {
          const cal = calibrate(await loadSavedSessions().catch(() => []), nativeProfile);
          const c = calibratedPrediction(cal, { prefillS: predicted.prediction.prefill.predicted, decodeS: 1 / predicted.prediction.decode.predicted });
          calibrated = c ? { ...c, coldStart: coldStartOf(result, cal) } : null;
        }
        // A run that generates faster than any saved run of the same model is worth saying so.
        const previous = bestDecode(await loadSavedSessions().catch(() => []), result.model);
        if (previous && result.engine.decodeTps > previous.value) {
          const best = { model: result.model, value: result.engine.decodeTps, previous: previous.value };
          setNewBest(best);
          toast({ title: `New best for ${best.model}`, body: `${sig(best.value, 3)} tok/s generation, ${sig((best.value / best.previous - 1) * 100, 2)}% faster than your previous best.`, ms: 7000 });
        }
        setSession({ label, result, facts, observations, prompt, ...predicted, calibrated });
      } catch (e) {
        // The run itself finished: keep it, without the analysis that failed, so it can still be saved.
        setSession({ label, result, facts, observations: [], prompt, prediction: null, predictionError: `Analysing this run failed: ${message(e)}`, calibrated: null });
      }
    } catch (e) {
      setError(stopping.current ? { title: "Stopped", detail: "The run was stopped and not recorded." } : { title: "The run failed", detail: message(e) });
    }
    setRunning(false);
    // Ollama's state may have changed (the model may now be loaded), and the saved list is read again.
    void refresh();
  };

  // While running: the last minute live, with the request marked.
  const started = events.find((e) => e.kind === "started");
  const first = events.find((e) => e.kind === "firstToken");
  const tokens = events.filter((e) => e.kind === "tokens").at(-1);
  const liveEnd = t.samples.at(-1)?.tMs ?? 0;
  const liveBands: Band[] = started ? [{ label: first ? "generating" : "loading + prefill", startMs: started.tMs, endMs: liveEnd, color: first ? PHASE_COLOR.decode! : PHASE_COLOR.load! }] : [];

  return (
    <>
      <div class="page-head">
        <h1>AI profiler</h1>
        <p>Runs a model you have in Ollama while recording the hardware, then lines the two up phase by phase. Everything stays on this PC.</p>
      </div>

      {status && !status.running && (
        <Notice kind="warn" title="Ollama is not running">
          <p class="small">{status.error}</p>
          <button class="btn secondary small" type="button" onClick={() => void refresh()}>
            Check again
          </button>
        </Notice>
      )}
      {status?.running && status.models.length === 0 && (
        <Notice kind={status.error ? "warn" : "info"} title={status.error ? "Ollama did not list its models" : "No models in Ollama yet"}>
          <p class="small">
            {status.error ?? (
              <>
                Download one in a terminal, for example <code>ollama pull qwen2.5:0.5b</code>.
              </>
            )}
          </p>
          <button class="btn secondary small" type="button" onClick={() => void refresh()}>
            Check again
          </button>
        </Notice>
      )}

      {status?.running && status.models.length > 0 && (
        <section class="panel" aria-labelledby="setup-h">
          <h2 id="setup-h">Run setup</h2>
          <div class="fields">
            <Field label="Model" id="pmodel" hint={`Ollama ${status.version ?? ""}`}>
              <select id="pmodel" value={model} disabled={running} onChange={(e) => setModel((e.target as HTMLSelectElement).value)}>
                {status.models.map((m) => (
                  <option value={m.name}>
                    {m.name} ({m.parameterSize}, {m.quantization}, {bytes(m.sizeBytes)})
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div class="row" style={{ gap: 16, flexWrap: "wrap", marginTop: 12 }}>
            <div>
              <div class="small muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                Prompt length, tokens
              </div>
              <Segmented label="Prompt length" value={bucket} onChange={setBucket} options={LENGTHS} />
            </div>
            <div>
              <div class="small muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                Tokens to generate
              </div>
              <Segmented label="Tokens to generate" value={gen} onChange={setGen} options={GEN} />
            </div>
            <div>
              <label class="small muted" for="pthreads" style={{ fontWeight: 600, marginBottom: 4, display: "block" }}>
                Threads
              </label>
              <select id="pthreads" value={threadSel} disabled={running} onChange={(e) => setThreadSel((e.target as HTMLSelectElement).value)}>
                <option value="">Ollama's choice</option>
                {threadOptions.map((n) => (
                  <option value={String(n)}>{n}</option>
                ))}
              </select>
            </div>
          </div>
          <label class="check small" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={cold} disabled={running} onChange={(e) => setCold((e.target as HTMLInputElement).checked)} />
            Cold start: unload the model first, so the run includes loading it
          </label>
          <p class="small faint">
            Each prompt starts with a tag such as <code>Run 1a1bbad4982.</code>, so that Ollama evaluates it instead of reusing a cached copy. Ollama can still reuse the
            chat template's opening and the tag's first characters from the run before; it reports how many tokens it reused, and the prefill speed leaves them out.
          </p>
          {status.loaded.length > 0 && (
            <p class="small faint">
              Loaded now: {status.loaded.map((m) => `${m.name} (${bytes(m.sizeBytes)}, ${sig((100 * m.sizeVramBytes) / Math.max(1, m.sizeBytes), 2)}% on GPU)`).join(", ")}
            </p>
          )}
          <button class="btn" type="button" style={{ marginTop: 12 }} disabled={running || !model} onClick={run}>
            {running ? "Recording…" : "Run and record"}
          </button>
        </section>
      )}

      {running && (
        <section class="panel" aria-live="polite" aria-labelledby="live-h">
          <h2 id="live-h" class="row" style={{ gap: 10 }}>
            <span class="led" data-state="live" aria-hidden="true" />
            Recording
          </h2>
          <p class="small">
            {!started ? "Preparing" : !first ? "Loading the model and evaluating the prompt" : `Generating: ${tokens?.kind === "tokens" ? tokens.count : 1} tokens so far`}
          </p>
          <button
            class="btn danger small"
            type="button"
            onClick={() => {
              stopping.current = true;
              void native.benchCancel();
            }}
          >
            Stop
          </button>
          <div class="charts-grid">
            <TimeSeries
              title="CPU utilisation"
              icon={<Glyph name="cpu" size={ICON} />}
              unit="%"
              yMax={100}
              endMs={liveEnd}
              windowMs={60_000}
              bands={liveBands}
              series={[{ label: "CPU", points: seriesOf(t.samples, metricIndex(t.catalog, "cpu.util")), color: hueOf("cpu.util")! }]}
            />
            <TimeSeries
              title="Package power"
              icon={<Glyph name="power" size={ICON} />}
              unit="W"
              endMs={liveEnd}
              windowMs={60_000}
              bands={liveBands}
              series={[{ label: "Package", points: seriesOf(t.samples, metricIndex(t.catalog, "power.package")), color: hueOf("power.package")! }]}
            />
          </div>
        </section>
      )}

      {error && (
        <Notice kind={error.title === "Stopped" ? "info" : "bad"} title={error.title}>
          <p class="small">{error.detail}</p>
        </Notice>
      )}

      {session && newBest && !openedId && (
        <Notice kind="ok" title={`New personal best for ${newBest.model}`}>
          <p class="small">
            <span class="best-badge">{sig(newBest.value, 3)} tok/s</span> generation, {sig((newBest.value / newBest.previous - 1) * 100, 2)}% faster than your previous best
            of {sig(newBest.previous, 3)} tok/s. Save the session to keep it on the record.
          </p>
        </Notice>
      )}
      {session && (
        <Result
          s={session}
          saved={saved}
          frozen={frozen}
          hasNative={Boolean(nativeProfile)}
          cal={shownCalibration(session, calibration, nativeProfile, openedId ?? saved?.id ?? null)}
          onSave={async () => {
            try {
              setSaved(await native.sessionSave(session));
            } catch (e) {
              setError({ title: "The run could not be saved", detail: message(e) });
              return;
            }
            // Saved: a list that fails to refresh now does not make the save look failed.
            sessionsChanged();
            toast({ title: "Session saved", body: "It now counts in your calibration, comparisons and bests." });
            native
              .sessionsList()
              .then(setSessions)
              .catch(() => undefined);
          }}
        />
      )}

      {nativeProfile && calibration && <CalibrationPanel cal={calibration} />}

      {comparing.length >= 2 && <CompareSessions sessions={comparing} />}

      <section class="panel" aria-labelledby="sess-h">
        <h2 id="sess-h">Saved sessions</h2>
        {sessions.length > 1 && <p class="small muted">Tick two or more to compare them side by side.</p>}
        {sessions.length === 0 ? (
          <p class="small muted">None yet. Sessions are stored in this app's data folder on this PC.</p>
        ) : (
          <ul class="small session-list">
            {sessions.map((m) => (
              <li class="row" style={{ justifyContent: "space-between", gap: 8 }}>
                <label class="check">
                  <input
                    type="checkbox"
                    checked={picked.includes(m.id)}
                    onChange={(e) => setPicked((p) => ((e.target as HTMLInputElement).checked ? [...p, m.id] : p.filter((x) => x !== m.id)))}
                  />
                  <span>
                    {new Date(m.createdMs).toLocaleString()}: {m.label} ({bytes(m.bytes)})
                  </span>
                </label>
                <span class="row" style={{ gap: 6 }}>
                  <button
                    class="btn secondary small"
                    type="button"
                    onClick={async () => {
                      try {
                        const s = await native.sessionLoad<Session>(m.id);
                        if (!isUsableSession(s)) throw new Error("It holds no run that this version of MachLume Studio can read.");
                        // Re-run the analysis on the recorded data, so older sessions get the current analysis. A saved
                        // prediction is kept as it was made; sessions from before predictions get one from the current profile.
                        const file = status?.models.find((x) => x.name === s.result.model)?.sizeBytes ?? null;
                        const observations = observe(s.result, s.facts, { streamGBs: cpuProfile?.ceilings.bwRead ?? null, fileBytes: file });
                        setFrozen(Boolean(s.prediction));
                        setOpenedId(m.id);
                        setSession(s.prediction ? { ...s, observations } : { ...s, observations, ...predictionFor(s.result, s.facts, nativeProfile) });
                        setSaved(m);
                        setError(null);
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      } catch (e) {
                        setError({ title: "The saved run could not be opened", detail: message(e) });
                      }
                    }}
                  >
                    Open
                  </button>
                  <button
                    class="btn danger small"
                    type="button"
                    onClick={async () => {
                      // Deleting cannot be undone, so the first click asks.
                      if (confirmDelete !== m.id) return setConfirmDelete(m.id);
                      setConfirmDelete(null);
                      try {
                        await native.sessionDelete(m.id);
                      } catch (e) {
                        setError({ title: "The saved run could not be deleted", detail: message(e) });
                        return;
                      }
                      setPicked((p) => p.filter((x) => x !== m.id));
                      sessionsChanged();
                      setSessions(await native.sessionsList().catch(() => sessions.filter((x) => x.id !== m.id)));
                    }}
                    onBlur={() => setConfirmDelete((c) => (c === m.id ? null : c))}
                  >
                    {confirmDelete === m.id ? "Confirm delete" : "Delete"}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
