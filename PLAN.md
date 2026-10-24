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
| 5 | Roofline and prediction | Native CPU ceilings (Rust); exact model facts from Ollama `/api/show`; prediction for the recorded workload | **Started.** Model facts from the tensor table work (Llama 3: 291 tensors, 4.36 GB read per token). Still to do: native CPU ceilings and the prediction |
| 6 | LLM verification | Predicted vs measured for Ollama runs at several prompt lengths; calibration; evidence files | Planned |
| 7 | Diagnostics and recommendations | Correlation engine verdicts per session; recommendations over the user's own models | **Started.** Seven evidence-labelled observations per run. Still to do: verdicts against the prediction, and recommendations |
| 8 | Packaging and validation | Installer build, permission review, overhead measurement, documentation | **Started.** NSIS installer build; capability allow-list (13 commands); CI runs the Rust tests on Windows |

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

1. Native CPU ceilings in Rust: multithreaded stream bandwidth, and AVX2 / AVX-VNNI int8 dot products as
   llama.cpp uses them. Then the pure prediction for Ollama runs from model facts and those ceilings.
2. Predicted vs measured across prompt lengths, with calibration (milestone 6).
3. IGCL adapter for Intel GPU clock, temperature and power; label NVML and AMD SMI adapters as unverified
   until they run on such hardware.
4. llama.cpp `llama-server` with a Vulkan or SYCL backend, so the Intel GPU can run native inference.
5. Session comparison and HTML report export.

## Status notes

- 2026-10-24: audit, telemetry probe and Ollama prototype done; architecture written; Rust toolchain and
  MSVC build tools installed with the owner's consent. Milestones 1, 2 and 4 done, 3 mostly done.
