import { useState } from "preact/hooks";
import { ENGINE_VERSION } from "../../model/catalog";
import { WLLAMA_VERSION } from "../../engine/wllama";
import { clearAllLocalData } from "../../state/store";
import { Notice } from "../components/bits";

const REPO = "https://github.com/hrdk6/MachLume-Studio";

export function About() {
  const [cleared, setCleared] = useState(false);
  return (
    <>
      <div class="page-head">
        <h1>Methodology, privacy and limits</h1>
        <p>How the numbers are made, what leaves your device, and what the model leaves out.</p>
      </div>
      <section class="panel">
        <h2>How it works</h2>
        <ol class="small">
          <li>
            <b>Measure.</b> On the GPU, WebGPU compute shaders time register-only FMAs, a tiled matmul, streaming reads and copies over a buffer far
            larger than any cache, matrix-vector products (the shape of decoding) in f32, f16 and 4-bit, and the cost of launching a kernel and of a
            GPU→CPU round trip. On the CPU (any device, including those without WebGPU), WebAssembly SIMD kernels time the same block dot products
            llama.cpp runs, in cache and from memory, on the number of threads the engine will use. Each number is the median of K runs after
            warm-up, with its spread. Kernels are checked against a reference before timing.
          </li>
          <li>
            <b>Predict.</b> A roofline model counts FLOPs and bytes for every operation class of a transformer (projections, FFN, attention, LM head,
            small ops), takes max(compute time, memory time) for each, and adds launch and round-trip overhead. No fitted constants.
          </li>
          <li>
            <b>Verify.</b> A real model runs on this device: WebLLM on the GPU, or llama.cpp (wllama) on the CPU. One warm-up, then three greedy
            generations of exactly 64 tokens. TTFT and decode speed come from the engine's own counters; on the GPU the worker also counts every
            WebGPU call and, in a separate profiled run, times every kernel.
          </li>
          <li>
            <b>Explain.</b> Each candidate cause of the error (slow kernels, launch overhead, latency, sampling, dequantization, context length,
            throttling) is checked against what was measured, and labelled supported, not supported, or not enough evidence.
          </li>
        </ol>
        <p class="small">
          Full derivations: <a href={`${REPO}/blob/main/docs/MODEL.md`}>MODEL.md</a>. Measurement rules:{" "}
          <a href={`${REPO}/blob/main/docs/METHODOLOGY.md`}>METHODOLOGY.md</a>. Engines: {ENGINE_VERSION} (GPU), @wllama/wllama@{WLLAMA_VERSION} (CPU).
        </p>
      </section>
      <section class="panel">
        <h2>Privacy</h2>
        <p class="small">
          Everything stays on this PC: recorded sessions in the app's data folder, settings and measurements in the window's local storage, and
          downloaded model weights in its cache and private file storage. The app talks to Ollama on this PC, and downloads a model from Hugging Face
          only when you ask it to verify one. Nothing is uploaded, and there are no accounts, analytics or trackers. If something inside the app fails,
          it notes what and where in <code>%LOCALAPPDATA%\app.machlumestudio.desktop\logs\crash.log</code>, on this PC only, for you to attach to a
          report if you choose.
        </p>
        <button
          class="btn danger small"
          type="button"
          onClick={() => {
            clearAllLocalData();
            setCleared(true);
          }}
        >
          Clear all local data
        </button>
        {cleared && (
          <Notice kind="ok" role="status">
            <p class="small">Local profiles, runs and settings were removed. Downloaded model weights can be deleted on the Verify screen.</p>
          </Notice>
        )}
      </section>
      <section class="panel">
        <h2>What the model leaves out</h2>
        <ul class="small">
          <li>Cache effects: weights are assumed to stream from DRAM every token.</li>
          <li>Engine kernel quality: the model assumes the engine reaches the ceilings my benchmark kernels reach. On the development laptop it does not (see Verify).</li>
          <li>Latency-bound kernels such as batch-1 decode attention, whose time grows with context far faster than its memory traffic.</li>
          <li>CPU work other than launching kernels; pipelining between CPU and GPU.</li>
          <li>On the CPU: thread synchronisation per operation and the engine build's own overheads. The CPU model assumes the engine reaches the ceilings my kernels reach; on the development laptop it reaches about a quarter of them (see Verify).</li>
          <li>Quality effects of quantization: no published figures exist for the engine's 4-bit format.</li>
        </ul>
        <p class="small">
          MachLume Studio {__APP_VERSION__}. Source and issues: <a href={REPO}>{REPO.replace("https://", "")}</a>.
        </p>
      </section>
      <section class="panel">
        <h2>Credits</h2>
        <p class="small">
          Inference by WebLLM / MLC-LLM (Apache-2.0) and by llama.cpp through wllama (MIT). Typeface Archivo (SIL Open Font License). Model architectures and quality numbers from each
          model's official card or paper, linked where they are used. Built for the NPTEL course "Computer System Optimizations for ML" (IISc).
        </p>
      </section>
    </>
  );
}
