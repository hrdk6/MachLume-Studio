import { activeProfile, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { href } from "../router";
import { Notice } from "../components/bits";
import { RooflineChart } from "../components/RooflineChart";
import { profileRoofs } from "../roofs";
import { GpuStateNotice } from "../components/GpuStateNotice";

export function Home() {
  const state = useAppState();
  const caps = useCaps();
  const profile = activeProfile(state);
  const lastRun = state.runs[0];

  const steps = [
    { n: 1, title: "Measure", text: "Time compute, memory bandwidth and dispatch overhead on this GPU.", done: profile?.source === "measured", to: "measure" as const },
    { n: 2, title: "Predict", text: "Turn those ceilings into TTFT and decode speed for a model, before running it.", done: false, to: "predict" as const },
    { n: 3, title: "Verify", text: "Run a real small model here and compare the prediction with what happened.", done: state.runs.length > 0, to: "verify" as const },
    { n: 4, title: "Recommend", text: "Pick a model and quantization that fits your memory and speed limits.", done: false, to: "recommend" as const },
  ];

  return (
    <>
      <div class="hero-plot">
        <RooflineChart
          title={profile ? `Roofline of ${profile.label}` : "Empty roofline"}
          roofs={profile ? profileRoofs(profile) : []}
          empty="Measure this device to draw its roofline"
        />
      </div>
      <h1 class="hero-title">How fast will an LLM run on this device, and why?</h1>
      <p class="muted">
        Roofline Lab measures your GPU from inside the browser, predicts LLM speed from those measurements, then runs a real model to check
        the prediction. When the prediction is wrong, it shows by how much and the likely reason.
      </p>
      {caps && caps.gpu.kind !== "ok" && <GpuStateNotice caps={caps} />}
      <div class="row" style={{ margin: "18px 0" }}>
        <a class="btn" href={href("demo")}>
          Run the full demo
        </a>
        <a class="btn secondary" href={href("measure")}>
          Measure only
        </a>
      </div>
      <ol class="pipeline" aria-label="The four steps">
        {steps.map((s) => (
          <li class={s.done ? "done" : ""}>
            <span class="n" aria-hidden="true">
              {s.n}
            </span>
            <div>
              <a href={href(s.to)}>
                <b>{s.title}</b>
              </a>
              {s.done && <span class="tag ok" style={{ marginLeft: 8 }}>done</span>}
              <div class="muted small">{s.text}</div>
            </div>
          </li>
        ))}
      </ol>
      {lastRun && (
        <Notice kind="info" title="Last verified run">
          <p class="small">
            {lastRun.engineModelId}, prompt {lastRun.promptTokens} tokens. See <a href={href("verify")}>Verify</a> for predicted vs measured.
          </p>
        </Notice>
      )}
      <p class="small muted">
        The demo downloads about 200 MB of model weights once (cached afterwards) and keeps the GPU busy for roughly a minute. Everything stays
        on this device unless you choose to share results with the fleet. <a href={href("about")}>Methodology and privacy</a>.
      </p>
    </>
  );
}
