# MachLume Studio

MachLume Studio is a desktop app for Windows and Linux. It watches what a PC's hardware does while a
local language model runs, measures the ceilings that hardware can actually reach, and predicts with a roofline model how
fast a model will go. It then checks the prediction against a real run. When the prediction is wrong, it
shows by how much and which measured cause explains it.

**Download:** [MachLume Studio Desktop 0.3.0 (preview)](https://github.com/hrdk6/MachLume-Studio/releases/tag/desktop-v0.3.0)
is an unsigned installer, so Windows SmartScreen asks once. Earlier previews were called Roofline Lab.
0.3.0 installs beside one and copies its saved runs across on first start. You can then uninstall
Roofline Lab. From the next release, each one also carries Linux packages: an AppImage, a .deb and an
.rpm ([docs/LINUX.md](docs/LINUX.md)).

It is a Tauri 2 app: a Rust core reads the PC's own telemetry, and the interface runs in the system's web
view, WebView2 on Windows and WebKitGTK on Linux. What it does (on Windows; Linux reads the same
quantities from /proc and /sys, as [docs/LINUX.md](docs/LINUX.md) lists):
- **Live telemetry,** read without administrator rights or drivers:
  - CPU per core and effective clock;
  - memory and hard page faults;
  - processor package, core and integrated-GPU power (RAPL);
  - thermal throttle flags;
  - GPU engines and GPU memory;
  - Intel GPU clock and power, from the Intel driver's own control library (IGCL);
  - NPU busy time and memory, from DXCore;
  - disk and network.
- **The NPU, found and put to work.** The app finds the PC's neural processing unit (Intel AI Boost,
  AMD Ryzen AI, Qualcomm Hexagon) through DXCore and Plug and Play, never from the CPU model. It keeps
  three facts apart:
  - detected: the NPU's driver, IDs and status, and the vendor's published peak for the processor;
  - measured live: how busy it is and the memory it uses, or why its driver reports no reading;
  - ran work: a benchmark through OpenVINO, confirmed by OpenVINO and by Windows' own NPU counters.

  Every profiled Ollama run also records whether the NPU did any work ([docs/NPU.md](docs/NPU.md)).
- **Your models.** Every model in your Ollama library, checked against this PC:
  - whether it fits in memory;
  - how fast it will answer a typical chat turn;
  - which thread count is fastest, measured with the native kernels;
  - whether the integrated GPU would help.
- **An AI profiler.** It runs a model from your Ollama library and splits the recording into load,
  prefill and decode using Ollama's own timers, on the same clock as the samples.
- **Observations with their strength stated:** where the model ran, weight-streaming rate, energy per
  token, clock changes, whether loading read from disk, memory pressure and throttling.
- **Native CPU benchmarks.** These are llama.cpp's own x86 kernels: the repacked 4-bit GEMM and GEMV,
  the block dot products and f16 attention. They are ported to Rust, checked against a scalar reference,
  and timed on the threads Ollama uses.
- **A prediction for every run.** Before looking at the run's timings, the app predicts its prefill time
  and decode speed from three things:
  - the model's tensor table;
  - those ceilings;
  - llama.cpp's configuration, read from Ollama's log.

  It then plots both phases on the roofline next to what happened.
- **Calibration from your own runs.** Saved runs fit the gap between roofline and reality, per phase.
  Every run is graded by a fit that never saw it, and the app says when calibration does not help.
- **Compare and export.** Tick saved runs to see them side by side, with the best value in each row
  marked. Any run can be exported as one self-contained HTML report that opens offline in any browser.
- **A first-run checklist** on the overview takes a new user from installing Ollama to a calibrated
  prediction.
- **Your bests and the next experiment.** The overview keeps your fastest generation, fastest prompt
  processing and least energy per token for your most-used model. It suggests the next run worth
  making: a model never profiled, a thread count never tried, a long prompt, or simply beating your
  best. A run that beats it is marked as a new personal best.
- **Built for daily use:**
  - a live readout of CPU, package power, memory, GPU and NPU in the top bar on every screen;
  - point at any chart, or use the arrow keys, to read every chart on the screen at that moment;
  - findings and advice as rows that lead with what may have cost speed, each with its numbers beside it;
  - Ctrl+K (or /) opens a command palette for every screen, the theme and each Ollama model;
  - a true-black theme for OLED screens and a light one, with rounded panels and keys and no gradients;
  - charts drawn at the window's own pixel size, so text and traces stay sharp at any scale;
  - each CPU, GPU and NPU shown with its icon and its exact name, as hardware discovery reports it;
  - a key in the top bar when a new version is out, with its notes on the About screen; it installs
    only when you ask (the daily check can be turned off);
  - a short film on first start, flowing from the PC's parts up into the logo, which then follows the
    pointer until the first click.

![Desktop overview: live CPU, power, memory, GPU and per-core load](docs/screenshots/desktop/home.png)

![The NPU on the Hardware screen: detected, measured live, and verified running work](docs/screenshots/desktop/hardware-npu.png)

| Your models: fit, speed and what to do | Thread counts, measured on whole runs and on the kernels |
|---|---|
| ![Your models](docs/screenshots/desktop/models.png) | ![Thread count](docs/screenshots/desktop/models-threads.png) |

![Two saved Llama 3 runs compared: 14 threads against Ollama's default 7](docs/screenshots/desktop/compare.png)

| A Llama 3 8B run, phase by phase | What the measurements show |
|---|---|
| ![Profiler timeline](docs/screenshots/desktop/profiler-timeline.png) | ![Observations](docs/screenshots/desktop/profiler-observations.png) |

![Prediction vs an 833-token Llama 3 run, on this PC's roofline](docs/screenshots/desktop/profiler-prediction.png)

Measured on the development laptop (Core Ultra 5 225H):
- **Llama 3 8B in Ollama ran 100% on the CPU** at 12.5 tok/s. That is 54.5 GB/s of weight reads, the same
  as the measured memory bandwidth.
- **Predicted from the roofline:** 16 runs from 42 to 1,652 prompt tokens, against the median error of
  the pure prediction.
  - Prefill: calibrated 2.4% (pure 4.8%). llama.cpp reaches about 94% of the measured GEMM ceiling.
  - Decode: calibrated 3.8% (pure 9.6%). The pure figure is high because the profile was measured with
    the PC in a faster state than during the runs.
  - Long-context slowdown: predicted 13.7%, measured 11.4%. This comes from a benchmark of llama.cpp's
    own attention loop ([MODEL.md §11–12](docs/MODEL.md)).

![Calibration from saved runs, every run graded leave-one-out](docs/screenshots/desktop/profiler-calibration.png)
- **Energy:** package power doubled to 44 W, which is 3.5 J per token.
- **Memory:** hard page faults rose 17-fold during decode, because the laptop had only 2 GB of RAM free.
- **NPU (Intel AI Boost):**
  - an FP16 matrix multiply ran at 3.13 TOPS through OpenVINO, 48% of OpenVINO's FP16 peak;
  - one-token work read weights at 53.7 GB/s, about what the CPU reaches;
  - Ollama did not use the NPU: 0 ms of NPU time during a Llama 3 run.
- **Threads:** at 14 threads instead of Ollama's default 7, Llama 3 processed prompts about 35% faster
  (46 → 63 tok/s), but generated no faster (11.9 → 11.4 tok/s). Its llama.cpp kernels alone gain 18%
  on both, so the app recommends 14 threads only for long prompts, and only after the user's own runs
  show it.

Architecture, telemetry matrix and permissions: [DESKTOP_ARCHITECTURE.md](DESKTOP_ARCHITECTURE.md).
Milestones and status: [PLAN.md](PLAN.md).

**Build it from source.** It needs Rust (stable) and Node 22.12 or newer. On Windows, also the Visual Studio C++
build tools (MSVC); WebView2 ships with Windows 11. On Linux, WebKitGTK 4.1 and the other packages
[docs/LINUX.md](docs/LINUX.md#build-from-source) lists. [Ollama](https://ollama.com) is optional and enables
the AI profiler.

```bash
npx tauri dev
```

`tauri dev` compiles the Rust side without optimisation, so the native benchmarks run slowly there.
Measure with a release build:

```bash
npx tauri build
```

The build writes an installer to `src-tauri/target/release/bundle/nsis/` on Windows, and an AppImage, a
.deb and an .rpm under `src-tauri/target/release/bundle/` on Linux. The Rust tests run on the machine's
real counters:

```bash
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

**Privacy and permissions.** As on Windows below; the Linux equivalents (what it reads, the two programs
it runs, the libraries it may load, and the folders) are in [docs/LINUX.md](docs/LINUX.md).
- The app runs as a normal user and installs no drivers.
- It reads hardware counters and the names of processes using the GPU, as Task Manager does. On Intel
  GPUs it also loads the driver's `ControlLib.dll` from System32, read only.
- For the NPU it loads Level Zero and Direct3D 12 from System32. When you open the Hardware screen it
  also loads OpenVINO, from your own install.
- It talks to Ollama on this PC only, over loopback: `127.0.0.1:11434`, or the port `OLLAMA_HOST` sets.
  It downloads a model from Hugging Face only when you ask the Verify screen to run one.
- It asks GitHub whether a newer version is out when you press Check for updates on the About screen,
  and once a day unless you turn the daily check off there. A check fetches one small file; GitHub sees
  your internet address, as for any download, and nothing else is sent. A new version is downloaded and
  installed only when you ask, and only if the installer carries the project's signature.
- Nothing is uploaded: there are no accounts, analytics or trackers. A link to a web page opens in your
  browser, and only when you click it.
- Recorded sessions stay in its data folder. Exported reports go to `Downloads\MachLume Studio`, never
  over an existing file.
- If something inside the app fails, it notes what and where in
  `%LOCALAPPDATA%\app.machlumestudio.desktop\logs\crash.log`, on this PC only. Attach that file if you
  report a problem; the About screen shows the version to quote.
- On first start it copies runs saved by Roofline Lab (`%APPDATA%\app.rooflinelab.desktop\sessions`)
  into its own folder. It leaves the originals in place.
- The UI can call only the 21 commands its capability file allows: the app's own 19 (the 19th restarts
  the app after an update installed in place), and the updater's check and install.

## How it works

```mermaid
flowchart LR
  M["<b>1 · Measure</b><br/>GPU: WGSL FMA, tiled GEMM,<br/>stream, GEMV, dispatch<br/>CPU: native or WASM SIMD<br/>block dots, stream, GEMV"]
  C(["<b>Device ceilings</b><br/>median, CV, n"])
  P["<b>2 · Predict</b><br/>per-op FLOPs and bytes<br/>max(compute, memory)<br/>+ GPU launch overhead"]
  V["<b>3 · Verify</b><br/>GPU: WebLLM + call counts<br/>+ kernel timestamps<br/>CPU: llama.cpp timers"]
  E["<b>4 · Explain</b><br/>error by phase and cause<br/>calibrated fit,<br/>leave-one-out"]
  R["<b>5 · Recommend</b><br/>every model x format<br/>under RAM, TTFT, speed<br/>and quality limits"]

  M ==> C
  C ==> P
  P ==> V
  V ==> E
  C -.-> R
  E ==> R

  classDef measure fill:#fff1d6,stroke:#e8960c,stroke-width:2px,color:#4a2c00
  classDef ceilings fill:#ffe0b2,stroke:#c25e00,stroke-width:3px,color:#3b1d00
  classDef predict fill:#d6ecff,stroke:#2a7de1,stroke-width:2px,color:#06284d
  classDef verify fill:#d9f5e3,stroke:#1f9d55,stroke-width:2px,color:#0a3a1f
  classDef explain fill:#fde0e0,stroke:#d6453d,stroke-width:2px,color:#4d0f0b
  classDef recommend fill:#ece0fb,stroke:#7c4dcc,stroke-width:2px,color:#2a0f55
  class M measure
  class C ceilings
  class P predict
  class V verify
  class E explain
  class R recommend
  linkStyle 0,1,2,3,5 stroke:#555,stroke-width:3px
  linkStyle 4 stroke:#7c4dcc,stroke-width:2px,stroke-dasharray:5 4
```

Each step feeds the next: the measured ceilings are the only input to the prediction, the verified run is the
only thing the prediction is judged against, and Recommend uses both.

And how the desktop app itself is put together:

```mermaid
flowchart TB
  subgraph PC["Your Windows PC"]
    direction TB
    HW["<b>Hardware</b><br/>CPU, GPU, NPU, memory,<br/>disk, network"]
    OLL["<b>Ollama</b><br/>127.0.0.1"]
    subgraph APP["MachLume Studio"]
      direction TB
      CORE["<b>Rust core</b><br/>PDH, DXCore, IGCL counters<br/>native CPU kernels<br/>OpenVINO NPU runs<br/>session storage"]
      UI["<b>Interface</b> in WebView2<br/>Overview, Hardware, Live monitor,<br/>Your models, AI profiler,<br/>Measure to Recommend"]
    end
  end
  HF[("Hugging Face<br/>model files, only when<br/>you ask Verify to run one")]
  GH[("GitHub Releases<br/>a newer version: checked once a day<br/>or when you ask, installed when you ask")]

  HW ==>|"live telemetry"| CORE
  OLL ==>|"run timings, log"| CORE
  CORE ==>|"20 allow-listed commands"| UI
  HF -.->|"download"| UI
  GH -.->|"update check"| CORE

  classDef hw fill:#fff1d6,stroke:#e8960c,stroke-width:2px,color:#4a2c00
  classDef ext fill:#ece0fb,stroke:#7c4dcc,stroke-width:2px,color:#2a0f55
  classDef core fill:#d6ecff,stroke:#2a7de1,stroke-width:2px,color:#06284d
  classDef ui fill:#d9f5e3,stroke:#1f9d55,stroke-width:2px,color:#0a3a1f
  class HW hw
  class OLL,HF,GH ext
  class CORE core
  class UI ui
  style PC fill:#f6f7f9,stroke:#9aa3af,stroke-width:1px,color:#222
  style APP fill:#ffffff,stroke:#2a7de1,stroke-width:2px,stroke-dasharray:6 4,color:#06284d
  linkStyle 0,1,2 stroke:#555,stroke-width:3px
  linkStyle 3,4 stroke:#7c4dcc,stroke-width:2px,stroke-dasharray:5 4
```

1. **Measure.**
   - **On the GPU,** WGSL compute shaders in the window's WebGPU time:
     - register-only FMA chains (the peak);
     - a register-blocked tiled GEMM (the achievable matmul rate);
     - streaming reads and copies over a buffer far larger than any cache;
     - matrix-vector products in f32, f16 and the GPU engine's 4-bit layout;
     - the cost of one more kernel launch and of a GPU→CPU round trip.
   - **On the CPU,** hand-written WebAssembly SIMD kernels ([src/cpu/kernels.wat](src/cpu/kernels.wat))
     time the same block dot products llama.cpp runs (q4_0 × q8_0, q8_0 × q8_0, f32). Each runs twice:
     - in cache, which is the prefill compute roof;
     - streaming from memory, which is the decode roof.

     They run on as many threads as the engine will use, plus a register-only SIMD peak and a stream read.

   Every number is the median of K runs after warm-up, with its spread. Every kernel is checked against a
   reference before it is timed. Details: [docs/METHODOLOGY.md](docs/METHODOLOGY.md).
2. **Predict.** A small roofline model in pure functions (`src/model/`) counts FLOPs and bytes for each
   operation class of a transformer and takes the slower of compute and memory for each.
   - On the GPU it adds the measured launch and round-trip overhead.
   - CPU builds use the exact bytes per operation read from each GGUF file's header (files mix 4-, 6- and
     8-bit tensors).
   - Nothing is fitted in the pure prediction. Derivation and a hand-worked example: [docs/MODEL.md](docs/MODEL.md).
3. **Verify.** A real small model runs on the device: one warm-up, then three greedy generations of exactly
   64 tokens at about 32, 128 and 512 prompt tokens. Time to first token (TTFT) and decode speed come from
   the engine's own counters.
   - **GPU:** the engine is WebLLM 0.2.86, in a Web Worker. The worker counts every WebGPU call, and a
     separate profiled generation times every kernel with GPU timestamps.
   - **CPU:** the engine is llama.cpp compiled to WebAssembly (wllama 3.8.1), CPU only.
4. **Explain.** Each candidate cause of the error is checked against what was measured and labelled
   supported, not supported, or not enough evidence. Candidates include slow engine kernels, launch
   overhead, idle waiting, sampling, context length and throttling. After three runs, a calibrated
   prediction appears: it has two fitted parameters and is graded leave-one-run-out.
5. **Recommend.** Every model and format the profile's engine can run is checked against your RAM, TTFT
   and speed targets, plus an optional quality floor. Each rejected configuration shows the limit that
   eliminated it. Quality numbers come only from published sources; where none exists, quality is shown as
   unknown.
## The model in one page

For a model with L layers, width d, h query heads, h_kv KV heads of size d_h, FFN width d_ff and vocabulary
V, stored at b_w bytes per weight (0.5625 for 4-bit with a 2-byte scale per 32 weights) and a bytes per
activation/KV element:

| Phase | Op | FLOPs | Bytes |
|---|---|---|---|
| decode (1 token, KV length c) | projections + FFN + LM head | 2 × weights | weights × b_w (CPU: exact bytes from the file) |
| | attention | 4·L·h·d_h·c | 2·L·h_kv·d_h·c·a (read K and V) |
| prefill (P tokens) | projections + FFN | 2 × weights × P | weights × b_w (read once per chunk) |
| | causal attention | 2·L·h·d_h·P(P+1) | Q, K, V, O traffic |
| | LM head | last token only | V·d·b_w |

**Time.** Each op takes t = max(FLOPs / C + dequant / (Π/2), bytes / β). C and β are the measured ceilings
that match the op:
- **GPU:** the tiled GEMM rate and the GEMV bandwidth of the weight format.
- **CPU:** the in-cache dot rate and the DRAM GEMV rate of the tensor's block format.

On the GPU a phase adds n_dispatch · t_dispatch + n_sync · t_sync. The engine encodes, submits and waits in
sequence, so nothing overlaps.

**Decode is memory-bound on the GPU:** about 2 FLOPs per weight against b_w bytes per weight gives 1–3.6
FLOP/byte, far left of the ridge (48 FLOP/byte on the development laptop). **On the development laptop's CPU, 4-bit decode
is limited by arithmetic as much as by memory:** the 4-bit dot rate (about 120–140 GFLOP/s on 7 threads)
and the 4-bit GEMV bandwidth (35 GB/s × 3.6 FLOP/byte) nearly meet.

**Memory.** Weights at b_w: the formula reproduces every WebLLM build's in-memory bytes within 0.1%. For
GGUF files the model uses each file's tensor bytes, and a test checks that the per-operation bytes add up
to the file within 1%. The KV cache needs 2·L·h_kv·d_h·a per token. WebLLM allocates it
in 16-token pages; llama.cpp reserves its whole context window up front.

## Results on the development laptop

Intel Core Ultra 5 225H (Arc 130T iGPU, 14 logical cores, DDR5-5600 dual channel). Raw data is in
[docs/evidence/](docs/evidence/).

**GPU (WebGPU, in a Chrome 155 window)**

| Ceiling | Measured | Reference |
|---|---|---|
| FMA peak f32 / f16 | 3.81 / 6.8–7.0 TFLOP/s | about 3.94 / 7.9 theoretical (third-party spec) |
| Tiled GEMM f32 / f16 (2048³) | 2.40–2.46 / 2.96–3.04 TFLOP/s | 63–65% / 43% of FMA peak |
| Stream read / GEMV f16 / GEMV 4-bit | 63 / 69–70 / 72–74 GB/s | 89.6 GB/s DDR5 peak |
| Per-dispatch overhead, GPU→CPU round trip | 7.6 µs, 3.0 ms | |

**CPU (WebAssembly SIMD, 3 runs each, Chrome 155, 7 threads)**

| Ceiling | Measured |
|---|---|
| SIMD peak f32 | 306–309 GFLOP/s |
| In-cache dot, f32 / 8-bit / 4-bit | 212–241 / 147–173 / 119–142 GFLOP/s |
| Stream read | 53–60 GB/s |
| GEMV f32 / 8-bit / 4-bit (from memory) | 51–57 / 47 / 35–36 GB/s |

**Verify (9 runs per backend: 3 models × 3 prompt lengths)**

| | GPU (WebLLM) | CPU (llama.cpp, 7 threads) |
|---|---|---|
| Pure prediction error, decode speed | +75% to +227% (too optimistic) | +284% to +708% (too optimistic) |
| Pure prediction error, TTFT | −82% to −88% (too optimistic) | −76% to −79% (too optimistic) |
| Calibrated, leave-one-out median error | TTFT 35%, decode 22% (α = 5.95, τ = 0) | TTFT 6%, decode 24% (α = 4.50, τ = 3.2 ms) |

**Why the pure model misses.** These causes were measured, not guessed.

GPU:
- **Matmul kernels.** WebLLM's matrix-vector kernels reach about half the bandwidth of my GEMV benchmark.
- **Attention.** The batch-1 paged-attention kernel is latency-bound: it grows 6–15 µs per extra context token.
- **Idle waiting and CPU.** About 5 ms per token is spent waiting with the GPU idle, and about 2 ms on the CPU.
- **Prefill.** Prefill matmuls reach 7–21% of my GEMM ceiling.
- **Sampling is not the cause.** It takes 0.4–0.8 ms per token.

CPU:
- **Engine kernels.** llama.cpp's WebAssembly build reaches 20–24% of my in-cache dot rate in prefill, for
  every model and prompt length. That steady gap is why one calibration factor fits TTFT to 6%.
- **Threads scale well.** Threads scale almost linearly up to 7 (17.5 → 72 tok/s), so thread
  synchronisation is not the gap.
- **64-bit memory explains only a little.** The engine's 64-bit-memory build costs about 15% per thread
  against its 32-bit build.
- **Attention.** It grows 17–61 µs per extra context token against under 1 µs predicted: llama.cpp converts
  its fp16 KV cache to f32 element by element on WebAssembly.

Full analysis: [docs/METHODOLOGY.md §4–5](docs/METHODOLOGY.md#4-error-analysis).

## The engines inside the window

The Measure and Verify screens can also run on the window's own GPU and CPU: the GPU through WebGPU
(WebLLM), and the CPU through WebAssembly (llama.cpp through wllama). The app picks the GPU when WebView2
offers a WebGPU adapter and the CPU otherwise, and you can switch on the Measure screen. The window is
cross-origin isolated (COOP + COEP, set in `src-tauri/tauri.conf.json`), so the CPU engine can use
threads. Engine binaries come with the app; model files come from Hugging Face when you ask for one.

## Test and release

Requirements: Node 22.12 or newer (developed on Node 24) and, for the desktop shell, the toolchain under
"Build it from source" above.

```bash
npm ci
```

```bash
npm run check
```

`npm run check` verifies the CPU kernels' WebAssembly matches its source, then runs the typecheck, lint,
the unit tests and the production build. The Playwright tests run the built interface in Chromium, the
engine inside WebView2, at a wide and at the narrowest window, against `vite preview` with the app's own
policy headers. The native side is replaced by recorded hardware data. They need the browser once:

```bash
npx playwright install chromium
```

```bash
npm run e2e
```

After editing `src/cpu/kernels.wat`, rebuild the binary with `npm run wasm`.

**Measuring and verifying from the command line.** These scripts drive the interface in a local Chromium
and save evidence files:

```bash
node scripts/bench-desktop.mjs --runs 3 --out docs/evidence/measure-desktop.json
```

```bash
node scripts/verify-desktop.mjs --backend cpu --models smollm2-135m,qwen2.5-0.5b --out docs/evidence/verify-cpu.json
```

**Model data.** `src/data/models.json` is generated, never edited by hand:
- `scripts/fetch-model-data.mjs` reads the official configs and WebLLM build metadata.
- `scripts/fetch-gguf-facts.mjs` reads GGUF file headers over HTTP range requests.
- `scripts/build-models-json.mjs` merges both and refuses a GGUF file whose architecture does not match
  the official config.

**Release.** Installers for customers are built by GitHub Actions
([.github/workflows/release.yml](.github/workflows/release.yml)), not on a developer's PC.
- Raise the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json` (a unit
  test fails if they differ) and commit. Tag the commit `desktop-vX.Y.Z` and push the tag.
- The workflow stops before it builds anything if the tag does not name that version. It then runs
  CI's checks and builds, with the updater's signatures
  (`npx tauri build --config src-tauri/tauri.release.conf.json`), the NSIS installer on Windows and the
  AppImage, .deb and .rpm on Ubuntu 22.04 (so they run on Ubuntu 22.04, Debian 12, Fedora 36 and later).
  A job without secrets checks every signature and writes `latest.json` and `SHA256SUMS`. The last job
  drafts a release for the tag in the public repository
  [hrdk6/MachLume-Studio-releases](https://github.com/hrdk6/MachLume-Studio-releases), with every file,
  install lines per system and each file's SHA-256 in the notes. It never publishes.
- An annotated tag's message (`git tag -a desktop-vX.Y.Z -m "…"`) becomes the notes the app shows with
  the update, and the start of the draft's notes. Try the installer, then publish the draft on GitHub.
  To draft it again, delete the draft and run the workflow on the tag again.
- Run by hand on a branch (Actions, Release, Run workflow), it builds a trial installer, kept with the run
  for 30 days, and drafts no release. Run by hand on a `desktop-v*` tag, it does what pushing the tag does.
- The installer is unsigned. A step in the build job, off for now, shows where signing goes once there
  is a certificate: Tauri's `bundle.windows.signCommand`, for example with Azure Artifact Signing.
- CI runs the checks above, and the Rust tests and clippy on Windows and on Linux.

**Updates.** Installed copies read `latest.json` from the newest published full release of
[hrdk6/MachLume-Studio-releases](https://github.com/hrdk6/MachLume-Studio-releases) (GitHub's "latest
release" skips drafts and pre-releases), so publishing the draft is what offers a version to customers.
- **The signing key.** Made once with `npx tauri signer generate -w "$HOME/.tauri/machlume-studio.key"`.
  The public key is in `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`). The private key and its
  password stay out of the repository. If the private key is lost, installed copies accept no further
  update, and their users must download the next version by hand.
- **Secrets the release workflow needs** (Settings, Secrets and variables, Actions, in this repository):
  `TAURI_SIGNING_PRIVATE_KEY` (the `.key` file's text, not its path:
  `gh secret set TAURI_SIGNING_PRIVATE_KEY < "$HOME/.tauri/machlume-studio.key"` on the PC that holds it),
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and `RELEASES_TOKEN`, a fine-grained token with Contents read and
  write on the releases repository only. Each build job checks the key's form before it builds.
- `scripts/updater-manifest.mjs` writes `latest.json` only after checking the installer's signature the
  way the app will (the public key, the file, the version), so a release the app would refuse is never
  drafted.
- A build without `--config src-tauri/tauri.release.conf.json` makes no signature and needs no key.

## Repository layout

| Path | What |
|---|---|
| `src/bench/` | WGSL kernels, timing harness, capability detection (GPU) |
| `src/cpu/` | WebAssembly SIMD kernels (`kernels.wat`), benchmark threads, CPU suite |
| `src/model/` | performance model (pure functions), calibration, error analysis, recommendation |
| `src/engine/` | WebLLM adapter with call counters and kernel profiler; wllama (llama.cpp) adapter; trial protocol |
| `src/data/` | `models.json` (official configs, WebLLM builds, GGUF file facts), `quality.json` (published scores with sources) |
| `src/ui/` | Preact screens and SVG charts; `intro/` is the first-run film and the live logo it ends on |
| `scripts/intro/` | The film's source: the laptop, the liquid and the logo, generated in Blender from fixed seeds (see its README) |
| `src/desktop/` | Desktop app: typed bridge to the Rust core, live telemetry store, workload analysis |
| `src-tauri/` | Desktop app's native core (Rust): hardware and NPU discovery, PDH and DXCore telemetry, Ollama profiling, NPU runs through OpenVINO, sessions |
| `test/unit/`, `test/e2e/` | Vitest (model, CPU kernels, stats, engine maths, desktop analysis), Playwright tests of the screens |
| `docs/` | MODEL, METHODOLOGY, DECISIONS, ASSUMPTIONS, RELATED_WORK, evidence, screenshots |

## Honest limitations

- **The pure model ignores what Verify shows to matter most:**
  - GPU: engine kernel quality, latency-bound decode attention and idle round-trip time.
  - CPU: the engine reaching about a fifth of my kernels' rate, and slow fp16 attention.

  The calibration has only two parameters and leaves structured residuals.
- **"Achievable" ceilings depend on my benchmark kernels.** A better-tuned engine kernel could beat them.
  My first naive GEMM reached only 5% of peak, so this matters.
- **One development machine.** All evidence is from one Intel laptop. Discrete GPUs and other CPUs may
  behave differently.
- **Windows and Linux, x86-64.** On Linux the GPU telemetry for xe, amdgpu and NVIDIA's driver, and NPUs,
  are tested against recorded files only, so far; package power needs a permission Linux keeps for root;
  WebKitGTK offers no WebGPU, so the GPU benchmarks run only on Windows. [docs/LINUX.md](docs/LINUX.md)
  says what is verified. No macOS build.
- **NPU support is verified on one Intel NPU.**
  - AMD and Qualcomm NPUs are detected and monitored by code that is tested only against recorded
    device data.
  - Running work on them is not supported.
  - Only FP16 work is measured, so the INT8 peaks stay unmeasured.

  [docs/NPU.md](docs/NPU.md) lists what is verified.
- **Quality data.** No published quality figures exist for the engines' quantized formats, so quantized
  configurations have unknown quality unless you opt into a labelled assumption.
- **Not modelled:** memory pressure in the prediction (the profiler reports it as an observation), power, batching beyond the optional batch
  control, speculative decoding, and per-operation overhead on the CPU.
- Every unverified fact and modelling assumption is listed in [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md).

## Related work

RooflineBench measures ceilings and plots runs natively but does not predict. LlamaWeb and WebGPU Bench
benchmark browser LLM speed without a roofline. ai-roofline-lab predicts without measuring. I found no
tool that measures, predicts, verifies and explains on the user's own PC, on both GPU and CPU, and
watches the hardware while it does; the claim here is that integration, not a new technique. Details: [docs/RELATED_WORK.md](docs/RELATED_WORK.md).

## License

MIT, see [LICENSE](LICENSE). The Archivo typeface is under the SIL Open Font License
(`public/fonts/ARCHIVO-OFL.txt`). Inference is by WebLLM / MLC-LLM (Apache-2.0) and llama.cpp through
wllama (MIT).
