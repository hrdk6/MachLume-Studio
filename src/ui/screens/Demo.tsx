import { useEffect, useRef, useState } from "preact/hooks";
import { connectionKind } from "../../bench/capabilities";
import type { Backend, BenchResult, DeviceProfile } from "../../bench/types";
import { cpuSimdSupported } from "../../cpu/suite";
import type { VerifiedRun } from "../../engine/types";
import { defaultVerifyModel, modelById, verifyQuantFor } from "../../model/catalog";
import { analyzeRun } from "../../model/errors";
import { predict, type Prediction } from "../../model/predict";
import { QUANTS } from "../../model/quant";
import { activeProfile, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { bytes, dur, pct, sig } from "../format";
import { href } from "../router";
import { runMeasurement } from "../measureRun";
import { liveRoofs, profileRoofs } from "../roofs";
import { shareCardPng, shareCardSvg, shareOrDownload } from "../shareCard";
import { explainEngineError, isBuildCached, startVerify } from "../verifyRun";
import { Notice } from "../components/bits";
import { GpuStateNotice } from "../components/GpuStateNotice";
import { RooflineChart, type ChartPoint } from "../components/RooflineChart";
import { RunCard } from "../components/RunCard";

type Stage = "idle" | "measure" | "predict" | "confirm" | "verify" | "done" | "error" | "cancelled";
const DEMO_P = 128;
const DEMO_G = 64;

/** One tap: Measure -> Predict (shown before running) -> Verify a small model -> results card. */
export function Demo(props: { autostart: boolean }) {
  const caps = useCaps();
  const state = useAppState();
  const [stage, setStage] = useState<Stage>("idle");
  const [text, setText] = useState("");
  const [fraction, setFraction] = useState(0);
  const [profile, setProfile] = useState<DeviceProfile | null>(null);
  const [prediction, setPrediction] = useState<Prediction | null>(null);
  const [run, setRun] = useState<VerifiedRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shareMsg, setShareMsg] = useState<string | null>(null);
  const [liveResults, setLiveResults] = useState<BenchResult[]>([]);
  const abort = useRef<AbortController | null>(null);
  const hasF16 = caps?.gpu.kind === "ok" ? caps.gpu.hasF16 : false;
  // The GPU when WebGPU works, otherwise the CPU: every device gets the whole demo.
  const backend: Backend | null = !caps ? null : caps.gpu.kind === "ok" ? "webgpu" : cpuSimdSupported() ? "cpu" : null;
  const unit = backend === "cpu" ? "CPU" : "GPU";
  const model = modelById(defaultVerifyModel(backend ?? "webgpu", caps?.env.mobile ?? false))!;
  const quant = verifyQuantFor(model, hasF16, "q4f16_1", backend ?? "webgpu") ?? "q4f32_1";
  const build = model.engine[quant]!;

  const verify = async (p: DeviceProfile) => {
    setStage("verify");
    const res = await startVerify({
      model,
      quant,
      buckets: [DEMO_P],
      genTokens: DEMO_G,
      trials: 3,
      contextWindow: 1024,
      profile: p,
      signal: abort.current!.signal,
      onProgress: (x) => {
        setText(x.text);
        setFraction(x.fraction);
      },
    });
    if (res.cancelled) return setStage("cancelled");
    if (res.error) {
      setError(`${explainEngineError(res.error)} (${res.error})`);
      return setStage("error");
    }
    setRun(res.runs[0] ?? null);
    setStage("done");
  };

  const start = async () => {
    if (!caps || !backend) return;
    abort.current = new AbortController();
    setError(null);
    setRun(null);
    setProfile(null);
    setPrediction(null);
    setLiveResults([]);
    setStage("measure");
    const m = await runMeasurement(
      caps,
      {
        reps: state.settings.benchReps,
        budgetS: state.settings.benchBudgetS,
        signal: abort.current.signal,
        onProgress: (x) => {
          setText(x.label);
          setFraction(x.fraction);
          if (x.result) setLiveResults((l) => [...l, x.result!]);
        },
      },
      backend,
    );
    if (m.output?.cancelled) return setStage("cancelled");
    if (!m.profile) {
      setError(m.error?.message ?? "The measurement did not complete.");
      return setStage("error");
    }
    setProfile(m.profile);
    setPrediction(predict(model, quant, m.profile.ceilings, { promptTokens: DEMO_P, genTokens: DEMO_G, kvContext: DEMO_P + DEMO_G, batch: 1 }));
    setStage("predict");
    const cached = await isBuildCached(build);
    if (!cached && connectionKind() !== "wifi-or-wired") return setStage("confirm");
    await verify(m.profile);
  };

  useEffect(() => {
    if (props.autostart && backend && stage === "idle") void start();
  }, [caps]);

  const running = stage === "measure" || stage === "predict" || stage === "verify";
  const shown = profile ?? activeProfile(state);
  const analysis = run && profile ? analyzeRun(run, profile, state.runs) : null;
  const steps: [Stage[], string][] = [
    [["measure"], `Measure the ${unit}`],
    [["predict", "confirm"], "Predict before running"],
    [["verify"], "Run a real model"],
    [["done"], "Compare"],
  ];
  const order: Stage[] = ["measure", "predict", "confirm", "verify", "done"];

  // Whole-phase operating points: predicted before the run, measured after it, on the same roofline.
  const points: ChartPoint[] = [];
  if (profile && prediction) {
    const P = run?.promptTokens ?? DEMO_P;
    const pr = run ? predict(model, quant, profile.ceilings, { promptTokens: P, genTokens: DEMO_G, kvContext: P + DEMO_G, batch: 1 }) : prediction;
    const pre = { x: pr.prefill.flops / pr.prefill.bytes, f: pr.prefill.flops };
    const dec = { x: pr.decode.flops / pr.decode.bytes, f: pr.decode.flops };
    points.push({ id: "p-pre", label: "prefill, predicted", kind: "pred", x: pre.x, y: pre.f / pr.ttftS / 1e9 });
    points.push({ id: "p-dec", label: "decode, predicted", kind: "pred", x: dec.x, y: (dec.f * pr.decodeTps) / 1e9 });
    if (run) {
      points.push({ id: "m-pre", label: "prefill, measured", kind: "meas", x: pre.x, y: pre.f / run.ttft.median / 1e9 });
      points.push({ id: "m-dec", label: "decode, measured", kind: "meas", x: dec.x, y: (dec.f * run.decodeTps.median) / 1e9 });
    }
  }
  const caption =
    stage === "measure" ? text : stage === "done" ? "Predicted (circles) and measured (diamonds)" : profile ? "Predicted operating points" : "Ready";

  return (
    <>
      <div class="page-head">
        <h1>Full demo</h1>
        <p>
          Measures this {unit}, predicts how fast {model.name} ({QUANTS[quant].label}) will run, then runs it and compares. Takes about one to two
          minutes and downloads {bytes(build.downloadBytes ?? 0)} once.
        </p>
      </div>
      {caps && <GpuStateNotice caps={caps} />}

      <div class="demo-grid">
        <div class="demo-screen">
          <RooflineChart
            title="Demo roofline"
            caption={caption}
            roofs={profile ? profileRoofs(profile) : liveRoofs(liveResults)}
            points={points}
            live={stage === "measure"}
            empty={backend ? "Press start: the roofline draws itself as each ceiling is measured" : "This browser can measure neither the GPU nor the CPU"}
          />
            </div>
        <div class="demo-steps">
      <ol class="pipeline" aria-label="Demo progress">
        {steps.map(([st, label], i) => {
          const cur = order.indexOf(stage);
          const done = stage === "done" || st.every((s) => order.indexOf(s) < cur && cur >= 0);
          const active = st.includes(stage);
          return (
            <li class={done ? "done" : ""} aria-current={active ? "step" : undefined}>
              <span class="n" aria-hidden="true">
                {i + 1}
              </span>
              <div>
                <b>{label}</b>
                {active && running && <div class="small muted">{text}</div>}
              </div>
            </li>
          );
        })}
      </ol>

      {(stage === "idle" || stage === "cancelled" || stage === "error") && backend && (
        <button class="btn" type="button" onClick={start}>
          {stage === "idle" ? "Start the demo" : "Start again"}
        </button>
      )}
      {running && (
        <section class="panel" aria-live="polite">
          <div class="progress" role="progressbar" aria-label="Demo progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
            <span style={{ width: `${Math.round(fraction * 100)}%` }} />
          </div>
          <p class="small" style={{ marginTop: 8 }}>
            {text}
          </p>
          <button class="btn danger" type="button" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        </section>
      )}
        </div>
      </div>
      {stage === "cancelled" && (
        <Notice kind="warn" title="Demo stopped">
          <p class="small">Nothing from the interrupted step was saved.</p>
        </Notice>
      )}
      {stage === "error" && (
        <Notice kind="bad" title="The demo stopped">
          <p class="small">{error}</p>
        </Notice>
      )}

      {prediction && (stage === "predict" || stage === "confirm" || stage === "verify" || stage === "done") && (
        <section class="panel" aria-labelledby="dp-h">
          <h2 id="dp-h">Prediction, made before the model runs</h2>
          <p class="small">
            {model.name}, prompt ≈{DEMO_P} tokens, {DEMO_G} generated: TTFT <b>{dur(prediction.ttftS)}</b>, decode <b>{sig(prediction.decodeTps)} tok/s</b>{" "}
            (pure roofline on the ceilings just measured).
          </p>
        </section>
      )}
      {stage === "confirm" && (
        <Notice kind="warn" title="Download the model?">
          <p class="small">
            This downloads {bytes(build.downloadBytes ?? 0)} on a cellular or unknown connection. It is stored in this browser for next time.
          </p>
          <div class="row">
            <button class="btn small" type="button" onClick={() => profile && verify(profile)}>
              Download and run
            </button>
            <button class="btn secondary small" type="button" onClick={() => setStage("cancelled")}>
              Not now
            </button>
          </div>
        </Notice>
      )}

      {stage === "done" && run && profile && analysis && (
        <>
          <section class="panel" aria-labelledby="res-card-h">
            <h2 id="res-card-h">Result</h2>
            <RooflineChart title={`Roofline of ${profile.label}`} roofs={profileRoofs(profile)} />
            <div class="readouts" style={{ marginTop: 12 }}>
              <div class="readout meas">
                <div class="label">TTFT, measured</div>
                <div class="value">
                  {sig(run.ttft.median * 1e3)}
                  <span class="unit">ms</span>
                </div>
                <div class="spread">predicted {sig(run.predicted.ttftS * 1e3)} ms ({pct(analysis.ttftErr)})</div>
              </div>
              <div class="readout meas">
                <div class="label">Decode, measured</div>
                <div class="value">
                  {sig(run.decodeTps.median)}
                  <span class="unit">tok/s</span>
                </div>
                <div class="spread">predicted {sig(run.predicted.decodeTps)} tok/s ({pct(analysis.decodeErr)})</div>
              </div>
            </div>
            <p class="small" style={{ marginTop: 10 }}>
              Main reasons the prediction is off, from the measured evidence:{" "}
              {analysis.hypotheses
                .filter((h) => h.verdict === "supported")
                .map((h) => h.title.toLowerCase())
                .slice(0, 3)
                .join("; ") || "none of the tested causes stands out"}
              .
            </p>
            <div class="row">
              <button
                class="btn secondary"
                type="button"
                onClick={async () => {
                  try {
                    const how = await shareOrDownload(await shareCardPng(shareCardSvg(profile, run)));
                    setShareMsg(how === "shared" ? "Shared." : "Saved machlume-studio.png.");
                  } catch (e) {
                    setShareMsg(`Could not create the image: ${(e as Error).message}`);
                  }
                }}
              >
                Share result card
              </button>
              <a class="btn secondary" href={href("fleet")}>
                Add to the fleet
              </a>
            </div>
            {shareMsg && <p class="small muted">{shareMsg}</p>}
          </section>
          <RunCard run={run} profile={profile} allRuns={state.runs} cal={null} open />
        </>
      )}
      {stage === "idle" && shown && (
        <p class="small muted">
          A previous profile exists ({shown.label}); the demo measures again so the prediction uses fresh ceilings.
        </p>
      )}
    </>
  );
}
