# Roofline Lab Desktop: plan

Architecture: [DESKTOP_ARCHITECTURE.md](DESKTOP_ARCHITECTURE.md). The web build's plan is kept as history
in [docs/PLAN-WEB.md](docs/PLAN-WEB.md).

Rules for every milestone: it ends with tests or a documented manual verification on the development PC,
updated docs and a status note here. A feature is "done" only when it has run. Unavailable metrics are
shown as unavailable, never filled in.

## Milestones

| # | Milestone | Acceptance | Status |
|---|---|---|---|
| 1 | Desktop shell | Tauri 2 app builds on Windows and runs the existing UI in WebView2; COOP/COEP active; WebGPU and the CPU suite work inside it; the web build is unchanged | **Done.** The app runs in WebView2 (Edge 155) and is cross-origin isolated, with WebGPU available. Every existing screen renders with no console errors (`scripts/desktop-smoke.mjs`). The web app is unchanged, and its e2e suite passes |
| 2 | Hardware discovery | Hardware screen shows CPU, memory, GPU adapters and a telemetry availability matrix from live discovery | **Done.** CPUID gives brand and instruction sets; Windows topology gives the cores, including 4 performance + 10 efficiency here, and the caches; DXGI gives the adapters, integrated vs software. The matrix lists 43 metrics with their sources, plus 3 unavailable ones with the reason |
| 3 | Live monitoring | Native PDH collector; live charts with freshness; collector overhead shown; IGCL GPU telemetry if it verifies | **Mostly done.** Covered: CPU (total, per logical processor, effective clock), memory and hard faults, RAPL package/core/iGPU power, the platform meter, ACPI thermal state and throttle flags, GPU engines and memory, disk, network. Shown as charts and tiles with stale-reading detection; the collector measures its own time (about 3 ms per sample in a debug build). **Open:** IGCL GPU clock, temperature and power |
| 4 | Workload correlation | Record an Ollama generation with phases on the collector's clock; session saved and replayable | **Done.** Verified on Llama 3 8B, cold and warm (docs/evidence/desktop-ollama-llama3-*.json). Load, prefill and decode come from Ollama's own timers and are placed on the collector's clock. Observations carry their verdicts. Sessions are saved, listed, re-opened (re-analysed) and deleted |
| 5 | Roofline and prediction | Native CPU ceilings (Rust); exact model facts from Ollama `/api/show`; prediction for the recorded workload | **Done.** llama.cpp's x86 kernels ported to Rust (repacked 4-bit GEMM and GEMV, block dot products, f16/f32 dots), self-checked, timed on all threads at once. Tensor-table bytes, weight counts and attention widths. llama.cpp's configuration read from Ollama's log. Every run predicted and saved with its session; Llama 3 8B decode within 3.2% (MODEL.md §11) |
| 6 | LLM verification | Predicted vs measured for Ollama runs at several prompt lengths; calibration; evidence files | **Done.** 16 recorded runs from 42 to 1,652 prompt tokens. Calibration per phase with leave-one-out grades, shown next to the pure prediction in the profiler and on Predict. Prefill is a scale (1.06), not a fixed cost, at 2.4% median error on unseen runs; decode 3.8%. Cold starts (+14%) and prompt-cache hits are kept out of the fit. A new benchmark of llama.cpp's decode attention loop, timed as compute plus memory, predicts the long-context slowdown (MODEL.md §12) |
| 7 | Diagnostics and recommendations | Correlation engine verdicts per session; recommendations over the user's own models | **Started.** Nine evidence-labelled observations per run, including llama.cpp's thread count against the per-core load and Ollama's unused integrated GPU. The run is compared with its prediction. Still to do: recommendations |
| 8 | Packaging and validation | Installer build, permission review, overhead measurement, documentation | **Started.** Preview installer published (GitHub release desktop-v0.1.0, unsigned). Capability allow-list of 15 commands. CI runs the Rust tests and clippy on Windows |

## Highest-risk question, answered

*Can the app read reliable, synchronised hardware telemetry and line it up with a real inference run,
without disturbing it?* Yes, on the development PC:
- **Telemetry:** native PDH sampling at 500 ms costs about 3 ms per sample (debug build), roughly 0.6% of
  one core.
- **The cold Llama 3 run lines up on one timeline:**
  - 10.7 s loading, during which 5.0 GB were read from disk (the file is 4.66 GB);
  - prefill at 44 tok/s;
  - decode at 12.5 tok/s, which is 54.5 GB/s of weight reads, the same as the CPU memory bandwidth the
    benchmarks measured (53–60 GB/s);
  - package power from 21.7 W to 44.2 W, so 3.5 J per token;
  - hard page faults from 320/s to 5,340/s with 2 GB of RAM free. This PC is short of memory for an 8B
    model.
- **Pitfall found and fixed.** Ollama reuses the KV cache of a matching prompt prefix and cannot be told
  not to, so a repeated prompt reported 1,093 tok/s "prefill". Every profiled prompt now starts with a
  unique run tag, and the warm run measures 50 tok/s.

## Next, in order

1. Recommendations over the user's own Ollama models: which fit in RAM, predicted speeds, and whether
   the integrated GPU (`OLLAMA_IGPU_ENABLE=1`) would help.
2. More evidence for decode attention and calibration across models: a second architecture (Qwen,
   Gemma) and more long-context brackets, once RAM allows.
3. IGCL adapter for Intel GPU clock, temperature and power; label NVML and AMD SMI adapters as unverified
   until they run on such hardware.
4. llama.cpp `llama-server` with a Vulkan or SYCL backend, so the Intel GPU can run native inference.
5. Session comparison and HTML report export.

## Status notes

- 2026-10-24: audit, telemetry probe and Ollama prototype done; architecture written; Rust toolchain and
  MSVC build tools installed with the owner's consent. Milestones 1, 2 and 4 done, 3 mostly done.
- 2026-10-24 (later): desktop preview 0.1.0 published as a GitHub pre-release. Milestone 5 done.
  - **The kernels.** Ollama's log showed llama.cpp repacking Q4_0 weights for its interleaved AVX2
    kernels on 7 of 14 threads, so those are the kernels ported and measured.
  - **The timing.** Timing equal static shares by the slowest thread understated the hybrid CPU (CVs up
    to 19%). All threads now run together and their rates are summed, as llama.cpp's dynamic chunking
    keeps them busy.
  - **A stale worker.** A service worker left by an early development build kept serving the old UI
    inside the app. WebView2 does not route a worker's own requests to the app's files, so it never saw
    an update. The app now removes any worker it finds, and the worker removes itself on
    `tauri.localhost`.
- 2026-10-24 (evening): milestone 6 done.
  - **Prefill.** The prefill "fixed cost" seen at first came from cold starts. With warm runs from 42 to
    1,652 tokens the fit has no fixed term: llama.cpp's prefill reaches about 94% of the GEMM ceiling.
  - **Decode attention.** A bracketed run showed attention at long context costing about 3× the f16 dot
    model. A port of llama.cpp's per-position attention loop, timed as compute plus memory, predicts it.
  - **Windows throttling.** The benchmark threads now ask Windows not to throttle them, as llama.cpp's
    do. Before, a measurement with the app behind other windows read 43 GB/s where Ollama got 55.
