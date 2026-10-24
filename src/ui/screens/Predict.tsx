import { useMemo, useState } from "preact/hooks";
import { paramCounts } from "../../model/arch";
import { MODELS, modelById } from "../../model/catalog";
import { fitCheck, memoryEstimate } from "../../model/memory";
import { CPU_PREFILL_CHUNK, DEFAULT_OVERHEAD, DEFAULT_PREFILL_CHUNK, predict } from "../../model/predict";
import { QUANTS, quantIdsFor } from "../../model/quant";
import { profileBackend, profileCpuEngine } from "../../bench/types";
import { calibratedPrediction } from "../../desktop/calibration";
import { fitText } from "./desktop/RunPrediction";
import { useOllamaCalibration } from "./desktop/useCalibration";
import { calibrated, calibrationFor, countedOverhead } from "../../model/runs";
import type { QuantId } from "../../model/types";
import { activeProfile, setState, useAppState } from "../../state/store";
import { bytes, dur, params as fmtParams, pct, sig } from "../format";
import { href } from "../router";
import { roofsFor } from "../roofs";
import { Field, Notice, NumberInput, Readout, Segmented, SourceTag, Why } from "../components/bits";
import { OpTable, segmentsOf } from "../components/OpTable";
import { ProfilePicker } from "../components/ProfilePicker";
import { RooflineChart, type ChartPoint } from "../components/RooflineChart";
import { StackedBar } from "../components/StackedBar";

export function Predict() {
  const state = useAppState();
  const profile = activeProfile(state);
  const [modelId, setModelId] = useState("qwen2.5-0.5b");
  const [quantSel, setQuant] = useState<QuantId>("q4f16_1");
  const backend = profile ? profileBackend(profile) : "webgpu";
  const cpu = backend === "cpu";
  const quants = quantIdsFor(backend);
  // The formats on offer follow the profile: WebLLM builds for a GPU profile, GGUF files for a CPU one.
  const quant: QuantId = quants.includes(quantSel) ? quantSel : quants[0]!;
  const [P, setP] = useState(128);
  const [G, setG] = useState(64);
  const [ctxOverride, setCtx] = useState<number | null>(null);
  const [batch, setBatch] = useState(1);
  const [useCounted, setUseCounted] = useState(false);
  const m = modelById(modelId)!;
  const kvContext = ctxOverride ?? P + G;
  const counted = countedOverhead(state.runs);
  const overhead = useCounted && counted ? counted : DEFAULT_OVERHEAD;

  const result = useMemo(
    () => (profile ? predict(m, quant, profile.ceilings, { promptTokens: P, genTokens: G, kvContext, batch }, overhead) : null),
    [profile, m, quant, P, G, kvContext, batch, overhead],
  );
  const mem = memoryEstimate(m, quant, kvContext, Math.max(kvContext, m.engine[quant]?.defaultContext ?? 4096), batch);
  const fit = fitCheck(mem, profile?.env.limits ?? {}, state.settings.ramGB, backend);
  const cal = calibrationFor(profile, state.runs);
  // A native profile is calibrated against the Ollama runs saved in the AI profiler, not against Verify runs.
  const nativeProfile = profile && profileCpuEngine(profile) === "native" ? profile : undefined;
  const ollamaCal = useOllamaCalibration(nativeProfile);
  const nativeCal = ollamaCal && result ? calibratedPrediction(ollamaCal, { prefillS: result.prefill.roofS, decodeS: result.decode.roofS }) : null;
  const build = m.engine[quant];
  const noF16 = profile?.source === "measured" && QUANTS[quant].compute === "f16" && !profile.env.features.includes("shader-f16");

  const points: ChartPoint[] = result
    ? [
        ...result.decode.ops
          .filter((o) => o.flops > 0)
          .map((o) => ({ id: `d-${o.op}`, label: `decode ${o.label}`, x: o.intensity, y: o.flops / o.timeS / 1e9, kind: "pred" as const, bound: o.bound })),
        ...result.prefill.ops
          .filter((o) => o.flops > 0 && o.op !== "lm_head")
          .map((o) => ({ id: `p-${o.op}`, label: `prefill ${o.label}`, x: o.intensity, y: o.flops / o.timeS / 1e9, kind: "pred" as const, bound: o.bound })),
      ]
    : [];

  const tpot = result ? 1 / result.decodeTps : NaN;
  const e2e = result ? result.ttftS + (G - 1) * tpot : NaN;

  return (
    <>
      <div class="page-head">
        <h1>Predict before you run</h1>
        <p>
          Turns the measured ceilings into time-to-first-token and decode speed for a model, op by op, using the roofline model. Nothing is fitted
          in the pure prediction.
        </p>
      </div>
      <ProfilePicker />

      <section class="panel" aria-labelledby="inputs-h">
        <h2 id="inputs-h">Workload</h2>
        <div class="fields">
          <Field label="Model" id="model">
            <select id="model" value={modelId} onChange={(e) => setModelId((e.target as HTMLSelectElement).value)}>
              {MODELS.map((x) => (
                <option value={x.id}>
                  {x.name} ({fmtParams(paramCounts(x).total)})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Prompt tokens (P)" id="P" hint="Prefill length; sets TTFT.">
            <NumberInput id="P" value={P} min={1} max={m.maxContext} step={1} onChange={(v) => setP(Math.round(v))} />
          </Field>
          <Field label="Generated tokens (G)" id="G">
            <NumberInput id="G" value={G} min={2} max={4096} step={1} onChange={(v) => setG(Math.round(v))} />
          </Field>
          <Field label="KV context for memory" id="ctx" hint={`Default P + G = ${P + G}`}>
            <NumberInput id="ctx" value={kvContext} min={1} max={m.maxContext} step={1} onChange={(v) => setCtx(Math.round(v))} />
          </Field>
        </div>
        <div style={{ marginTop: 12 }}>
          <span class="small muted" style={{ fontWeight: 600, marginRight: 10 }}>
            Quantization
          </span>
          <Segmented label="Quantization" value={quant} onChange={setQuant} options={quants.map((q) => ({ value: q, label: QUANTS[q].label }))} />
        </div>
        <details class="why" style={{ marginTop: 12 }}>
          <summary>Advanced</summary>
          <div class="body">
            <div class="fields">
              <Field label="Batch size" id="batch" hint="Sequences decoded together. Weights are read once per step for the whole batch.">
                <NumberInput id="batch" value={batch} min={1} max={64} step={1} onChange={(v) => setBatch(Math.round(v))} />
              </Field>
              <Field label="RAM budget (GB)" id="ram" hint="Used for the memory check and by Recommend.">
                <NumberInput
                  id="ram"
                  value={state.settings.ramGB ?? 0}
                  min={0}
                  max={512}
                  step={0.5}
                  onChange={(v) => setState((s) => ({ ...s, settings: { ...s.settings, ramGB: v > 0 ? v : null } }))}
                />
              </Field>
            </div>
            {!cpu && (
            <label class="check small" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={useCounted} disabled={!counted} onChange={(e) => setUseCounted((e.target as HTMLInputElement).checked)} />
              {counted
                ? `Use the dispatch count measured in your Verify runs (${sig(counted.dispatchesPerLayer, 3)} per layer, ${counted.runs} run${counted.runs > 1 ? "s" : ""}) instead of the default ${DEFAULT_OVERHEAD.dispatchesPerLayer}`
                : `Dispatches per layer: default assumption ${DEFAULT_OVERHEAD.dispatchesPerLayer} (a Verify run counts the real number)`}
            </label>
            )}
          </div>
        </details>
      </section>

      {!build && (
        <Notice kind="info" title="Prediction only">
          <p class="small">
            {cpu ? `The catalog has no llama.cpp ${QUANTS[quant].label} file of ${m.name}` : `WebLLM has no ${quant} build of ${m.name}`}, so this
            configuration cannot be verified on a device. {m.notes}
          </p>
        </Notice>
      )}
      {noF16 && (
        <Notice kind="warn" title="This device cannot run f16 builds">
          <p class="small">
            The adapter does not expose <code>shader-f16</code>, so the engine refuses {quant} builds. The prediction below uses f32 ceilings; pick a
            *f32 scheme to see what would actually run.
          </p>
        </Notice>
      )}

      {result && profile && (
        <>
          <section class="panel" aria-labelledby="res-h">
            <h2 id="res-h">
              Prediction <SourceTag kind="pure" /> <SourceTag kind={profile.source === "measured" ? "measured" : profile.source} />
            </h2>
            <div class="readouts">
              <Readout
                kind="meas"
                label="Time to first token"
                value={result.ttftS * 1e3}
                unit="ms"
                tip="TTFT: prefill of the whole prompt plus sampling the first token. Grows with prompt length; compute-bound for long prompts."
              />
              <Readout
                kind="meas"
                label="Decode speed"
                value={result.decodeTps}
                unit="tok/s"
                tip="Tokens per second after the first, at the mean context length. Set mostly by how fast the weights stream from memory."
              />
              <Readout label="Time per output token" value={tpot * 1e3} unit="ms" tip="TPOT = 1 / decode speed. With TTFT it defines goodput: the requests that meet both latency targets." />
              <Readout label={`Time for ${G} tokens`} value={e2e} unit="s" tip="TTFT + (G − 1) × TPOT: what a user waits for the whole answer." />
            </div>
            {cal && (
              <div class="inset" style={{ marginTop: 12 }}>
                <p class="small" style={{ marginBottom: 4 }}>
                  <SourceTag kind="calibrated" /> From {cal.runs} verified runs on this profile (α = {sig(cal.fit.alpha, 3)}, τ = {dur(cal.fit.tau)}):{" "}
                  <b>TTFT {dur(calibrated(cal, result.prefill.roofS))}</b>, <b>decode {sig(1 / calibrated(cal, result.decode.roofS))} tok/s</b>.
                </p>
                <p class="small faint" style={{ margin: 0 }}>
                  Leave-one-run-out median error: TTFT {cal.looMedianAbs.ttft === null ? "–" : pct(cal.looMedianAbs.ttft)}, decode{" "}
                  {cal.looMedianAbs.tpot === null ? "–" : pct(cal.looMedianAbs.tpot)}.
                </p>
              </div>
            )}
            {nativeProfile && nativeCal && (
              <div class="inset" style={{ marginTop: 12 }}>
                <p class="small" style={{ marginBottom: 4 }}>
                  <SourceTag kind="calibrated" /> From the Ollama runs saved in the AI profiler ({ollamaCal!.models.join(", ")}):{" "}
                  {nativeCal.prefillS !== null && <b>TTFT {dur(nativeCal.prefillS)}</b>}
                  {nativeCal.prefillS !== null && nativeCal.decodeTps !== null && ", "}
                  {nativeCal.decodeTps !== null && <b>decode {sig(nativeCal.decodeTps)} tok/s</b>}.
                </p>
                <p class="small faint" style={{ margin: 0 }}>
                  Prefill {nativeCal.prefillFit ? `${fitText(nativeCal.prefillFit, "s")} (${nativeCal.prefillRuns} warm runs)` : `needs 3 warm runs`}; decode{" "}
                  {nativeCal.decodeFit ? `${fitText(nativeCal.decodeFit, "token")} (${nativeCal.decodeRuns} runs)` : "needs 3 runs"}. Fitted on other models' runs, so check
                  the grades in the profiler before leaning on it for this one.
                </p>
              </div>
            )}
            {nativeProfile && !nativeCal && (
              <p class="small faint" style={{ marginTop: 10 }}>
                A calibrated prediction appears after 3 Ollama runs are saved in the <a href={href("profiler")}>AI profiler</a>.
              </p>
            )}
            {!cal && !nativeProfile && (
              <p class="small faint" style={{ marginTop: 10 }}>
                A calibrated prediction appears after 3 verified runs on this profile (<a href={href("verify")}>Verify</a>).
              </p>
            )}
          </section>

          <section class="panel" aria-labelledby="bd-h">
            <h2 id="bd-h">Where the time goes</h2>
            <div class="screen bars">
              <StackedBar title="Decode, per token" segments={segmentsOf(result.decode)} />
              <StackedBar title="Prefill (TTFT)" segments={segmentsOf(result.prefill)} />
              <div class="legend">
                <span>
                  <span class="sw" style={{ background: "var(--mem)", color: "var(--mem)" }} />
                  memory-bound
                </span>
                <span>
                  <span class="sw" style={{ background: "var(--comp)", color: "var(--comp)" }} />
                  compute-bound
                </span>
                {!cpu && (
                  <span>
                    <span class="sw" style={{ background: "var(--ink-3)" }} />
                    launch and sync overhead ({result.decode.dispatches} dispatches per forward)
                  </span>
                )}
              </div>
            </div>
            <h3 style={{ marginTop: 16 }}>Decode, one token at context {sig(P + G / 2, 4)}</h3>
            <OpTable phase={result.decode} caption="Per operation class, batch 1. Bound = the side of the roofline that limits it." />
            <h3 style={{ marginTop: 16 }}>Prefill, {P} tokens</h3>
            <OpTable
              phase={result.prefill}
              caption={`Weights are read once per chunk of up to ${cpu ? CPU_PREFILL_CHUNK : DEFAULT_PREFILL_CHUNK} tokens; the LM head runs for the last token only.`}
            />
          </section>

          <section class="panel" aria-labelledby="ov-h">
            <h2 id="ov-h">On this device's roofline</h2>
            <RooflineChart title={`Predicted operating points of ${m.name}`} roofs={roofsFor(profile, quant)} points={points} />
            <p class="small muted" style={{ marginTop: 8 }}>
              Each circle is one operation class at its predicted throughput. Decode ops cluster on the bandwidth slope; prefill matmuls move right
              with the prompt length until they hit the compute roof. Points are keyboard-focusable; the tables above hold the same numbers.
            </p>
          </section>

          <section class="panel" aria-labelledby="mem-h">
            <h2 id="mem-h">Memory</h2>
            <div class="readouts">
              <Readout label="Weights" value={mem.weights / 1e6} unit="MB" tip="Quantized weights incl. group scales, plus norm vectors at the model dtype." />
              <Readout label={`KV cache, paged (${kvContext} tok)`} value={mem.kvPaged / 1e6} unit="MB" tip="Allocated in 16-token pages as the sequence grows (PagedAttention): at most one partly empty page." />
              <Readout
                label="KV cache, static max"
                value={mem.kvStatic / 1e6}
                unit="MB"
                tip={cpu ? "llama.cpp, the CPU engine, reserves its whole context window up front." : "A naive engine reserves the full maximum context up front; the difference is internal fragmentation."}
              />
              <Readout label="Activation scratch" value={mem.scratch / 1e6} unit="MB" note="estimate" />
              <Readout label={cpu ? "Total (static KV)" : "Total (paged)"} value={mem.total / 1e6} unit="MB" />
            </div>
            <p class="small" style={{ marginTop: 10 }}>
              KV cache: {bytes(mem.kvPerToken)} per token. A static reservation for {Math.max(kvContext, build?.defaultContext ?? 4096)} tokens wastes{" "}
              <b>{bytes(mem.kvStaticWaste)}</b> at this context.{" "}
              {build?.vramMB !== undefined && <>WebLLM's own estimate for this build at its default {build.defaultContext}-token context: {sig(build.vramMB)} MB.</>}
              {cpu && build && <>The CPU engine reserves {build.defaultContext} tokens. Download: {bytes(build.downloadBytes ?? 0)}.</>}
            </p>
            {!fit.ok && (
              <Notice kind="bad" title="Does not fit">
                <ul class="small" style={{ margin: 0 }}>
                  {fit.reasons.map((r) => (
                    <li>{r}</li>
                  ))}
                </ul>
              </Notice>
            )}
          </section>

          <Why title="Why is prefill compute-bound and decode memory-bound?" course={{ chapter: "Ch 10, Fast LLM inference; Ch 11, Serving LLMs", lectures: "26–34" }}>
            <p class="small">
              Every decode step multiplies each weight matrix by one vector: about 2 FLOPs per weight, while every weight byte must come from memory.
              Prefill multiplies the same matrices by P vectors at once, so the same bytes feed P times more arithmetic. Intensity grows with P and
              prefill crosses the ridge point; decode never does at batch 1. Batching decode (Advanced) raises intensity the same way.
            </p>
          </Why>
          <Why title="What does quantization change in the model?" course={{ chapter: "Ch 17, NPUs, CPUs and GPUs (quantization)", lectures: "56–58" }}>
            {cpu ? (
              <p class="small">
                llama.cpp's Q4_0 stores 32 weights in 18 bytes (0.5625 B each) and Q8_0 in 34 bytes (1.0625 B). The CPU multiplies them directly with
                8-bit activations, so fewer bytes also means less arithmetic per weight, but unpacking 4-bit values costs extra instructions. On many
                CPUs 4-bit decode is limited by those instructions rather than by memory: compare the 4-bit dot rate with GEMV 4-bit on Measure.
              </p>
            ) : (
              <p class="small">
                Bytes per weight: {sig(0.5625)} B for 4-bit with fp16 scales (one 2-byte scale per 32 weights) instead of 2 B for fp16. Decode time
                falls almost in proportion, because decode is bandwidth-bound. FLOPs do not fall: the weights are unpacked and multiplied in fp16/fp32,
                which adds unpacking work that matters only where the GPU is short of compute.
              </p>
            )}
          </Why>
          <Why title="How does the KV cache scale?" course={{ chapter: "Ch 10, KV cache and PagedAttention", lectures: "26–29" }}>
            <p class="small">
              2 × layers × KV heads × head dim × bytes per element for every token, so it grows linearly with context and batch. Grouped-query
              attention divides it by the number of query heads sharing a KV head ({m.heads / m.kvHeads} for this model). Paging allocates it in small
              blocks on demand instead of reserving the maximum context.
            </p>
          </Why>
        </>
      )}
    </>
  );
}
