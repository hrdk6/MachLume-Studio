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
  const capability = !caps ? "Checking browser capability" : caps.gpu.kind === "ok" ? "WebGPU available" : "CPU mode available";
  const capabilityNote = !caps ? "Checking the device for supported compute paths." : caps.gpu.kind === "ok" ? "GPU and CPU measurement paths are ready." : "WebAssembly can measure this device without WebGPU.";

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

      <section class="workspace-overview" aria-labelledby="workspace-h">
        <div class="workspace-heading">
          <div>
            <div class="eyebrow">
              <span aria-hidden="true" />
              Workspace state
            </div>
            <h2 id="workspace-h">Everything you need, at a glance</h2>
          </div>
          <span class="workspace-stamp">LOCAL ANALYSIS</span>
        </div>
        <div class="workspace-grid">
          <a class="workspace-item" href={href("measure")}>
            <span class="workspace-index">01</span>
            <span class="workspace-label">Device baseline</span>
            <strong>{profile ? profile.label : "No profile measured"}</strong>
            <small>{profile ? "Ceilings are ready for modelling." : "Measure once to create a hardware baseline."}</small>
          </a>
          <a class="workspace-item" href={href("measure")}>
            <span class="workspace-index">02</span>
            <span class="workspace-label">Compute path</span>
            <strong>{capability}</strong>
            <small>{capabilityNote}</small>
          </a>
          <a class="workspace-item" href={href(lastRun ? "verify" : "predict")}>
            <span class="workspace-index">03</span>
            <span class="workspace-label">Validation</span>
            <strong>{lastRun ? `${sig(lastRun.decodeTps.median)} tok/s observed` : "No validation run"}</strong>
            <small>{lastRun ? "Compare this result with the roofline estimate." : "Predict first, then verify with a real model."}</small>
          </a>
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

      <section class="home-workflow" aria-labelledby="workflow-h">
        <div class="workflow-heading">
          <div>
            <div class="eyebrow">
              <span aria-hidden="true" />
              Decision workflow
            </div>
            <h2 id="workflow-h">From device signal to a confident model choice</h2>
          </div>
          <p class="small muted">Each step preserves the measurements and assumptions behind the result.</p>
        </div>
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
      </section>
      <p class="small muted">
        Everything stays on this device unless you choose to share results with the fleet. <a href={href("about")}>Methodology and privacy</a>.
      </p>
    </>
  );
}
