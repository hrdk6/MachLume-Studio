# MachLume Studio Desktop: plan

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
| 3 | Live monitoring | Native PDH collector; live charts with freshness; collector overhead shown; IGCL GPU telemetry if it verifies | **Done.** Covered: CPU (total, per logical processor, effective clock), memory and hard faults, RAPL package/core/iGPU power, the platform meter, ACPI thermal state and throttle flags, GPU engines and memory, disk, network. Intel GPU clock and power come from the driver's control library (IGCL), verified on the Arc 130T; the driver marks GPU temperature unsupported there, and the app lists it as unavailable with that reason. Shown as charts and tiles with stale-reading detection. The collector measures its own time: 3.8 ms per sample in the release build, 0.8% of one core at 500 ms, of which IGCL is 0.11 ms |
| 4 | Workload correlation | Record an Ollama generation with phases on the collector's clock; session saved and replayable | **Done.** Verified on Llama 3 8B, cold and warm (docs/evidence/desktop-ollama-llama3-*.json). Load, prefill and decode come from Ollama's own timers and are placed on the collector's clock. Observations carry their verdicts. Sessions are saved, listed, re-opened (re-analysed) and deleted |
| 5 | Roofline and prediction | Native CPU ceilings (Rust); exact model facts from Ollama `/api/show`; prediction for the recorded workload | **Done.** llama.cpp's x86 kernels ported to Rust (repacked 4-bit GEMM and GEMV, block dot products, f16/f32 dots), self-checked, timed on all threads at once. Tensor-table bytes, weight counts and attention widths. llama.cpp's configuration read from Ollama's log. Every run predicted and saved with its session; Llama 3 8B decode within 3.2% (MODEL.md §11) |
| 6 | LLM verification | Predicted vs measured for Ollama runs at several prompt lengths; calibration; evidence files | **Done.** 16 recorded runs from 42 to 1,652 prompt tokens. Calibration per phase with leave-one-out grades, shown next to the pure prediction in the profiler and on Predict. Prefill is a scale (1.06), not a fixed cost, at 2.4% median error on unseen runs; decode 3.8%. Cold starts (+14%) and prompt-cache hits are kept out of the fit. A new benchmark of llama.cpp's decode attention loop, timed as compute plus memory, predicts the long-context slowdown (MODEL.md §12) |
| 7 | Diagnostics and recommendations | Correlation engine verdicts per session; recommendations over the user's own models | **Done.** Nine evidence-labelled observations per run, compared with the run's prediction. "Your models" checks every Ollama model for memory fit (within 5% of what Ollama loaded for Llama 3 8B) and a predicted or measured chat speed. It also gives thread-count advice and integrated-GPU advice. Thread advice was checked against real runs at 7 and 14 threads (below), and now prefers such runs over the kernel sweep. Saved runs can be compared side by side and exported as self-contained HTML reports. A first-run checklist guides a new user |
| 9 | NPU | NPUs found as their own accelerators, with driver status and published peaks; live NPU counters, and the missing ones listed with their reason; work run on the NPU and confirmed by the runtime and by Windows' counters; NPU activity recorded in every profiled run | **Done on the development PC** ([docs/NPU.md](docs/NPU.md)). DXCore, Plug and Play and PCI IDs find the Intel AI Boost, with driver 32.0.100.4778 and its status. DXCore gives busy time, shared memory and per-process NPU time; clock, temperature and power are listed as unavailable with the reason. DirectML cannot open the NPU: the driver installs no Direct3D 12 user-mode driver on this Windows build. Level Zero and OpenVINO can. Five OpenVINO workloads ran on the NPU, confirmed by OpenVINO and by Windows' per-process NPU time, with outputs within 0.06% of the CPU: 3.13 TOPS FP16 at best, and 53.7 GB/s of weight reads for one token. A Llama 3 run in Ollama used 0 ms of NPU time. AMD and Qualcomm NPUs are untested |
| 8 | Packaging and validation | Installer build, permission review, overhead measurement, documentation | **Done for 0.2.0; 0.3.0 released 2026-11-03.** NSIS installer built (unsigned). Permission review: 16 allow-listed commands, one file read (Ollama's log) and one write location (Downloads\MachLume Studio); IGCL loaded from System32 only (DESKTOP_ARCHITECTURE.md §6). Overhead measured on the release build: the collector (milestone 3), and the whole app at 0.2% of one core on the Overview and 0.6% on the Live monitor. The Overview was 32% before an animation fix and the redesign. CI runs the Rust tests and clippy on Windows. Not done: code signing |
| 10 | Linux | The app on Linux with a native side of its own: hardware discovery, telemetry, NPUs, Ollama's log, packages and updates, with every reading it cannot take shown as unavailable with the reason; Windows unchanged | **Done on the development PC for Linux (2026-11-11).** An i5-10210U laptop with UHD Graphics on i915, Ubuntu 26.10: 40 metrics read as a normal user, 7 listed unavailable with the reason (RAPL power, root-only since CVE-2020-8694, among them), the collector at 1.6–3.8 ms per sample. The release build's .deb and .rpm were built and signed, and the app ran from it: every screen in WebKitGTK, without Windows wording. Unverified on hardware: xe, amdgpu, NVIDIA (NVML), NPUs on Linux, and a profiled Ollama run there (docs/LINUX.md, "Verified so far") |

## Highest-risk question, answered

*Can the app read reliable, synchronised hardware telemetry and line it up with a real inference run,
without disturbing it?* Yes, on the development PC:
- **Telemetry:** native sampling at 500 ms (PDH and IGCL) costs 3.8 ms per sample in the release build,
  0.8% of one core.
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
  unique run tag, and the warm run measures 50 tok/s. Ollama 0.40.15 still reuses the few tokens that
  match the previous run and reports them; prefill leaves them out (2026-11-08 note).

## Next, in order

1. More evidence for decode attention and calibration across models: a second architecture (Qwen,
   Gemma) and more long-context brackets, once RAM allows.
2. Thread scaling in the model itself. The kernels gain about 18% from 7 to 14 threads. A whole model's
   prompt processing gained about 35%, and its generation about nothing, so the roofline needs a
   per-thread synchronisation term before it can predict thread counts.
3. NVML and AMD SMI adapters, labelled unverified until they run on such hardware.
4. llama.cpp `llama-server` with a Vulkan or SYCL backend, so the Intel GPU can run native inference.
5. Code signing for the installer.
6. NPU: INT8 workloads; running work on AMD (VitisAI) and Qualcomm (QNN) NPUs; testing NPU discovery
   on those PCs and on other Intel generations.
7. The first release with updates: the owner's signing key, the public releases repository, and a
   release workflow that signs, writes `latest.json` and publishes there (2026-11-10 note).
8. Linux on more hardware: a profiled Ollama run (service and journal), an NVIDIA, an AMD and an xe
   GPU, and an Intel NPU with OpenVINO, each recorded as evidence; then the first release with Linux
   packages, which also runs the AppImage build for the first time.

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
- 2026-10-24 (night): milestones 3, 7 and 8 done; desktop 0.2.0 built.
  - **IGCL.** ControlLib.dll on the Arc 130T reports:
    - the GPU clock: 400 MHz idle, up to 2,200 MHz under the WebGPU benchmark;
    - a joule energy counter with timestamps, whose power agrees with RAPL's GPU domain within 0.4%;
    - activity counters.

    It marks temperature, voltage and the effective clock unsupported. Its throttle flags read "limited" on the first call after
    start-up and clear on the next, so they are not shown.
  - **Thread counts, measured.** The kernel sweep favoured 14 threads over Ollama's 7 by about 16%
    on both phases. Llama 3 8B profiled at both, warm runs (docs/evidence/desktop-threads-llama3-*):
    | | 7 threads | 14 threads |
    |---|---|---|
    | Prompt processing | 46 tok/s | 60–65 tok/s |
    | Generation | 11.9 tok/s | 10.6–12.2 tok/s |

    The PC was short of memory (0.3–1.3 GB free) and running other programs, so generation is noisy.
    A chat reply, which is mostly generation, is not faster at 14 threads, but long prompts are. The
    advice now says that ("For long prompts, run llama.cpp on 14 threads") and prefers the user's own
    runs at several counts to the kernel sweep.
  - **Calibration.** Runs forced to another thread count than the native profile's are kept out of the
    fit, with the reason shown, so the documented 16-run calibration is unchanged.
  - **The app's own cost.** Measured as the CPU time of the app and its WebView2 processes. The Overview
    took 32% of one core, because its 14 per-core bars animated their height after every sample: 98
    layouts a second against 2 on other screens. Animating a transform instead still cost 20%, since the
    compositor then drew frames most of the time. With the bars stepping to each value it costs 3.2%,
    and the Live monitor 3.8%.
- 2026-10-25: interface redesign for 0.2.0, at the owner's request.
  - **Look.** True black (#000) in the dark theme for OLED screens, white in the light theme. Square
    geometry everywhere, with no gradients, glows, shadows or blur. Structure comes from 1px rules.
    Charts are black displays in both themes. One stylesheet replaces three stacked design layers.
  - **Sharpness.** Every chart now draws at its rendered width: the time series, the roofline, the
    stacked bars, the Pareto and the predicted-vs-measured plots. Before, the time series were
    stretched sideways (`preserveAspectRatio="none"`) and the others scaled their 10.5px labels up to
    about 2×. Share images render at 2×.
  - **Use.**
    - a live readout strip in the top bar;
    - a Ctrl+K command palette;
    - "Your bests" records and a suggested next experiment, with deep links that set up the profiler;
    - a new-personal-best notice;
    - toasts for saves, exports and the thread check.
  - **Checked.**
    - 189 unit tests and 20 web end-to-end tests (Chromium and WebKit, desktop and phone).
    - Both themes on every desktop screen in the release build.
    - No console errors, and no horizontal scroll at phone width.
  - **Cost.** Without the blurred top bar and the fixed gradient background, the whole app uses 0.2% of
    one core on the Overview (3.2% before) and 0.6% on the Live monitor (3.8%).
- 2026-10-25 (later): NPU support (milestone 9), at the owner's request.
  - **Why the NPU was missing.** Discovery listed adapters through DXGI only, which returns graphics
    adapters. An NPU is a compute-only (MCDM) device, so it was never found. Its engine counters
    were in PDH all along, but were dropped because only DXGI adapters' LUIDs were routed.
  - **Discovery.** DXCore's NPU hardware type, the ComputeAccelerator device class, and the NPU PCI IDs
    in Intel's and AMD's own drivers. The driver status comes from Device Manager's codes, and the
    vendors' published peaks, per processor, from their own pages (83 Intel, 32 AMD, 19 Qualcomm).
  - **Telemetry.** A DXCore provider: busy from engine running time, shared memory, per-process NPU
    time. The driver declines the clock and temperature queries, and there is no NPU power domain.
  - **Runtimes.**
    - DirectML fails: Intel's INF leaves out the Direct3D 12 user-mode driver from Windows build 26100
      on, and the registry names a deleted DLL.
    - Level Zero answers: API 1.14, 2 slices, a clock reported in hertz.
    - OpenVINO 2026.4.1 (pip, with the owner's consent) runs work. The driver's compiler rejects its
      newer model format (8.4 against 8.1), so the app falls back to OpenVINO's own compiler and says
      so.
  - **Measured** (docs/evidence/desktop-npu-bench.json): 3.13 TOPS on an FP16 2048³ matrix multiply,
    48% of OpenVINO's FP16 peak. Weight streaming for one token reached 53.7 GB/s, the same memory
    the CPU uses: Ollama's CPU decode streamed 50.9 GB/s that day. Ollama used 0 ms of NPU time
    (docs/evidence/desktop-npu-ollama-llama3.json).
  - **Crash fixed.** Reading an OpenVINO NPU property on one worker thread, then compiling on another
    after the first ended, crashed the app inside OpenVINO. All NPU runtime work now runs on one
    long-lived thread, with a regression test.
  - **Checked.**
    - Rust: 51 tests, plus 2 opt-in NPU benchmark tests run on this PC, and clippy.
    - 199 unit tests, the web build, and 20 end-to-end tests in Chromium and WebKit. Playwright's
      Firefox does not launch on this PC.
    - The NPU section in both themes and at phone width, with no console errors.
- 2026-11-03: interface review, at the owner's request, after another tool's critique.
  - **Kept, against that critique.**
    - True black, square corners and no gradients are this project's own decisions (2026-10-25).
    - Its six-colour palette failed the colour validator: mint and cyan are ΔE 7.1 apart, under the
      floor of 15 for normal vision. The four phosphor colours pass the colour-blind checks.
    - It described rounded slate-navy cards that do not exist, and called the roofline static when
      its points were already interactive.
    - No severity labels, "normal" badges or "Apply to Ollama" button: the analysis claims no more
      than the readings show, and the app cannot change Ollama's settings.
  - **Reading.**
    - One time cursor across every chart, by pointer or arrow keys. Every legend reads that moment,
      and on a recording the cursor names the workload phase.
    - Trace colour follows the part on every chart. Before, the first series of any chart was teal.
    - Round axis ticks; sparklines on a baseline, with the minute's peak; roofline points answer to
      hover and name the limiting ceiling.
    - Findings lead with what may have cost speed, with their numbers in a column. Advice offers to
      measure a setting ("Profile at 14 threads"). Commands, settings and paths are set as code.
  - **Layout.**
    - The sidebar has three named groups: This PC, Ollama, Roofline.
    - Chart and tile screens use up to 1800 px on a large monitor, and tiles balance into full rows.
    - The Overview's setup is one strip above the live tiles. It offers what the app can do while
      Ollama is still missing, and goes away once done.
    - Compact headings, Live monitor controls that stay in reach, and a top bar that hangs from the
      sidebar's rule.
  - **Cost.** CPU share could not compare builds on this PC: one build ranged from 0.9% to 5.2% of a
    core between runs, with the PC at up to 95% CPU just after building (OneDrive and Defender are the
    likely cause). Trace durations stretch under the same load. Chromium's trace counts do not, so
    these compare one binary serving the old and new bundles:
    - raster tasks per second: Overview 6.0 to 9.3, Your models about the same, Live monitor 8 to 10;
    - Live monitor scrolled: 12 on both, so its increase is the extra charts that now fit on the first
      screen. The sticky controls cost nothing measurable.
    - Sweeping the cursor at full speed: about 50 ms of page work per second, capped at 30 updates a
      second.
  - **Checked.**
    - 235 unit tests, and 64 end-to-end tests in Chromium and WebKit, desktop and phone.
    - Every text and trace colour pair passes WCAG AA in both themes.
    - The release build on this PC: every screen on real telemetry, the cursor on all 15 charts, no
      horizontal scroll.
- 2026-11-03 (later): desktop 0.3.0 released, at the owner's request: the rename to MachLume Studio,
  the first-run film and logo, NPU support and the interface review, all since 0.2.0.
  - **Saved runs carried across.** The rename changed the app's identifier, and with it the data folder,
    so an upgrade would have shown no saved runs (24 on this PC). On first start the app now copies
    them from `app.rooflinelab.desktop\sessions`, once, and leaves the originals. Settings, the native
    CPU measurement and the thread check live in WebView2's storage, which is per app, and are measured
    again.
- 2026-11-04: desktop only, at the owner's request. There is no hosted version and no shared database.
  - **Removed.** The Fleet screen and its API, the home page and demo, the service worker and web
    manifest, and the browser-only copy in the screens. The Measure, Predict, Verify and Recommend screens
    stay: Measure is how the native CPU ceilings are made, and all four run in the app's window.
  - **Tests.** Playwright runs Chromium only (WebView2 is Chromium), at a wide and at the narrowest
    window, against the app's own policy headers.
  - **Not removed.** Phone-size working sets and Safari-specific engine fallbacks remain in the
    measurement code; they are harmless on a PC.
- 2026-11-08: another tool's list of 20 "flaws", checked against the code at the owner's request.
  - **Found while checking the run tag: Ollama still reused prompt tokens.** Two warm Llama 3 runs on
    Ollama 0.40.15 reused 10 and 12 of about 40 prompt tokens from its cache: the chat template's
    opening and the tag's first characters, which repeat between runs minutes apart. Ollama counts them
    in `prompt_eval_count` but not in its prompt timer, so those runs would have read about a third
    faster than they were (54.8 tok/s against 41.1). Ollama reports them (`prompt_eval_cached_count`), so
    prefill speed, its prediction and the calibration now cover the evaluated tokens, with the reused
    ones as context. The saved runs, from 0.40.10, show no such reuse (an unclamped fit gives τ =
    −0.02 s, about one token), so the documented calibration stands.
  - **Fixed.**
    - Processor groups. Per-core counters were routed to group 0 only, so a CPU with more than 64
      logical processors lost the rest. Discovery now keeps each processor's group and number, the
      counters follow them, and the benchmarks count every group (Rust's `available_parallelism`
      counts one).
    - `OLLAMA_HOST` is followed as Ollama reads it, loopback only (DESKTOP_ARCHITECTURE.md §6).
    - OpenVINO is found in more Python setups: Pythons registered with Windows, on `PATH`, conda,
      pyenv-win, Poetry. The override is `MACHLUME_OPENVINO`; the old name still works.
    - An x64 build running under emulation on an Arm PC no longer times the emulator. The native
      benchmarks refuse there and say why.
    - Leftovers of the web build and the old name: browser and tab wording in Measure and Verify, the
      Vercel project link, two thread names.
    - The profiler says what the run tag is, and each run saves it.
  - **Kept, against that list.**
    - The run tag is this project's fix for Ollama's prompt cache: no API option turns that cache off.
      The profiler's prompts are its own, not the user's.
    - The phases are not misaligned. In 21 of the 22 saved runs the first token reached the app within
      18 ms of the computed start of decode (61 ms on one cold start), against samples 500 ms apart.
    - No predictions for runs on the GPU, no Arm kernels, and no GPU bandwidth measured outside
      WebGPU. Each would be a number this PC cannot check. The app says why instead, and the WebGPU
      bandwidth, if anything, understates the GPU.
    - The GPU engine key cannot panic (`str::get` returns None), and Windows writes LUIDs at a fixed
      width.
    - The NPU:
      - every profiled run already reports measured NPU time, and Ollama used none;
      - the DirectML check is how the app explains why DirectML cannot run;
      - AMD and Qualcomm NPUs already say the app does not drive them.
    - OpenVINO loads from the user's folders. The app runs as the user, so a planted DLL gains nothing it
      did not have (§6).
    - The 0.15 GB runtime estimate applies only to models Ollama has not loaded. For loaded ones, the
      memory verdict uses Ollama's own size.
    - The advice already says how to apply it: `num_thread` and `/set parameter num_thread`, and
      `OLLAMA_IGPU_ENABLE=1`.
    - Verify's engines stay (2026-11-04). The WebAssembly kernels and their build script are what Measure
      and Verify run, checked in CI.
    - Code signing needs a certificate; it is "Next" item 5.
  - **Checked.**
    - Rust: 56 tests and clippy with warnings denied, including a two-group processor layout and
      `OLLAMA_HOST`'s forms.
    - 223 unit tests, and 40 end-to-end tests in Chromium (20 skipped by design, one viewport being
      enough).
    - On this PC: the per-core counters read through the new routing (`0,0` to `0,13`), and the live
      Ollama is reached with no `OLLAMA_HOST`, with 0.0.0.0:11434, and refused at a LAN address.
    - Not run here: a CPU with more than 64 logical processors, an Arm PC, and a profiled run through
      the app on Ollama 0.40.15 (the two cached-token runs went straight to Ollama's API).
- 2026-11-09: interface softened, at the owner's request: the square corners and boxes everywhere
  "ruin the UI", and the top bar's "WebGPU ready" said nothing while the app works.
  - **Look.** Rounded instead of square: panels, tiles and charts 16px, the wells, fields and keys
    inside them 10px, tags, lamps and step badges round. Tone and spacing separate things instead of a
    1px rule around everything: the light theme's page is a pale grey under white panels, and the dark
    theme stays true black with its panels lifted a little. Segmented controls are keys in a track, the
    rail's current screen is a lit key, the roofline steps are round badges, and the icons have round
    caps and joins, with circular search, info and theme icons. Only the command palette and toasts
    cast shadows.
  - **Top bar.** No WebGPU status: Measure and Verify already say when WebGPU is missing. Each live
    reading carries a mark in its part's trace colour. Search is a field-like key with its Ctrl K hint,
    and the theme key shows a sun, a moon, or half of each for the system.
  - **Kept.** True black, the colours, Archivo, the black-glass charts, plain hardware icons with exact
    names, and no gradients, glows or blur. The web home page's leftover rules were removed.
  - **Checked.**
    - 223 unit tests, and 40 end-to-end tests in Chromium (20 skipped by design); typecheck and lint.
    - On this PC in both themes: every screen on live telemetry, a saved profiler run, the NPU
      section, the command palette, the chart cursor, and a 390 px window with no horizontal scroll.
  - **Not done.** The app's own CPU cost was not measured again; nothing new animates, and the
    changes are static paint. The README's screenshots still show the square look.
- 2026-11-09 (later): customer-readiness review with the ECC plugin, at the owner's request, before the
  app goes to many customers. ECC's production audit and four of its review agents (the Rust core,
  security, the TypeScript interface, silent failures) gave about 55 findings, each checked against the
  code and docs/DECISIONS.md before acting (DECISIONS.md, Customer release hardening).
  - **Fixed, native core.**
    - Commands that read or write files, or wait for Ollama, ran on the window's thread: a hung Ollama
      could freeze the window for up to 15 s per check. They run on worker threads.
    - Two profiled runs, or a run and a benchmark, could overlap and spoil each other (a cold start
      unloads the other run's model). One measurement slot now, and Stop also stops a profiled run:
      within a tenth of a second, even while Ollama loads the model and answers nothing.
    - Ollama's refusals read "http status: 404": ureq turned the status into an error and dropped
      Ollama's reason. The app now shows Ollama's own words ("Ollama: model 'x' not found"). A stream
      that ended early was returned as a run of zeros, and is now an error. A run while collection is
      paused, which would record no hardware, is refused with the reason.
    - Release builds left no trace of a failure. A panic is recorded in `logs\crash.log` in the local
      data folder (1 MB at most), a failed start shows a message box, a telemetry source that panics is
      dropped and named while the others go on, and a lock held by a failed thread no longer fails
      every later command.
    - Smaller: no redirects (loopback only); 1 MiB at most per line of Ollama's stream; only the last
      8 MiB of server.log read; atomic session writes with names that cannot collide; reports created
      with no check-then-write gap; oversized session files not read; absurd tensor shapes listed as
      unknown rather than wrapped; a failed OpenVINO search no longer kept until restart, so Check again
      finds an OpenVINO installed later; two slices that could panic on odd input; a reloaded page no
      longer leaves its telemetry stream running.
    - OpenVINO loads only from folders no other account can change; the window opens only once the
      app's state is in place (it could open before).
  - **Fixed, interface.**
    - A plain web link replaced the app with no way back, and `target="_blank"` links, "Report the
      problem" among them, did nothing. Web links open in the default browser.
    - One unreadable or old-shaped saved run emptied every saved-run view; each is now read on its own.
    - Stored state of the wrong shape stopped the app at every start, outside any error boundary. It is
      checked field by field (a damaged copy is kept), and the top bar's readings have their own boundary.
    - The stale-readings warning could never appear once samples stopped; a check each second shows it.
      The pause button forgot the collector's state when its screen was left; it reads it from the collector.
    - Profiler: saving, opening and deleting failed silently or under "The run failed", and a finished
      run was lost if its analysis threw. Each now says what failed, a run keeps its data, and a Stop
      button shows while recording. Your models and the Overview showed "no models" when Ollama could not
      list them, and "Install Ollama" when OLLAMA_HOST was the problem; they show Ollama's reason.
    - The app showed no version, and package.json said 1.0.0 against the installer's 0.3.0. About shows
      the installer's version, error reports carry it, and a unit test keeps the three numbers in step.
      Exported reports carry their own content policy. Long code text wraps in a narrow window.
  - **Repository.** CI's actions moved to their Node 24 majors (v7), cargo runs `--locked`, and clippy
    covers the tests. Python bytecode is no longer tracked. DESKTOP_ARCHITECTURE.md §7 described a
    retention limit, a JSON export and a session layout that do not exist; corrected.
  - **Kept, against the reviews.**
    - The PDH "buffer race": both calls format the same collection, which only the sampler makes.
    - Aborting a measurement when its screen is left: it would throw away 25 s of work for a glance at
      another screen. The measurement slot answers a second start instead.
    - `freezePrototype` and a process-wide DLL search policy: they risk breaking WebLLM, wllama or
      OpenVINO's own loading, against no gadget that exists.
    - Pinning actions by commit: they are GitHub's own; moved to the current majors instead.
    - A failed unload labelled as a cold start: calibration already classes cold starts by load time.
  - **Not done.**
    - Code signing (a certificate).
    - An update channel: customers install new versions by hand. An updater needs a signing key, a
      release feed, and a decision to let the app reach the internet on its own.
    - Model files from Hugging Face come from `main`, not pinned revisions with checked hashes.
    - Discovery still runs before the window opens, so a driver that hangs there shows nothing.
    - A benchmark thread that panicked would leave the pool waiting; none does.
  - **Checked.**
    - Rust: 72 tests (16 new) and clippy with warnings denied, the tests included.
    - 228 unit tests (5 new), typecheck, lint, and 40 end-to-end tests in Chromium (20 skipped by design).
    - The release build on this PC, driven over CDP against Ollama 0.40.15:
      - the window and the version;
      - both kinds of link: the Intel specification opened in Chrome, and the window stayed on the app;
      - pause across screens, Ollama's error text, and the refusal while paused;
      - one measurement at a time, and Stop 23 ms after it was pressed during a cold load of Llama 3 8B;
      - a full run (10.8 tok/s, 8 samples) and the Profiler's Stop button;
      - every screen with no console errors, and no crash record.
- 2026-11-10: an update channel, at the owner's request (DECISIONS.md, Updates from GitHub Releases).
  Until now a customer learned of a fix only by visiting GitHub.
  - **Decided by the owner, asked before any code.** A Check for updates button on the About screen,
    and a daily check that is on by default and can be turned off there. Full releases, not
    pre-releases. Installers and `latest.json` in a public repository of their own,
    `hrdk6/MachLume-Studio-releases`: this repository is private, and its release files, the 0.3.0
    installer among them, answer 404 to a signed-out request, which is what a customer's app makes.
  - **Added.**
    - Tauri's updater plugin 2.14.0, the newest at least two weeks old, as the Rust crate and the
      JavaScript package, without the zip feature that only old v1 bundles need. The window may call
      two of its commands, check and download-and-install: 20 commands in all.
    - An Updates panel on About: the version, Check for updates, the daily-check switch, a new
      version's date and notes as plain text, download progress, and what went wrong in plain words
      beside the updater's own message. A key in the top bar while a version is out, and "Check for
      updates" in the command palette.
    - The daily check runs 5 s after start-up and whenever a day has passed with the app open, at most
      once a day whether or not it succeeds. A screen reader hears what a check the user asked for
      found, and from the daily check only a new version.
    - `requireSignedVersion`: an installer runs only if its signature names the version `latest.json`
      announced.
    - `src-tauri/tauri.release.conf.json`: only release builds make the updater's signature, so a build
      from source needs no key. `scripts/updater-manifest.mjs` writes `latest.json` only after checking
      the installer's signature as the plugin does.
  - **Kept.** HTTPS only: plain HTTP was allowed for the local feed below through a test-only config,
    never in the repository. The window's content policy is unchanged, since the check runs in Rust.
  - **Checked.**
    - 242 unit tests (14 new: the daily check's timing, release notes as text, the manifest script on
      good and bad signatures, the stored switch), typecheck, lint, and 45 end-to-end tests in Chromium
      (23 skipped by design; 5 new, the top bar's key at the narrowest window among them).
    - Rust: 72 tests and clippy with warnings denied, the tests included.
    - On this PC, two release builds of a test identity ("MachLume Update Test", with its own
      identifier, folders and data, so the installed MachLume Studio was not touched), 0.3.0 and
      0.3.1, signed with a throwaway key, against a local feed:
      - the daily check asked on its own 7 s after the first start, and the top bar offered 0.3.1;
      - an installer with one byte changed was refused ("could not be verified against this app's
        key"), and 0.3.0 kept running;
      - the genuine 0.3.1 installer announced as 0.3.2 was refused ("signed for another version");
      - the genuine update: the window closed, the installer ran with its progress bar, and the app
        opened again as 0.3.1 within seconds, with its stored data. It did not ask again at start,
        since a day had not passed;
      - each of the 10 requests the app made carried three headers: `Accept`, `Host` and
        `User-Agent: tauri-plugin-updater/2.14.0`. The installer was fetched only after Download and
        install;
      - the manifest script, on the real signatures, wrote `latest.json` for the genuine installer and
        refused the changed one and the wrong version;
      - no crash record. The test app, its data and the key were removed afterwards.
  - **Later the same day.** The owner made the signing key and the public repository
    `hrdk6/MachLume-Studio-releases`. The public key is in `tauri.conf.json`. The release workflow now
    signs the build with the key from its secrets, writes `latest.json` (with an annotated tag's message
    as the notes) and drafts a full release in the releases repository with a token limited to it. Its
    new steps were run locally on a signed stand-in installer and an annotated tag; every run script
    passes `bash -n`.
  - **Not done.**
    - The workflow has not run on GitHub. It needs three secrets: `TAURI_SIGNING_PRIVATE_KEY`,
      `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` and `RELEASES_TOKEN`.
    - The releases repository needs one commit (a README) before a release can be drafted there: GitHub
      cannot tag an empty repository.
    - Customers on 0.3.0 install the first version with the updater by hand.
    - The test builds were made without link-time optimisation, to save time; the updater does not
      depend on it. The installer's growth from the plugin was not measured.
    - The About screen's links to the source, MODEL.md and issues point at the private repository.
- 2026-11-11: Linux, at the owner's request (DECISIONS.md, "Linux" and "Updates on Linux";
  [docs/LINUX.md](docs/LINUX.md)).
  - **Added.**
    - Linux discovery from `/proc` and `/sys`: CPU topology, hybrid core types and caches, memory, GPUs
      keyed by PCI address and named by NVML, amdgpu or pci.ids, NPUs from PCI IDs and
      `/sys/class/accel` with what to do when a driver, firmware or `/dev/accel` access is missing.
    - Linux telemetry: CPU, effective clock, memory, swap, PSI, major faults, the package sensor,
      thermal zones, throttling, fans, battery, disks, network; RAPL when readable, otherwise
      unavailable with the reason; GPUs from the drivers (RC6 residency, `gpu_busy_percent`, NVML) and
      the DRM client statistics of the user's programs; intel_vpu's busy time, memory and clock.
    - OpenVINO and Level Zero through dlopen, from folders no other account can change, and the NPU
      benchmark on Linux. Ollama's log from a file or the systemd journal (journalctl by its full path),
      with a note in the run when it cannot be read. Links through xdg-open, the crash log under
      `~/.local/share`, a GTK dialog for a failed start, WebKitGTK's DMA-BUF renderer off with NVIDIA's
      driver. llama.cpp's own default thread count per system (`cpu.defaultThreads`).
    - The UI on Linux: OS-aware wording everywhere the app said Windows, WebView2, DXCore or Device
      Manager; PCI keys on every live screen; a missing reading's reason in place of an empty tile or
      chart; the top bar without readings the PC lacks; WebKitGTK named as itself.
    - Updates by installation type: the AppImage replaced in place and restarted (`restart_app`, the
      app's 19th command); .deb and .rpm announced with the release page and the install command.
    - Packages and release: an AppImage, a .deb and an .rpm (`tauri.linux.conf.json`, desktop entry,
      AppStream metadata), built on Ubuntu 22.04 in the release workflow; a job without secrets checks
      every signature and writes latest.json for every platform and SHA256SUMS. CI runs the Rust tests
      and clippy on Linux too.
    - Also: NPU runtime checks per NPU, a confirmation before clearing local data, the profiler's GPU
      chart with every engine, the intro skipping a film the engine cannot decode, and the GPU client
      search made incremental after it cost up to 39 ms every 2 s.
  - **Checked.**
    - Rust on Linux: 114 tests (2 opt-in NPU tests skipped) and clippy with warnings denied. The
      Windows build: clippy with warnings denied, from Linux (`--target x86_64-pc-windows-msvc`, with
      the C and resource steps stubbed, since a check never links); its tests run in CI on Windows.
    - The UI: typecheck, lint, 284 unit tests and 48 end-to-end tests in Chromium (3 new on a
      Linux-shaped PC: the screens, an AppImage update, a .deb update).
    - The probe on the development PC: 40 metrics and 7 unavailable, each with its reason; the readings
      match the machine (4 cores, 8 threads, caches, 4 llama.cpp threads, UHD Graphics on i915).
    - A release build signed with a throwaway key: `machlume-studio_0.3.0_amd64.deb` and
      `machlume-studio-0.3.0-1.x86_64.rpm` with their signatures, `machlume-studio.desktop` and the
      AppStream metadata inside; the manifest script wrote latest.json and SHA256SUMS from them and
      refused a .deb with one byte changed.
    - The app from that build, headless under Xvfb with a throwaway profile: the window mapped in 0.5 s
      with the window class the desktop entry names; Overview, Hardware, Live monitor, AI profiler, Your
      models, Measure, Verify and About rendered in WebKitGTK. Five things it showed were fixed: Windows'
      "busiest engine", the power tile's empty sub-line, the overflowing power reason, a GPU chart title
      and "Safari 60".
    - CI on GitHub, on the pull request: the UI checks, the Rust tests on Windows (75 passed, 2 opt-in
      skipped) and on Ubuntu 24.04 (114 passed, 2 opt-in skipped), and clippy on both, all passed.
  - **Not done.**
    - The release workflow, run by hand on the branch (2026-11-12), built the Windows installer and, on
      Ubuntu 22.04, the .deb, the .rpm and the AppImage (111.7 MiB), then stopped when signing them:
      the secret `TAURI_SIGNING_PRIVATE_KEY` does not hold the .key file's text (it decodes with "Invalid
      symbol 58, offset 1", as a Windows path would). The owner sets it from the file
      (`gh secret set TAURI_SIGNING_PRIVATE_KEY < "$HOME/.tauri/machlume-studio.key"`) and runs the
      workflow again; each build job now checks the key's form first.
    - No profiled Ollama run on Linux yet: Ollama is not installed on the development PC, and this
      session's safety policy blocked running a downloaded Ollama binary. The log parsing is tested on
      Linux-shaped logs and journal output.
    - On hardware this PC lacks: xe, amdgpu, NVIDIA and NPUs (ASSUMPTIONS.md A-40 to A-46); RAPL with
      access granted.
    - Whether WebKitGTK grants the window cross-origin isolation (WebAssembly threads) is not yet
      checked; the Verify screen says so when it does not.
