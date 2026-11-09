import { useEffect, useMemo, useState } from "preact/hooks";
import { profileBackend } from "../../../bench/types";
import {
  advise,
  CHAT,
  DEFAULT_CTX,
  fitVerdict,
  gpuStreamGBs,
  measuredByThreads,
  measuredFor,
  measuredThreadAdvice,
  memoryNeed,
  ollamaDefaultThreads,
  predictChat,
  THREAD_RUN_MAX_PROMPT,
  threadAdvice,
  threadCandidates,
  type Advice,
  type Fit,
  type ModelRow,
  type ThreadPoint,
} from "../../../desktop/models";
import { native, type ModelFacts, type OllamaStatus } from "../../../desktop/native";
import { latest, useTelemetry } from "../../../desktop/telemetry";
import { setState, useAppState } from "../../../state/store";
import { bytes, sig } from "../../format";
import { href } from "../../router";
import { Finding, Literal, Notice, SourceTag } from "../../components/bits";
import { toast } from "../../components/Toasts";
import { nativeProfileOf, useOllamaCalibration, useSavedSessions } from "./useCalibration";

const FIT_TEXT: Record<Fit, { led: "ok" | "warn" | "bad"; text: string }> = {
  comfortable: { led: "ok", text: "Fits in the memory free now" },
  tight: { led: "warn", text: "Fits, but pushes other programs out of memory" },
  "too big": { led: "bad", text: "Too big for this PC's memory" },
};
const ADVICE_KIND: Record<Advice["kind"], "ok" | "info" | "warn"> = { good: "ok", tip: "info", warn: "warn" };
const secs = (s: number) => (s < 1 ? `${sig(s * 1e3, 2)} ms` : s < 60 ? `${sig(s, 2)} s` : `${sig(s / 60, 2)} min`);

function ModelCard(props: { row: ModelRow; size: number; quant: string; params: string; loaded: boolean }) {
  const { row: r } = props;
  const s = r.speed;
  const d = r.measured.decodeTps;
  return (
    <section class="panel model-card" aria-label={r.name}>
      <h2 class="model-name">{r.name}</h2>
      <p class="small muted">
        {[props.params, props.quant, bytes(props.size)].filter(Boolean).join(", ")}
        {props.loaded ? ". Loaded in Ollama now." : ""}
      </p>
      {r.error && <p class="small">{r.error}</p>}
      {!r.facts && !r.error && <p class="small faint">Reading its tensor table…</p>}
      {r.need && r.fit && (
        <p class="small model-fit">
          <span class="led" data-state={FIT_TEXT[r.fit].led} aria-hidden="true" /> {FIT_TEXT[r.fit].text}: needs about {bytes(r.need.total)}
          {r.need.loaded ? ` (Ollama reports ${bytes(r.need.loaded)} loaded)` : ""}.
        </p>
      )}
      {s && (
        <dl class="model-speeds">
          <div>
            <dt>First token</dt>
            <dd>{secs(s.calibrated?.ttftS ?? s.ttftS)}</dd>
          </div>
          <div>
            <dt>Generation</dt>
            <dd>
              {sig(d ?? s.calibrated?.decodeTps ?? s.decodeTps, 3)} <small>tok/s</small>
            </dd>
          </div>
          <div>
            <dt>{CHAT.genTokens}-token answer</dt>
            <dd>{secs(s.answerS)}</dd>
          </div>
        </dl>
      )}
      {s && (
        <p class="small faint">
          {d ? (
            <>
              <SourceTag kind="measured" /> generation from {r.measured.runs} saved run{r.measured.runs === 1 ? "" : "s"}; first token and answer time{" "}
              {s.calibrated ? "calibrated" : "predicted"}.
            </>
          ) : (
            <>
              <SourceTag kind={s.calibrated ? "calibrated" : "pure"} /> for a {CHAT.promptTokens}-token question at a {DEFAULT_CTX}-token context.
            </>
          )}
          {s.assumptions.length > 0 && ` ${s.assumptions[0]}`}
        </p>
      )}
      <p class="small" style={{ marginTop: 8 }}>
        <a class="btn secondary small" href={href("profiler", { model: r.name })}>
          Profile {r.name}
        </a>
      </p>
    </section>
  );
}

/** Every model the user has in Ollama, checked against this PC, with what to do about it. */
export function Models() {
  const t = useTelemetry();
  const app = useAppState();
  const profile = nativeProfileOf(app.profiles);
  const calibration = useOllamaCalibration(profile);
  const sessions = useSavedSessions();
  const [status, setStatus] = useState<OllamaStatus | null>(null);
  const [facts, setFacts] = useState<Record<string, ModelFacts | { error: string }>>({});
  const [sweeping, setSweeping] = useState<string | null>(null);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);

  useEffect(() => {
    let alive = true;
    void (async () => {
      // A failed check is said as such, not left looking like one still under way.
      const s = await native
        .ollamaStatus()
        .catch((e: unknown): OllamaStatus => ({ running: false, version: null, models: [], loaded: [], error: `Checking Ollama failed: ${String((e as Error)?.message ?? e)}` }));
      if (!alive) return;
      setStatus(s);
      // One model at a time: each answer is the model's whole tensor table.
      for (const m of s?.models ?? []) {
        const f = await native.ollamaModel(m.name).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }));
        if (!alive) return;
        setFacts((x) => ({ ...x, [m.name]: f }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [checks]);

  const hw = t.hardware;
  const totalRam = hw?.memory.totalBytes ?? 0;
  const freeGB = latest(t, "mem.available");
  const freeNow = freeGB !== null ? freeGB * 1e9 : (hw?.memory.availableBytes ?? 0);
  // The newest engine configuration Ollama logged, from saved runs: its integrated-GPU note. Its own thread
  // count comes from runs that did not override it.
  const engine = sessions?.map((s) => s.result.engineConfig).find((c) => c?.threads);
  const logical = hw?.cpu.logicalProcessors ?? 1;
  const loggedThreads = sessions ? ollamaDefaultThreads(sessions) : null;
  const currentThreads = loggedThreads ?? (logical <= 4 ? logical : Math.floor(logical / 2));
  const perfCores = hw && hw.cpu.coreClasses.length > 1 ? hw.cpu.coreClasses[0]!.cores : 0;

  const rows: ModelRow[] = (status?.models ?? []).map((m) => {
    const f = facts[m.name];
    const loaded = status?.loaded.find((l) => l.name === m.name);
    if (!f || "error" in f) return { name: m.name, facts: null, error: f && "error" in f ? `Ollama did not describe it: ${f.error}` : null, need: null, fit: null, speed: null, measured: measuredFor(calibration, m.name) };
    const need = memoryNeed(f, DEFAULT_CTX, loaded?.sizeBytes ?? null);
    const fit = totalRam ? fitVerdict(need.loaded ?? need.total, totalRam, freeNow + (loaded?.sizeBytes ?? 0)) : null;
    const sp = profile ? predictChat(f, profile.ceilings, calibration) : null;
    return { name: m.name, facts: f, error: sp && "error" in sp ? sp.error : null, need, fit, speed: sp && !("error" in sp) ? sp : null, measured: measuredFor(calibration, m.name) };
  });

  const sweep = app.threadSweep;
  const reference = rows.filter((r) => r.speed && r.fit !== "too big").sort((a, b) => (b.speed!.decodeTps ?? 0) - (a.speed!.decodeTps ?? 0))[0];
  const sweepAdvice = sweep && reference?.speed ? threadAdvice(sweep, currentThreads, reference.speed) : null;
  // Whole-model runs at two or more thread counts beat the kernel sweep: the model with the most such runs.
  const measuredThreads = rows
    .map((r) => ({ model: r.name, runs: sessions ? measuredByThreads(sessions, r.name) : [] }))
    .filter((x) => x.runs.length >= 2 && x.runs.some((p) => p.threads === currentThreads))
    .sort((a, b) => b.runs.reduce((s, p) => s + p.runs, 0) - a.runs.reduce((s, p) => s + p.runs, 0))[0];
  const measuredAdvice = measuredThreads ? measuredThreadAdvice(measuredThreads.runs, currentThreads, measuredThreads.model) : null;
  const threads = measuredAdvice ?? sweepAdvice;
  const gpuProfile = app.profiles.find((p) => profileBackend(p) === "webgpu" && p.source === "measured");
  const igpuName = hw?.gpus.find((g) => g.integrated && !g.software)?.name;
  const advice = useMemo(
    () =>
      advise(rows, {
        totalRam,
        freeNow,
        threads,
        igpu: engine?.igpuDropped && igpuName ? { name: igpuName, gpuGBs: gpuStreamGBs(gpuProfile), cpuGBs: profile ? (profile.ceilings.bwGemvQ4x8 ?? profile.ceilings.bwRead) : null } : null,
      }),
    [rows.map((r) => `${r.name}:${r.fit}:${r.speed?.decodeTps}:${r.measured.decodeTps}`).join("|"), totalRam, Math.round(freeNow / 1e8), threads?.best.threads, threads?.answerChange, threads?.basis, engine?.igpuDropped, gpuProfile?.id, profile?.id],
  );

  const runSweep = async () => {
    if (!hw) return;
    setSweepError(null);
    const counts = threadCandidates(logical, perfCores);
    const points: ThreadPoint[] = [];
    try {
      for (const [i, n] of counts.entries()) {
        setSweeping(`Measuring at ${n} threads (${i + 1} of ${counts.length})`);
        const out = await native.benchCpu({ threads: n, reps: 5, only: ["native-gemm-q4x8", "native-gemv-q4x8"] }, () => {});
        const get = (id: string) => out.results.find((r) => r.id === id)?.stat?.median;
        const gemm = get("native-gemm-q4x8");
        const gemv = get("native-gemv-q4x8");
        if (out.cancelled || !gemm || !gemv) throw new Error("The measurement did not finish.");
        points.push({ threads: n, gemm, gemv });
      }
      setState((s) => ({ ...s, threadSweep: { measuredAt: new Date().toISOString(), cpu: hw.cpu.brand, points } }));
      const top = points.reduce((a, b) => (b.gemm / a.gemm + b.gemv / a.gemv > 2 ? b : a));
      toast({ title: "Thread check done", body: `The kernels ran fastest at ${top.threads} threads. The advice above is updated.` });
    } catch (e) {
      setSweepError(String((e as Error)?.message ?? e));
    }
    setSweeping(null);
  };

  return (
    <>
      <div class="page-head">
        <h1>Your models</h1>
        <p>Every model you have in Ollama, checked against this PC: whether it fits in memory, how fast it will answer, and what would make it faster.</p>
      </div>

      {status && !status.running && (
        <Notice kind="warn" title="Ollama is not running">
          <p class="small">{status.error}</p>
          <button class="btn secondary small" type="button" onClick={() => setChecks((n) => n + 1)}>
            Check again
          </button>
        </Notice>
      )}
      {status?.running && status.models.length === 0 && (
        <Notice kind={status.error ? "warn" : "info"} title={status.error ? "Ollama did not list its models" : "No models in Ollama yet"}>
          <p class="small">
            {status.error ?? (
              <>
                Download one in a terminal, for example <code>ollama pull llama3.2:3b</code>.
              </>
            )}
          </p>
          <button class="btn secondary small" type="button" onClick={() => setChecks((n) => n + 1)}>
            Check again
          </button>
        </Notice>
      )}
      {!profile && (
        <Notice kind="info" title="Measure the CPU to predict speeds">
          <p class="small">Memory fit works now. Speeds need one measurement of this PC's CPU, which takes about 30 s.</p>
          <a class="btn small" href={href("measure")}>
            Measure the CPU
          </a>
        </Notice>
      )}

      {advice.length > 0 && (
        <section class="panel" aria-labelledby="advice-h">
          <h2 id="advice-h">What to do</h2>
          <ul class="findings">
            {advice.map((a) => (
              <Finding state={ADVICE_KIND[a.kind]} title={a.title} tag={<SourceTag kind={a.basis === "measured" ? "measured" : "predicted"} />} figures={a.figures}>
                <p class="small">
                  <Literal text={a.body} />
                </p>
                {a.action && (
                  <a class="btn secondary small" href={href(a.action.route, a.action.params)}>
                    {a.action.label}
                  </a>
                )}
              </Finding>
            ))}
          </ul>
        </section>
      )}

      {rows.length > 0 && (
        <div class="charts-grid model-grid" aria-label="Models">
          {rows.map((r) => {
            const m = status!.models.find((x) => x.name === r.name)!;
            return <ModelCard row={r} size={m.sizeBytes} quant={m.quantization} params={m.parameterSize} loaded={Boolean(status!.loaded.find((l) => l.name === r.name))} />;
          })}
        </div>
      )}

      {profile && hw && (
        <section class="panel" aria-labelledby="threads-h">
          <h2 id="threads-h">Thread count</h2>
          <p class="small">
            Ollama runs llama.cpp on {currentThreads} of this PC's {logical} logical processors{loggedThreads ? " (from its log)" : " (llama.cpp's default)"}. Measuring
            llama.cpp's two speed-setting kernels at {threadCandidates(logical, perfCores).join(", ")} threads shows whether another count could answer faster. It
            takes about 20 s at full load. A whole model gains less than its kernels, so confirm a count by profiling a model at it (the profiler's Threads
            setting); those runs then decide the advice.
          </p>
          {measuredThreads && (
            <div class="table-wrap">
              <table>
                <caption>
                  Your saved runs of {measuredThreads.model}: medians of warm runs with prompts up to {THREAD_RUN_MAX_PROMPT} tokens.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Threads</th>
                    <th scope="col">Runs</th>
                    <th scope="col">Prompt processing</th>
                    <th scope="col">Generation</th>
                  </tr>
                </thead>
                <tbody>
                  {measuredThreads.runs.map((p) => (
                    <tr>
                      <th scope="row">
                        {p.threads}
                        {p.threads === currentThreads ? " (Ollama's default)" : ""}
                        {measuredAdvice?.best.threads === p.threads && p.threads !== currentThreads ? " (fastest)" : ""}
                      </th>
                      <td>{p.runs}</td>
                      <td>{sig(p.prefillTps, 3)} tok/s</td>
                      <td>{sig(p.decodeTps, 3)} tok/s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {sweep && (
            <div class="table-wrap">
              <table>
                <caption>
                  Measured {new Date(sweep.measuredAt).toLocaleString()}. Prompt processing follows the GEMM, generation the GEMV.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Threads</th>
                    <th scope="col">Prompt kernel (GEMM)</th>
                    <th scope="col">Generation kernel (GEMV)</th>
                  </tr>
                </thead>
                <tbody>
                  {sweep.points.map((p) => (
                    <tr>
                      <th scope="row">
                        {p.threads}
                        {p.threads === currentThreads ? " (now)" : ""}
                        {sweepAdvice?.best.threads === p.threads && p.threads !== currentThreads ? " (best)" : ""}
                      </th>
                      <td>{sig(p.gemm, 3)} GFLOP/s</td>
                      <td>{sig(p.gemv, 3)} GB/s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {sweepError && <p class="small">The measurement stopped: {sweepError}</p>}
          <button class="btn secondary" type="button" style={{ marginTop: 10 }} disabled={Boolean(sweeping)} onClick={runSweep}>
            {sweeping ?? (sweep ? "Measure again" : "Check thread counts")}
          </button>
        </section>
      )}

      <p class="small faint">
        Memory: weights from the tensor table, the fp16 KV cache for Ollama's default {DEFAULT_CTX}-token context, and about 0.15 GB for llama.cpp's
        buffers, against {bytes(totalRam)} of RAM with {bytes(freeNow)} free now. Speeds assume the model runs on the CPU, as Ollama does on this PC.
      </p>
    </>
  );
}
