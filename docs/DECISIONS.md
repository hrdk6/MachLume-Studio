# Decisions

Each entry gives what was decided, why, and what was given up. The newest decisions are at the bottom of
each section.

## Verify engine: WebLLM 0.2.86 (MLC), not transformers.js

| Requirement from the brief | WebLLM | transformers.js 4.x (ONNX Runtime Web) |
|---|---|---|
| Separate prefill and decode timing | Yes. `usage.extra` reports `time_to_first_token_s`, `decode_tokens_per_s` and `time_per_output_token_s` from the engine's own counters. I read the code: prefill time runs from the start of `samplePrefillStep` to the first sampled token. | No split is exposed; it would have to be rebuilt from streamer callbacks on the main thread. |
| Small models (≈0.5–1.5B) | 36 prebuilt builds of the 14 dense models in the data file, 135M–4B | Yes |
| Documented quantization format | Yes: MLC source, `q4f16_1` = group 32, int4 with implicit offset 7, fp16 scale. Every build's `tensor-cache.json` gives exact in-memory bytes, which the model reproduces within 0.1%. | ONNX `q4`/`q4f16` exist; per-build layouts are less uniform |
| Mobile Chrome (Android) | Supported by WebGPU on Android 12+ with Qualcomm/ARM GPUs (Chrome 121+). Every f16 build has an f32-scale twin for GPUs without `shader-f16`. | Supported |
| Runs off the main thread | `WebWorkerMLCEngine` | Possible, more glue |

**Given up:**
- **No int8.** WebLLM ships no int8 builds for these models, so the quantization axis is fp32 / fp16 /
  4-bit with fp32 scales / 4-bit with fp16 scales.
- **Large JavaScript.** The engine is about 6 MB, loaded only on Verify (plus a 6 MB worker bundle).

**Version pinned:** `@mlc-ai/web-llm@0.2.86` in `package.json`. The data file records the builds and the
library version they belong to.

## Stack

- **Vite + Preact + TypeScript, hand-written SVG charts.** Preact keeps the main bundle small. Each
  chart is a small SVG component, so every mark is under my control: log-log paper, focusable points,
  draw-in animation, and text alternatives. A charting library would have hidden the roofline geometry
  that the project is about.
- **Hash routing.** The app is a static file set that the window loads from disk, so it needs no server
  and no routes of its own. Model weights are cached by WebLLM.
- **TypeScript 6.0.3, not 7.0.** TypeScript 7.0 (the native port) was out, but 6.0 is what the rest of
  the toolchain expects. All dependencies are pinned to exact versions that were at least two weeks old
  when chosen.
- **oxlint, not ESLint + typescript-eslint.** It is fast, needs no TypeScript peer version, and its
  correctness rules caught real issues (shadowing, unused code).

## Measurement

- **Measure achievable ceilings with my own kernels, not datasheet peaks.** The brief asks for the
  device's own ceilings. The FMA peak is kept as the classic roofline reference and drawn dashed.
- **GEMV bandwidth for decode weight streaming, read bandwidth for everything else.** On the Arc 130T the
  GEMV kernels reach 78–82% of DRAM peak, but streaming read reaches only 70%. Decode is matrix-vector
  work, so its ceiling should come from a matrix-vector kernel.
- **A 4-bit GEMV benchmark in the engine's exact layout,** instead of an assumed dequantization cost
  for decode. It measures the unpacking cost instead of guessing it.
- **Dispatch cost as a slope, not a single-op time** (the pitfall described in arXiv 2608.08730). The
  benchmark copies TVM's per-kernel pattern: uniform upload, new bind group, new compute pass. The upload
  was added after the Verify call counts showed one `writeBuffer` per dispatch.
- **A fresh adapter for every run.** Chrome 155 marks an adapter as consumed after one `requestDevice`.
- **Kernel self-checks against a CPU reference before timing,** so a fast but wrong kernel cannot
  produce a ceiling.

## Model

- **Pure and calibrated predictions, always labelled.**
  - The pure prediction uses only measured ceilings and has no fitted constants.
  - The calibrated one has exactly two parameters: an efficiency factor α and a per-pass overhead τ.
  - It is shown only after 3 verified runs and is graded leave-one-run-out.
  - On the development laptop two parameters are visibly not enough (structured residuals). This is
    kept as a finding rather than adding parameters.
- **Overhead is added, not overlapped.** I read the TVM WebGPU runtime: it encodes a whole forward into
  one command encoder, submits once, and waits. Nothing overlaps.
- **The LM head runs on the last prompt token only during prefill.** This is read from MLC's model code
  (`index_last_token`). It changes TTFT for large vocabularies noticeably.
- **The sampler's softmax is in the model; its argsort is not.** I read WebLLM's sampler: even greedy
  decoding runs a softmax, a full-vocabulary argsort and top-p on the GPU. The softmax traffic is easy to
  count. The sort's pass count depends on TVM's implementation, so it is left out, and the kernel profile
  measured it later (0.4–0.8 ms per token).
- **Predictions are frozen into each run.** A later model change cannot silently rewrite a past error.

## Verify

- **Count before timing, then profile.** The worker wraps WebGPU entry points to count calls and the
  time spent blocked on GPU promises. A separate, never-timed generation adds timestamp queries per pass,
  attributed to kernels by TVM's pipeline entry-point names. That turned a 2–3× unexplained gap into
  measured parts: matmul efficiency, latency-bound attention, idle waits, and CPU time.
- **The warm-up comes before the prefill-only generation.** The first version had them the other way
  round, the shader-compilation wait was counted as prefill, and a per-token wait came out negative.
- **The Cache API is probed, with IndexedDB as the fallback.** A browser profile refused Cache Storage
  during testing ("Unexpected internal error"). Real users can hit the same thing.

## Recommendation and quality data

- **Published numbers only, with metrics kept apart.**
  - Each value carries `source_url` and `retrieved_on`.
  - MMLU 5-shot (base), MMLU 5-shot (instruct), MMLU cloze 0-shot, MMLU-Pro and MMLU-redux are separate
    metric ids and are never plotted on one axis.
- **4-bit quality is unknown by default.** No source publishes quality for MLC's q4 schemes. An opt-in,
  clearly labelled assumption lets the user rank 4-bit builds by the unquantized score. Next to it, the
  app shows Meta's published 4-bit results for Llama 3.2 1B as context for how optimistic that is.
- **A 2-D Pareto front with selectable axes.** The 3-D version was the first item on the brief's
  drop list.

## Design

- **A bench instrument with a machined faceplate.**
  - The page is one faceplate: true black in the dark theme for OLED screens, a pale grey in the light
    one. What you read sits in pockets set into it, and what you press is a rounded key.
  - Radius follows size: pockets (panels, tiles, charts) 16px, the wells, fields and keys inside them
    10px, and tags, lamps and step badges fully round.
  - Structure comes from tone and space. A hairline is drawn only where rows must line up (tables,
    findings) or content scrolls under the window's chrome. Only floating layers (the command palette,
    toasts) cast shadows; there are no gradients, glows or blur, which also keeps the app's own cost low.
  - Every chart is black glass in both themes. The semantic colour tokens switch to phosphor traces
    inside a screen, so charts need no theme code.
  - One typeface, Archivo, self-hosted under the OFL. Its width axis does the work: extended for
    headings, condensed for readouts.
- **Rounded, not square (2026-11-09, at the owner's request).** The 2026-10-25 redesign made every
  corner square and drew every structure as a 1px rule; the owner found the boxes and corners
  unnecessary and asked for a softer interface. The true-black theme, the colours, the type and the
  charts stayed.
  - **Given up:** the ruled, rack-panel look of the 0.2.0 and 0.3.0 releases.
- **No WebGPU status in the top bar (2026-11-09).** It said "WebGPU ready" on every screen, which is
  true whenever the app works. The screens that use WebGPU (Measure and Verify) say when it is missing
  and that the CPU path still works.
- **Colour follows the part.**
  - On every chart the CPU is amber, memory teal, the GPU and NPU blue, and heat red, wherever the
    series sits in its chart. Package power, disk and network belong to no one part, so they are neutral.
  - A GPU engine's colour says what it does: compute is amber like the CPU, copying is teal like memory.
  - A second series that would match takes the next free colour; colour never depends on rank.
- **One time cursor.**
  - Pointing at a chart marks the same sample on every chart on the screen, with each legend reading
    that moment. It is what makes a spike in one metric comparable with the others.
  - It holds a sample's time, not a pixel, so on a live chart it stays on the spike being read while
    the traces scroll. Only the cursor's marks and the legends subscribe to it, so moving the pointer
    re-renders no chart, and it updates at most 30 times a second, since every chart on the screen
    repaints for each move.
- **Findings are ordered by what they mean, not by when they were computed.**
  - What may have cost speed leads. Nothing says "critical": most findings are readings that fit an
    explanation, and the app does not claim more than that.
  - Actions only do what the app can do. It cannot change Ollama's settings, so advice offers to
    measure them ("Profile at 14 threads"), not to apply them.
- **Motion with meaning only.**
  - The roofline draws itself in causal order (bandwidth slope, then compute roof, then ridge).
  - It builds live while benchmarks run, and readouts settle after a fresh measurement.
  - Points glide when inputs change.
  - Everything stops under `prefers-reduced-motion`.

## Every device: a CPU backend

- **Measure and verify the CPU when the window has no WebGPU adapter, instead of stopping.** A PC can
  lack a usable adapter (a missing or blocklisted driver, or only the software renderer). Manual ceilings
  were the only path there before. Now every step works wherever WebAssembly SIMD does.
- **CPU engine: wllama 3.8.1 (llama.cpp), not transformers.js.**
  - llama.cpp's server API reports prompt and generation timings from its own counters, the same split
    as WebLLM's.
  - Its block formats (Q4_0, Q8_0) are documented in source and give exact bytes per tensor from the
    file header.
  - It runs in workers, with threads when the page is cross-origin isolated.
  - transformers.js gives no prefill/decode split.

  **Given up:** about 9 MB of WebAssembly (16 MB for the compatibility build), loaded only when CPU
  Verify runs.
- **Hand-written WebAssembly kernels, not a JavaScript benchmark.** JavaScript has no SIMD, and the engine's
  speed depends on SIMD block dot products. The kernels are written in the WebAssembly text format and
  compiled by wabt at build time, and the binary is committed and checked against its source in CI. No
  C toolchain is needed, and every instruction is visible in review.
- **Each benchmark thread owns its memory.** The CPU suite runs N independent workers rather than one
  shared-memory program. It needs no `SharedArrayBuffer`, so it works even where the page is not isolated.
- **Benchmark on the engine's thread count.** Running the ceilings on more threads than the engine uses would
  make every prediction optimistic by the ratio.
- **COOP + COEP on the whole window.** WebAssembly threads need cross-origin isolation.
  - The risk was the GPU engine's downloads; they are CORS fetches, which `require-corp` allows.
  - It was verified by a full GPU Verify run under the new headers, with identical results.
- **Self-host the engine's compatibility build** (`@wllama/wllama-compat`). The library otherwise fetches
  it from jsDelivr at run time, which would add a third-party script host to the CSP. The worker is passed
  as code (`?raw`), and the build checks both binaries match the packages byte for byte.
- **Keep wllama's own build choice.**
  - On one thread, the 64-bit-memory default build is about 15% slower than the 32-bit compatibility
    build.
  - On 7 threads it is faster: 78 against 59 tok/s.
- **Fall back to in-memory downloads without private file storage.** Where the origin-private file system
  is missing or refuses writes, the model file is fetched into memory and not cached, instead of failing.
- **GGUF sources.** I use official repositories (Qwen, ggml-org) where they publish Q4_0 and Q8_0, and
  bartowski's conversions otherwise. The build script refuses any file whose header disagrees with the
  official architecture config.

## Production hardening

- **One error boundary per screen.** A crash in one screen shows what happened and offers try-again,
  reload and report. Navigation and saved data keep working.
- **Refuse results from a hidden window.** A minimised or hidden window is throttled, so a benchmark
  sample or a Verify run that spent time hidden is discarded with an explanation, never saved.
- **CSP adjustments:**
  - allow inline style *attributes* only (`style-src-attr 'unsafe-inline'`);
  - never inline WebAssembly as a `data:` URL.
- **Test in Chromium in CI** at a wide and at the narrowest window, with a real CPU measurement. WebView2
  is Chromium, so no other engine matters to the app.

## Ollama profiling

- **A unique tag before every profiled prompt, not an API option.** Ollama reuses the KV cache of a
  matching prompt prefix, and its API has no option to stop that, so a repeated prompt reported a
  1,093 tok/s "prefill". Unloading the model before each run would turn every run into a cold start.
  The profiler's prompts are its own, not the user's; the profiler says what the tag is, and each run
  saves it (`promptTag`).
  - **Given up:** a few prompt tokens that are not the prompt's text.
- **Prefill counts only the prompt tokens Ollama evaluated (2026-11-08).** Even with the tag, Ollama
  0.40.15 reuses what still matches the run before (the chat template's opening and the tag's first
  characters) and reports it as `prompt_eval_cached_count`; its prompt timer covers only the rest.
  Prefill speed, its prediction and the calibration use the evaluated tokens, with the reused ones as
  context. Older Ollama versions report no count, and their runs are taken as they are.
- **Loopback only, even with `OLLAMA_HOST`.** The app follows `OLLAMA_HOST` as Ollama reads it, so a
  changed port works, and reaches 0.0.0.0 or `::` on `127.0.0.1`. A run on another machine would be
  paired with this PC's counters, so any other address is refused, with the reason.
  - **Given up:** profiling an Ollama reachable only at a network address, such as one bound to a
    single LAN interface.

## A desktop app only

- **2026-11-04: desktop only.** MachLume Studio is a Windows desktop app and nothing else: no hosted
  version, no shared database, no service worker or web manifest. The Measure, Predict, Verify and
  Recommend screens stay, because Measure is how the native CPU ceilings are made and all four run in
  the app's window on the native CPU kernels, WebGPU or WebAssembly.
  - **Why.** The product is the telemetry and the Ollama profiler, which a page cannot do. Anything
    hosted would be a second product to maintain, and a way for data to leave the PC.
  - **Given up.** Comparing devices through shared medians, and tests in Firefox and Safari engines,
    which the app never runs.

## Customer release hardening (2026-11-09)

At the owner's request, before the app goes to many customers. Four reviews by the ECC plugin's agents
(the Rust core, security, the TypeScript interface, silent failures) were checked against the code and
these decisions; PLAN.md's status note lists what was fixed and what was kept.

- **One measurement at a time.** A benchmark and a profiled run share one slot in the native core. Each
  loads the processor and would spoil the other's numbers, and two profiled runs would unload each
  other's model. A second request is refused, naming what is running. Stop (the benchmarks' cancel)
  also stops a profiled run, even while Ollama is still loading the model.
- **Nothing that waits runs on the window's thread.** Reading and writing sessions and reports, and
  every call to Ollama, run on worker threads, so a hung Ollama or a slow disk cannot freeze the window.
- **Ollama's own words.** When Ollama refuses (a model too big for the free memory, a model not found),
  the app shows Ollama's message rather than the HTTP status.
- **A record of internal errors, kept on the PC.** Release builds have no console, so a panic is written
  to `logs\crash.log` in the app's local data folder, and a failure while starting says so in a message
  box. A telemetry source that fails is dropped and named, and the other sources go on. Nothing is sent:
  a customer attaches the file to a report if they choose.
  - **Given up:** crash reports that reach the developer on their own.
- **Links open in the browser.** The window shows only the app. A web link the user clicks opens in the
  default browser, and the window never navigates away; left to WebView2, a plain link replaced the app
  with no way back, and a `target="_blank"` link did nothing.
- **OpenVINO only from folders no other account can change.** The search covers the user's profile and
  Program Files. One found elsewhere (`C:\ProgramData`, a folder at the root of a drive) is named and
  left alone unless `MACHLUME_OPENVINO` names it. That keeps the 2026-11-08 reasoning, that a planted
  library gains nothing the user did not already have, true of every folder the app loads from unasked.
  - **Given up:** finding an all-users conda install in ProgramData without the variable.

## Updates from GitHub Releases (2026-11-09)

At the owner's request, so that a customer hears of a fix without visiting GitHub. The owner chose each
of the choices below; it changes the rule, kept since the app became desktop only, that it goes online
only when asked.

- **A check when asked, and once a day unless turned off.** Check for updates, on the About screen, asks
  for one small file, `latest.json`. While the daily check is on (the default; a switch on About turns
  it off), the app also asks a few seconds after start-up, and again whenever a day has passed with it
  open: at most once a day, whether or not the check succeeds. A newer version shows as a key in the top
  bar and, on About, with its notes. Nothing is downloaded until the user presses Download and install.
  - **Why daily.** A button alone reaches only the customers who look for it, and About is reached from
    the command palette.
  - **Given up:** going online only when asked. With the daily check on, GitHub sees each PC's internet
    address about once a day, and the download count of `latest.json` roughly counts the checks. The
    request carries nothing else about the user or the PC.
- **Tauri's updater plugin (2.14.0, its Rust crate and JavaScript package), not code of our own.** It
  downloads over HTTPS from the address in `tauri.conf.json`, runs an installer only if its minisign
  signature matches the public key built into the app, and runs the NSIS installer in its passive mode:
  a progress bar and no questions; the app closes and opens again as the new version.
  - **The signature must name the version** (`requireSignedVersion`). `latest.json` itself is not
    signed, so without this, whoever could change it could pair a higher version number with an older,
    validly signed installer. No earlier release was signed for the updater, so nothing is lost.
  - **Two permissions,** check and download-and-install, not the plugin's default set.
- **Installers in a public repository of their own.** The source repository is private, and its release
  files answer 404 to anyone signed out, which every customer's app is. Installers and `latest.json` are
  published in `hrdk6/MachLume-Studio-releases`, and the app reads its latest release.
  - **Full releases, not pre-releases.** GitHub's "latest release" address skips pre-releases, and all
    three releases so far were pre-releases.
- **The signing key stays with the owner.** It is made once with `npx tauri signer generate`. The private
  key and its password are kept as the release workflow's secrets (`TAURI_SIGNING_PRIVATE_KEY`,
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), never in the repository; only the public key is in
  `tauri.conf.json`. Signatures are made only by a build with `--config src-tauri/tauri.release.conf.json`,
  so building from source needs no key.
  - **Given up:** a lost private key means installed copies accept no further update; their users would
    download the next version by hand, once.
- **`latest.json` only for an installer the app will accept.** `scripts/updater-manifest.mjs` checks the
  signature as the plugin does (the key, the file, the signed version) before it writes the file.
- **Given up, overall:** a TLS client in the native core (the plugin's reqwest, with rustls). Customers on
  0.3.0 and earlier install the first version with the updater by hand.

## Linux (2026-11-11)

At the owner's request: MachLume Studio becomes a Windows and Linux desktop app. It changes the rule of
"A desktop app only" (2026-11-04) that the app is a Windows app and nothing else; the rest of that entry
stands.

- **One app, two native sides.** The screens, the model and the profiler are shared. Linux gets its own
  discovery (`hardware/linux.rs`, `npu_linux.rs`) and telemetry providers (`telemetry/linux.rs`,
  `linux_gpu.rs`, `linux_npu.rs`), read from `/proc` and `/sys` as a normal user, beside the Windows
  ones; the UI reads the OS from `HardwareInfo.platform` and words what it shows accordingly.
  - **Why.** The product is the telemetry and the profiler, and Linux exposes the same quantities to a
    normal user, often more directly (the CPU package's own sensor, fans, memory pressure).
  - **Given up:** WebGPU in the window. WebKitGTK, Tauri's engine on Linux, does not offer it, so the
    GPU benchmarks and GPU verification run on Windows only. WebView2 is no longer the only engine the
    screens must work in.
- **Device keys on Linux are PCI addresses.** A GPU or NPU is keyed `pci_0000_00_02_0` in metric ids, as
  a LUID keys it on Windows. The field keeps its name, `luid`, so sessions saved by earlier versions read
  unchanged, and the UI treats the key as opaque except to show it.
- **RAPL power stays unavailable without a permission, with the reason.** Linux lets only root read
  `energy_uj` since CVE-2020-8694. The app does not ask for root and does not estimate power some other
  way; docs/LINUX.md shows how to give an account read access and what that exposes.
  - **Given up:** package power, and the power observations of a profiled run, on most Linux PCs.
- **GPU engine time from the kernel's DRM client statistics, for the user's own programs.** Linux shows a
  process's GPU files only to its owner, so an Ollama service running as the user `ollama` is not in the
  per-engine figures. The GPU's busy share comes from the driver (RC6 residency on Intel,
  `gpu_busy_percent` on AMD, NVML on NVIDIA) and covers every program. Labels say "(your programs)" where
  that matters.
- **Ollama's log from the systemd journal, through journalctl.** The official Linux install runs Ollama
  as a system service that logs to the journal, not to a file. The app runs `/usr/bin/journalctl` by its
  full path with fixed arguments (this boot, the `ollama.service` unit, JSON, at most 20,000 messages),
  stops it after 5 s and reads at most 16 MiB. A file named by `MACHLUME_OLLAMA_LOG`, or
  `~/.ollama/logs/server.log`, comes first.
  - **Why journalctl, not the journal files.** Their format is internal to systemd, and journalctl
    applies the journal's own access rules: an account outside the reader groups gets nothing, and the
    profiler then says how to join one.
  - **Given up:** "Version 1 spawns no subprocesses" (DESKTOP_ARCHITECTURE.md §6). The rule it falls
    under is the one stated for later subprocesses: a fixed binary with validated arguments. Links open
    the same way, through `/usr/bin/xdg-open`.
- **Vendor libraries by dlopen, from folders no other account can change.** NVML and Level Zero by their
  bare names (the dynamic linker finds the driver's copies in the system folders). OpenVINO from the
  user's install only when that folder, every folder above it and the library belong to the user or to
  root and no other account can write to them; a folder that fails is named and skipped, unless
  `MACHLUME_OPENVINO` names it. This is the Linux form of the Windows rule (inside the user's profile or
  Program Files).
- **Packages built on Ubuntu 22.04: an AppImage, a .deb and an .rpm.** glibc 2.35 and WebKitGTK 4.1 are
  the oldest they need, so they run on Ubuntu 22.04, Debian 12, Fedora 36 and later.
  - **Given up:** Linux distributions older than those, and Arm64 builds, for now.

## Updates on Linux (2026-11-11)

- **The AppImage updates itself; a .deb or .rpm is announced, not installed.** Tauri's updater replaces an
  AppImage in place, as the user, after the same signature check as on Windows, and the app then offers
  to restart (the updater does not restart it on Linux). For a .deb or .rpm the updater would run dpkg or
  rpm through pkexec or sudo: the app never asks for administrator rights, so it shows the new version,
  its release page and the one command that installs it.
  - **Given up:** one-click updates for .deb and .rpm installs.
- **latest.json lists every package.** `linux-x86_64` and `linux-x86_64-appimage` point at the AppImage;
  `linux-x86_64-deb` and `linux-x86_64-rpm` at the packages when the bundler signed them, so those copies
  find their own version. A separate job without secrets checks every signature before it writes
  latest.json and SHA256SUMS; one failed check refuses the whole release.
- **A restart command.** `restart_app` starts the app again after an in-place update: the app's 19th
  command, allow-listed in `capabilities/default.json`.
