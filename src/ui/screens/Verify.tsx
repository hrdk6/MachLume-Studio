import { useEffect, useRef, useState } from "preact/hooks";
import { connectionKind } from "../../bench/capabilities";
import { wllamaNeedsCompat } from "../../engine/wllama";
import { profileBackend, profileCpuEngine, type Backend } from "../../bench/types";
import { cpuSimdSupported, cpuThreads } from "../../cpu/suite";
import { PROMPT_BUCKETS } from "../../engine/prompts";
import { defaultVerifyModel, MODELS, modelById, verifiableModels, verifyQuantFor } from "../../model/catalog";
import { summarizeErrors } from "../../model/errors";
import { memoryEstimate } from "../../model/memory";
import { engineName, singleThreadReason } from "../../desktop/platform";
import { QUANTS, quantIdsFor } from "../../model/quant";
import { calibrationFor } from "../../model/runs";
import type { EngineBuild, QuantId } from "../../model/types";
import { activeProfile, setState, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { bytes, dur, pct, sig } from "../format";
import { href } from "../router";
import { deleteBuild, explainEngineError, isBuildCached, startVerify, type VerifyOutcome } from "../verifyRun";
import { Field, Notice, NumberInput, Why } from "../components/bits";
import { GpuStateNotice } from "../components/GpuStateNotice";
import { PredVsMeas } from "../components/PredVsMeas";
import { ProfilePicker } from "../components/ProfilePicker";
import { RunCard } from "../components/RunCard";

export function CacheManager(props: { webgpu: boolean }) {
  const [cached, setCached] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  // Checking WebLLM's cache loads its 6 MB library, so GPU builds are only checked where WebGPU exists.
  const all = MODELS.flatMap((m) => Object.values(m.engine).filter((b): b is EngineBuild => Boolean(b)));
  const builds = all.filter((b) => b.url || props.webgpu).map((b) => ({ id: b.modelId, size: b.downloadBytes ?? 0, build: b }));
  const refresh = async () => {
    const out: Record<string, boolean> = {};
    for (const b of builds) out[b.id] = await isBuildCached(b.build);
    setCached(out);
  };
  useEffect(() => {
    void refresh();
  }, []);
  const present = builds.filter((b) => cached[b.id]);
  return (
    <section class="panel" aria-labelledby="cache-h">
      <h2 id="cache-h">Downloaded models</h2>
      {present.length === 0 ? (
        <p class="small muted">The app holds no downloaded model weights.</p>
      ) : (
        <ul class="small">
          {present.map((b) => (
            <li class="row" style={{ justifyContent: "space-between" }}>
              <span>
                {b.id} ({bytes(b.size)})
              </span>
              <button
                class="btn danger small"
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  await deleteBuild(b.build).catch(() => {});
                  await refresh();
                  setBusy(false);
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      {present.length > 1 && (
        <button
          class="btn danger small"
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            for (const b of present) await deleteBuild(b.build).catch(() => {});
            await refresh();
            setBusy(false);
          }}
        >
          Delete all cached models
        </button>
      )}
    </section>
  );
}

export function Verify() {
  const caps = useCaps();
  const state = useAppState();
  const profile = activeProfile(state);
  const hasF16 = caps?.gpu.kind === "ok" ? caps.gpu.hasF16 : false;
  const webgpu = caps?.gpu.kind === "ok";
  // The engine follows the selected profile: WebLLM for a GPU profile, llama.cpp for a CPU one.
  const backend: Backend = profile ? profileBackend(profile) : webgpu ? "webgpu" : "cpu";
  const cpu = backend === "cpu";
  const engineReady = cpu ? cpuSimdSupported() : webgpu;
  const verifiable = verifiableModels(backend);
  const mobile = caps?.env.mobile ?? false;
  const [modelSel, setModelId] = useState<string | null>(null);
  const modelId = modelSel && verifiable.some((x) => x.id === modelSel) ? modelSel : defaultVerifyModel(backend, mobile);
  const m = modelById(modelId)!;
  const defaultQuant = verifyQuantFor(m, hasF16, "q4f16_1", backend) ?? (cpu ? "gguf_q4_0" : "q4f32_1");
  const [quantSel, setQuant] = useState<QuantId | null>(null);
  const quant: QuantId = quantSel && m.engine[quantSel] && quantIdsFor(backend).includes(quantSel) ? quantSel : defaultQuant;
  const [buckets, setBuckets] = useState<number[]>([128]);
  const [G, setG] = useState(64);
  const [trials, setTrials] = useState(3);
  const [ctx, setCtx] = useState(1024);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ fraction: 0, text: "" });
  const [outcome, setOutcome] = useState<VerifyOutcome | null>(null);
  const [confirmDownload, setConfirmDownload] = useState(false);
  const [cached, setCached] = useState<boolean | null>(null);
  const abort = useRef<AbortController | null>(null);
  const build = m.engine[quant];
  const needsF16 = !cpu && (build?.requiresF16 || QUANTS[quant].compute === "f16");

  useEffect(() => {
    setCached(null);
    if (build) void isBuildCached(build).then(setCached);
  }, [build?.modelId, outcome]);

  const mem = memoryEstimate(m, quant, ctx, ctx, 1, cpu ? 512 : 1024);
  const limits = caps?.env.limits ?? {};
  const tooBig = !cpu && limits.maxStorageBufferBindingSize !== undefined && mem.largestTensor > limits.maxStorageBufferBindingSize;
  const largeForPhone = mobile && mem.total > (cpu ? 0.8e9 : 1.2e9);
  const runs = state.runs;
  const cal = calibrationFor(profile, runs);
  const worst = summarizeErrors(runs.filter((r) => r.profileId === profile?.id));
  const usable = buckets.filter((b) => b + G + 64 <= ctx);

  const nativeProfile = profile ? profileCpuEngine(profile) === "native" : false;
  const go = async () => {
    if (!profile || !build || nativeProfile) return;
    if (!cached && connectionKind() !== "wifi-or-wired" && !confirmDownload) {
      setConfirmDownload(true);
      return;
    }
    setConfirmDownload(false);
    abort.current = new AbortController();
    setRunning(true);
    setOutcome(null);
    const res = await startVerify({
      model: m,
      quant,
      buckets: usable,
      genTokens: G,
      trials,
      contextWindow: ctx,
      profile,
      signal: abort.current.signal,
      onProgress: (p) => setProgress({ fraction: p.fraction, text: p.text }),
    });
    setOutcome(res);
    setRunning(false);
  };

  return (
    <>
      <div class="page-head">
        <h1>Verify with a real model</h1>
        <p>
          Downloads a small language model, runs it on this device (on the GPU with WebLLM, or on the CPU with llama.cpp) and compares measured
          TTFT and decode speed with the prediction made from your ceilings before the measured trials.
        </p>
      </div>
      {caps && <GpuStateNotice caps={caps} />}
      {profile && profileCpuEngine(profile) === "native" && (
        <Notice kind="warn" title="The active profile was measured natively">
          <p class="small">
            Native ceilings describe llama.cpp as Ollama runs it, not the WebAssembly build this screen uses, so this comparison would mix the two. Check
            native predictions against real Ollama runs in the <a href={href("profiler")}>AI profiler</a>, or measure the CPU through WebAssembly on the{" "}
            <a href={href("measure")}>Measure</a> screen to verify here.
          </p>
        </Notice>
      )}
      {state.inFlightRun && !running && (
        <Notice kind="warn" title="The last run did not finish">
          <p class="small">
            A run of {modelById(state.inFlightRun.modelId)?.name ?? state.inFlightRun.modelId} ({state.inFlightRun.quant}) started at{" "}
            {new Date(state.inFlightRun.startedAt).toLocaleTimeString()} never completed. The tab was probably closed or killed, which on phones usually
            means it ran out of memory. Try a smaller model or a shorter context window.
          </p>
          <button class="btn secondary small" type="button" onClick={() => setState((s) => ({ ...s, inFlightRun: null }))}>
            Dismiss
          </button>
        </Notice>
      )}
      {mobile && (
        <Notice kind="info" title="Untested on a real device">
          <p class="small">The developer has not yet run this step on a real phone. If it fails, the error and your device details are useful feedback.</p>
        </Notice>
      )}
      <ProfilePicker />

      {profile && caps && !engineReady && (
        <Notice kind="warn" title={cpu ? "The CPU engine cannot run in this window" : "This profile is for a GPU, but WebGPU is not available here"}>
          <p class="small">
            {cpu ? "It needs WebAssembly SIMD." : "Measure the CPU and pick that profile: Verify then runs llama.cpp on the CPU instead."}{" "}
            <a href={href("measure")}>Go to Measure</a>.
          </p>
        </Notice>
      )}

      {engineReady && profile && (
        <section class="panel" aria-labelledby="cfg-h">
          <h2 id="cfg-h">Run setup</h2>
          <p class="small muted">
            {cpu
              ? `Engine: llama.cpp on the CPU (wllama), ${cpuThreads()} thread${cpuThreads() === 1 ? "" : "s"}${wllamaNeedsCompat() ? `, compatibility build (slower: ${engineName()} here lacks JSPI or Memory64)` : ""}.${cpuThreads() === 1 && singleThreadReason() ? ` ${singleThreadReason()}` : ""}`
              : "Engine: WebLLM on the GPU (WebGPU)."}
          </p>
          <div class="fields">
            <Field label="Model" id="vmodel">
              <select
                id="vmodel"
                value={modelId}
                disabled={running}
                onChange={(e) => {
                  setModelId((e.target as HTMLSelectElement).value);
                  setQuant(null);
                }}
              >
                {verifiable.map((x) => (
                  <option value={x.id}>{x.name}</option>
                ))}
              </select>
            </Field>
            <Field
              label="Build"
              id="vquant"
              hint={cpu ? "llama.cpp GGUF files: 4-bit is smaller and usually faster." : hasF16 ? "f16 builds need the shader-f16 feature (available here)." : "No shader-f16 here: only f32 builds can run."}
            >
              <select id="vquant" value={quant} disabled={running} onChange={(e) => setQuant((e.target as HTMLSelectElement).value as QuantId)}>
                {quantIdsFor(backend)
                  .filter((q) => m.engine[q])
                  .map((q) => (
                  <option value={q} disabled={!cpu && !hasF16 && (m.engine[q]!.requiresF16 || QUANTS[q].compute === "f16")}>
                    {QUANTS[q].label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Generated tokens (G)" id="vg">
              <NumberInput id="vg" value={G} min={16} max={256} step={1} onChange={(v) => setG(Math.round(v))} />
            </Field>
            <Field label="Measured trials" id="vt" hint="After one discarded warm-up.">
              <NumberInput id="vt" value={trials} min={3} max={7} step={1} onChange={(v) => setTrials(Math.round(v))} />
            </Field>
            <Field label="Context window" id="vctx" hint="Smaller uses less KV memory.">
              <select id="vctx" value={ctx} disabled={running} onChange={(e) => setCtx(Number((e.target as HTMLSelectElement).value))}>
                {[512, 1024, 2048].map((c) => (
                  <option value={c}>{c} tokens</option>
                ))}
              </select>
            </Field>
          </div>
          <fieldset style={{ marginTop: 12 }}>
            <legend class="small">Prompt lengths</legend>
            <div class="row">
              {PROMPT_BUCKETS.map((b) => (
                <label class="check small">
                  <input
                    type="checkbox"
                    checked={buckets.includes(b)}
                    disabled={running || b + G + 64 > ctx}
                    onChange={(e) => setBuckets((cur) => ((e.target as HTMLInputElement).checked ? [...cur, b].sort((x, y) => x - y) : cur.filter((x) => x !== b)))}
                  />
                  ≈{b} tokens
                </label>
              ))}
            </div>
          </fieldset>
          <div class="inset small" style={{ marginTop: 12 }}>
            <div>
              Download: <b>{build?.downloadBytes ? bytes(build.downloadBytes) : "unknown"}</b> {cached === true ? "(already cached, no download)" : cached === false ? "(not cached yet)" : ""}
            </div>
            <div>
              Predicted {cpu ? "" : "GPU "}memory at {ctx} tokens: {bytes(mem.total)} (weights {bytes(mem.weights)}, KV {bytes(cpu ? mem.kvStatic : mem.kvPaged)},
              scratch ≈{bytes(mem.scratch)})
            </div>
            <div>Engine build: {build?.modelId}</div>
          </div>
          {needsF16 && !hasF16 && (
            <Notice kind="bad" title="This build needs shader-f16">
              <p class="small">Choose a 4-bit fp32-scale build.</p>
            </Notice>
          )}
          {tooBig && (
            <Notice kind="bad" title="Will not fit">
              <p class="small">The largest tensor ({bytes(mem.largestTensor)}) exceeds this device's maxStorageBufferBindingSize.</p>
            </Notice>
          )}
          {largeForPhone && (
            <Notice kind="warn" title="Large for a phone">
              <p class="small">This needs about {bytes(mem.total)} of memory, which a small device may not spare. Start with {cpu ? "SmolLM2-135M" : "SmolLM2-360M"}.</p>
            </Notice>
          )}
          {confirmDownload && (
            <Notice kind="warn" title="Download on a cellular or unknown connection?">
              <p class="small">This will download {build?.downloadBytes ? bytes(build.downloadBytes) : "the model"}. It is stored for next time.</p>
              <div class="row">
                <button class="btn small" type="button" onClick={go}>
                  Download and run
                </button>
                <button class="btn secondary small" type="button" onClick={() => setConfirmDownload(false)}>
                  Not now
                </button>
              </div>
            </Notice>
          )}
          {!running && !confirmDownload && (
            <button class="btn" type="button" style={{ marginTop: 12 }} disabled={!build || nativeProfile || (needsF16 && !hasF16) || tooBig || usable.length === 0} onClick={go}>
              Run {usable.length} prompt length{usable.length === 1 ? "" : "s"}
            </button>
          )}
        </section>
      )}

      {running && (
        <section class="panel" aria-live="polite" aria-labelledby="vprog-h">
          <h2 id="vprog-h">Running…</h2>
          <div class="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress.fraction * 100)} aria-label="Verify progress">
            <span style={{ width: `${Math.round(progress.fraction * 100)}%` }} />
          </div>
          <p class="small" style={{ marginTop: 8 }}>
            {progress.text}
          </p>
          <button class="btn danger" type="button" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        </section>
      )}
      {outcome?.cancelled && (
        <Notice kind="warn" title="Run stopped">
          <p class="small">Nothing from this run was saved.</p>
        </Notice>
      )}
      {outcome?.error && (
        <Notice kind="bad" title="Run failed">
          <p class="small">{explainEngineError(outcome.error)}</p>
          <p class="small faint">{outcome.error}</p>
        </Notice>
      )}

      {worst && (
        <section class="panel" aria-labelledby="sum-h">
          <h2 id="sum-h">Predicted vs measured</h2>
          <PredVsMeas runs={runs.filter((r) => r.profileId === profile?.id)} />
          <p class="small" style={{ marginTop: 8 }}>
            Largest error on this profile: <b>{worst.phase === "prefill" ? "TTFT" : "decode speed"}</b>, {pct(worst.err)} for {worst.worst.engineModelId} at{" "}
            {worst.worst.promptTokens} prompt tokens.{" "}
            {cal
              ? `Calibrated model (α = ${sig(cal.fit.alpha, 3)}, τ = ${dur(cal.fit.tau)}, ${cal.runs} runs): leave-one-run-out median error TTFT ${cal.looMedianAbs.ttft === null ? "–" : pct(cal.looMedianAbs.ttft)}, decode ${cal.looMedianAbs.tpot === null ? "–" : pct(cal.looMedianAbs.tpot)}.`
              : "A calibrated prediction appears after 3 runs on this profile."}
          </p>
          <Why title="Why might pure and calibrated disagree?">
            <p class="small">
              The pure prediction uses only measured ceilings and the model's equations. The calibrated one fits two numbers on your own runs: an
              efficiency factor α (how much of the ceilings the engine reaches) and a fixed per-pass overhead τ. Each run is predicted from a fit on
              the other runs (leave-one-out), so a good calibrated score is earned, not memorized.
            </p>
          </Why>
        </section>
      )}

      {(outcome?.runs.length ? outcome.runs : runs.filter((r) => r.profileId === profile?.id).slice(0, 6)).map((r, i) => (
        <RunCard run={r} profile={profile} allRuns={runs} cal={cal} open={i === 0 && Boolean(outcome?.runs.length)} />
      ))}

      {runs.length > 0 && (
        <p class="small">
          <a href={href("recommend")}>Next: recommend a configuration</a>. Runs are stored only on this PC.
        </p>
      )}
      <CacheManager webgpu={Boolean(webgpu)} />
    </>
  );
}
