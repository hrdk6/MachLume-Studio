import { activeProfile, useAppState } from "../../state/store";
import { useCaps } from "../caps";
import { sig } from "../format";
import { href } from "../router";
import { RooflineChart } from "../components/RooflineChart";
import { profileRoofs } from "../roofs";
import { GpuStateNotice } from "../components/GpuStateNotice";

export function Home() {
  const state = useAppState();
  const caps = useCaps();
  const profile = activeProfile(state);
  const lastRun = state.runs[0];

  const steps = [
    { n: 1, title: "Measure", text: "Time compute and memory bandwidth on this device's GPU, or on its CPU when there is no WebGPU.", done: profile?.source === "measured", to: "measure" as const },
    { n: 2, title: "Predict", text: "Turn those ceilings into time-to-first-token and decode speed, before anything runs.", done: Boolean(profile), to: "predict" as const },
    { n: 3, title: "Verify", text: "Run a real small model here and see how far off the prediction was, and why.", done: state.runs.length > 0, to: "verify" as const },
    { n: 4, title: "Recommend", text: "Pick the model and quantization that fit your memory and speed limits.", done: false, to: "recommend" as const },
  ];
  const next = steps.find((s) => !s.done)?.n;

  return (
    <>
      <section class="hero">
        <div class="hero-text">
          <div class="eyebrow">
            <span aria-hidden="true" />
            Performance intelligence
          </div>
          <h1 class="hero-title">How fast will an LLM run on this device, and why?</h1>
          <p class="lede">
            Roofline Lab measures your device from inside the browser, predicts LLM speed from those measurements, then runs a real model to check
            the prediction. When the prediction is wrong, it shows by how much and the likely reason. It works on the GPU through WebGPU and on any
            CPU through WebAssembly.
          </p>
          {caps && caps.gpu.kind !== "ok" && <GpuStateNotice caps={caps} />}
          <div class="row cta-row">
            <a class="btn" href={href("demo")}>
              Run the full demo
            </a>
            <a class="btn secondary" href={href("measure")}>
              Measure only
            </a>
          </div>
          <p class="small faint">
            About two minutes. Downloads {caps && caps.gpu.kind !== "ok" && caps.env.mobile ? "about 90 MB" : "about 200 MB"} of model weights once.
          </p>
          <div class="hero-trust" aria-label="Product attributes">
            <span>Browser-native</span>
            <span>Private by default</span>
            <span>Evidence-led</span>
          </div>
        </div>
        <div class="hero-plot">
          <div class="hero-plot-label">
            <span class="led" data-state={profile ? "ok" : "live"} aria-hidden="true" />
            {profile ? "Device profile ready" : "Ready to profile"}
          </div>
          <RooflineChart
            title={profile ? `Roofline of ${profile.label}` : "Empty roofline"}
            caption={profile ? profile.label : "No signal"}
            roofs={profile ? profileRoofs(profile) : []}
            empty="This screen draws your device's roofline"
            emptyAction={
              caps ? (
                <a class="btn small" href={href("measure")}>
                  Measure this device
                </a>
              ) : undefined
            }
          />
        </div>
      </section>

      {lastRun && (
        <a class="last-run" href={href("verify")}>
          <span class="led" data-state="ok" aria-hidden="true" />
          <span>
            Last run: <b>{lastRun.engineModelId}</b> decoded at <b>{sig(lastRun.decodeTps.median)} tok/s</b>; the model predicted{" "}
            {sig(lastRun.predicted.decodeTps)}.
          </span>
        </a>
      )}

      <ol class="pipeline" aria-label="The four steps">
        {steps.map((s) => (
          <li class={s.done ? "done" : ""} aria-current={s.n === next ? "step" : undefined}>
            <span class="n" aria-hidden="true">
              {s.n}
            </span>
            <div>
              <a href={href(s.to)}>
                <b>{s.title}</b>
              </a>
              {s.done && <span class="sr-only"> (done)</span>}
              <div class="muted small">{s.text}</div>
            </div>
          </li>
        ))}
      </ol>
      <p class="small muted">
        Everything stays on this device unless you choose to share results with the fleet. <a href={href("about")}>Methodology and privacy</a>.
      </p>
    </>
  );
}
