# MachLume Studio

MachLume Studio measures the device it runs on from inside the browser, predicts how fast a language model
will run there with a roofline model, then runs a real model on the same device to check the prediction.
When the prediction is wrong, it shows by how much and which measured cause explains it.

It works on two backends, so every current browser gets the whole flow:

- **GPU (WebGPU):** WGSL microbenchmarks, then WebLLM on the GPU.
- **CPU (WebAssembly):** SIMD microbenchmarks, then llama.cpp (through wllama) on the CPU, for devices
  without WebGPU (older phones, Firefox on Linux and Android, most browsers before late 2025).

**Live:** https://roofline-lab.vercel.app. Desktop Chrome, Edge, Safari and Firefox are covered by
automated tests. Real phones have not been tested yet; see [Browser support](#browser-support).

![Home: the device's measured roofline on an instrument screen](docs/screenshots/home.png)

| Predicted operating points on the measured roofline | Where a decoded token's time actually went (phone layout) |
|---|---|
| ![Predict](docs/screenshots/predict-roofline.png) | ![Verify breakdown](docs/screenshots/verify-breakdown-phone.png) |

## Desktop app (Windows, preview)

**Download:** [MachLume Studio Desktop 0.2.0 (preview)](https://github.com/hrdk6/MachLume-Studio/releases/tag/desktop-v0.2.0)
is an unsigned installer, so Windows SmartScreen asks once.

The desktop app is the same UI in a native Tauri 2 shell, with a Rust core that reads the PC's own
telemetry. It watches what the hardware does while a local model runs and lines the two up:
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
  - Ctrl+K (or /) opens a command palette for every screen, the theme and each Ollama model;
  - a true-black theme for OLED screens and a white one, with square geometry and no gradients;
  - charts drawn at the window's own pixel size, so text and traces stay sharp at any scale;
  - each CPU, GPU and NPU marked with its maker's own logo, in the maker's colours, when discovery
    identifies the maker, and with its product family's logo when the device's name says the family
    and the family has one (Intel Arc, GeForce). An Intel processor's tile carries its badge, the
    sticker on the PC (Core Ultra 5, Core i7, …), when its name gives the badge's tier and
    generation. Each part is identified on its own (an AMD processor with an NVIDIA GPU gets one
    of each), and anything unidentified gets a generic icon.
    The logos are the makers' files, bundled and never fetched
    ([sources, licences and usage rules](docs/VENDOR_LOGOS.md));
  - 3D particles behind every live reading that come in from the tile's left edge and grow denser,
    faster, brighter and further-reaching as the part gets busier. They stand still while anything
    is being measured, follow reduced motion, and turn off from the command palette.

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

**Build it from source.** It needs Rust (stable, MSVC), the Visual Studio C++ build tools and Node 22.12 or newer;
WebView2 ships with Windows 11. [Ollama](https://ollama.com) is optional and enables the AI profiler.

```bash
npx tauri dev
```

`tauri dev` compiles the Rust side without optimisation, so the native benchmarks run slowly there.
Measure with a release build:

```bash
npx tauri build
```

The build writes an installer to `src-tauri/target/release/bundle/nsis/`. The Rust tests run on the
machine's real counters:

```bash
cargo test --lib --manifest-path src-tauri/Cargo.toml
```

**Privacy and permissions.**
- The app runs as a normal user and installs no drivers.
- It reads hardware counters and the names of processes using the GPU, as Task Manager does. On Intel
  GPUs it also loads the driver's `ControlLib.dll` from System32, read only.
- For the NPU it loads Level Zero and Direct3D 12 from System32. When you open the Hardware screen it
  also loads OpenVINO, from your own install.
- It talks only to Ollama on `127.0.0.1` and, when you choose to share, to the Fleet API.
- Recorded sessions stay in its data folder. Exported reports go to `Downloads\MachLume Studio`, never
  over an existing file.
- The UI can call only the 18 commands its capability file allows.

## How it works

```mermaid
flowchart LR
  M["Measure<br/>GPU: WGSL FMA, tiled GEMM,<br/>stream, GEMV, dispatch<br/>CPU: WASM SIMD block dots,<br/>stream, GEMV"] --> C["Device ceilings<br/>(median, CV, n)"]
  C --> P["Predict<br/>per-op FLOPs and bytes,<br/>max(compute, memory),<br/>plus GPU launch overhead"]
  P --> V["Verify<br/>GPU: WebLLM + call counts<br/>+ kernel timestamps<br/>CPU: llama.cpp timers"]
  V --> E["Explain<br/>error by phase and cause,<br/>calibrated fit with<br/>leave-one-out"]
  C --> R["Recommend<br/>every model x format<br/>under RAM, TTFT, speed,<br/>quality limits"]
  E --> R
  V -. opt-in, anonymous .-> F[("Fleet<br/>Vercel + Neon,<br/>aggregates only")]
```

1. **Measure.**
   - **On the GPU,** WGSL compute shaders time:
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
6. **Fleet (opt-in).**
   - You see the exact payload before anything is sent.
   - The API stores no IP addresses, sets no cookies, and has no accounts.
   - Aggregates appear only for groups of at least 3 submissions.
   - You can delete your submission with a token kept in your browser.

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

**GPU (WebGPU, Chrome 155)**

| Ceiling | Measured | Reference |
|---|---|---|
| FMA peak f32 / f16 | 3.81 / 6.8–7.0 TFLOP/s | about 3.94 / 7.9 theoretical (third-party spec) |
| Tiled GEMM f32 / f16 (2048³) | 2.40–2.46 / 2.96–3.04 TFLOP/s | 63–65% / 43% of FMA peak |
| Stream read / GEMV f16 / GEMV 4-bit | 63 / 69–70 / 72–74 GB/s | 89.6 GB/s DDR5 peak |
| Per-dispatch overhead, GPU→CPU round trip | 7.6 µs, 3.0 ms | |

**CPU (WebAssembly SIMD, 3 runs each)**

| Ceiling | Chrome 155, 7 threads | WebKit 27.2, 4 threads |
|---|---|---|
| SIMD peak f32 | 306–309 GFLOP/s | 175–177 GFLOP/s |
| In-cache dot, f32 / 8-bit / 4-bit | 212–241 / 147–173 / 119–142 GFLOP/s | 139–143 / 129–138 / 96–100 GFLOP/s |
| Stream read | 53–60 GB/s | 49–50 GB/s |
| GEMV f32 / 8-bit / 4-bit (from memory) | 51–57 / 47 / 35–36 GB/s | 42–45 / 41–42 / 22–23 GB/s |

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

## Browser support

The app picks the GPU when the browser offers a WebGPU adapter and the CPU otherwise. You can also switch
on the Measure screen.

| Engine | Tested how | Result |
|---|---|---|
| Chrome / Edge (Chromium) | Real GPU and CPU runs on the development laptop; automated tests at phone and desktop sizes | GPU and CPU paths both verified end to end |
| Safari (WebKit) | Automated tests in Playwright's WebKit at desktop and iPhone sizes, including real CPU benchmarks; llama.cpp (main and Safari's compatibility build) run on a locally served model | CPU benchmarks verified; model download untested because the Windows WebKit build cannot reach Hugging Face (a networking limit of that build, not of the site) |
| Firefox (Gecko) | Automated tests in CI on Linux | Covered by CI; not run on the development machine |
| Real phones | Not yet | See the limitations below |

The page is cross-origin isolated (COOP + COEP), so the CPU engine can use threads. Engine binaries
(WebLLM's from GitHub, llama.cpp's from this site) and model files (from Hugging Face) are fetched with
CORS.

## Run, test, deploy

Requirements: Node 22.12 or newer (developed on Node 24) and a current browser.

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run check
```

`npm run check` verifies the CPU kernels' WebAssembly matches its source, then runs the typecheck, lint,
the 138 unit tests and the production build. The Playwright smoke tests run in Chromium, Firefox and
WebKit at phone and desktop sizes, against `vite preview` with the production CSP. They need the
browsers once:

```bash
npx playwright install chromium firefox webkit
```

```bash
npm run e2e
```

After editing `src/cpu/kernels.wat`, rebuild the binary with `npm run wasm`.

**Measuring and verifying from the command line.** These scripts drive the real app in a local browser and
save evidence files:

```bash
node scripts/bench-desktop.mjs --runs 3 --out docs/evidence/measure-desktop.json
```

```bash
node scripts/bench-desktop.mjs --backend cpu --engine webkit --runs 3 --out docs/evidence/measure-cpu-webkit.json
```

```bash
node scripts/verify-desktop.mjs --backend cpu --models smollm2-135m,qwen2.5-0.5b --out docs/evidence/verify-cpu.json
```

**Model data.** `src/data/models.json` is generated, never edited by hand:
- `scripts/fetch-model-data.mjs` reads the official configs and WebLLM build metadata.
- `scripts/fetch-gguf-facts.mjs` reads GGUF file headers over HTTP range requests.
- `scripts/build-models-json.mjs` merges both and refuses a GGUF file whose architecture does not match
  the official config.

**Deploy.**
- Pushing to `main` deploys to production through Vercel's Git integration.
- To deploy by hand, run `npx vercel --prod`. To roll back, run `npx vercel rollback`, or promote an older
  deployment with `npx vercel promote <deployment-url>`.
- Production environment variables (names only):
  - `DATABASE_URL`: the Neon Postgres connection string.
  - `IP_HASH_SECRET`: the key for the daily-salted IP hash used by rate limiting.
  - `APP_ORIGIN`: the single origin CORS allows (https://roofline-lab.vercel.app).
- The API creates its tables on first use.
- To check a deployment end to end, run `node scripts/verify-live-fleet.mjs --url <site>`.

## Repository layout

| Path | What |
|---|---|
| `src/bench/` | WGSL kernels, timing harness, capability detection (GPU) |
| `src/cpu/` | WebAssembly SIMD kernels (`kernels.wat`), benchmark threads, CPU suite |
| `src/model/` | performance model (pure functions), calibration, error analysis, recommendation |
| `src/engine/` | WebLLM adapter with call counters and kernel profiler; wllama (llama.cpp) adapter; trial protocol |
| `src/data/` | `models.json` (official configs, WebLLM builds, GGUF file facts), `quality.json` (published scores with sources) |
| `src/ui/` | Preact screens and SVG charts |
| `src/desktop/` | Desktop app: typed bridge to the Rust core, live telemetry store, workload analysis |
| `src-tauri/` | Desktop app's native core (Rust): hardware and NPU discovery, PDH and DXCore telemetry, Ollama profiling, NPU runs through OpenVINO, sessions |
| `api/`, `shared/` | Vercel functions and the zod schema shared with the client |
| `test/unit/`, `test/e2e/` | Vitest (model, CPU kernels, stats, engine maths, fleet schema), Playwright smoke tests |
| `docs/` | MODEL, METHODOLOGY, DECISIONS, ASSUMPTIONS, RELATED_WORK, evidence, screenshots |

## Honest limitations

- **Not tested on a real phone yet.** Phones without WebGPU now get the CPU path. How fast and how stable
  it is on a phone, and whether iOS keeps the tab alive, is unknown until someone runs it.
- **The pure model ignores what Verify shows to matter most:**
  - GPU: engine kernel quality, latency-bound decode attention and idle round-trip time.
  - CPU: the engine reaching about a fifth of my kernels' rate, and slow fp16 attention.

  The calibration has only two parameters and leaves structured residuals.
- **"Achievable" ceilings depend on my benchmark kernels.** A better-tuned engine kernel could beat them.
  My first naive GEMM reached only 5% of peak, so this matters.
- **One development machine.** All evidence is from one Intel laptop. Discrete GPUs, Apple silicon and phones
  may behave differently, and the fleet is empty until people share results.
- **NPU support is verified on one Intel NPU.**
  - AMD and Qualcomm NPUs are detected and monitored by code that is tested only against recorded
    device data.
  - Running work on them is not supported.
  - Only FP16 work is measured, so the INT8 peaks stay unmeasured.

  [docs/NPU.md](docs/NPU.md) lists what is verified.
- **Quality data.** No published quality figures exist for the engines' quantized formats, so quantized
  configurations have unknown quality unless you opt into a labelled assumption.
- **Not modelled:** memory pressure (browsers do not expose it), power, batching beyond the optional batch
  control, speculative decoding, and per-operation overhead on the CPU.
- Every unverified fact and modelling assumption is listed in [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md).

## Related work

RooflineBench measures ceilings and plots runs natively but does not predict. LlamaWeb and WebGPU Bench
benchmark browser LLM speed without a roofline. ai-roofline-lab predicts without measuring. I found no
tool that measures, predicts, verifies and explains in the browser on the user's own device, on both GPU
and CPU; the claim here is that integration, not a new technique. Details: [docs/RELATED_WORK.md](docs/RELATED_WORK.md).

## License

MIT, see [LICENSE](LICENSE). The Archivo typeface is under the SIL Open Font License
(`public/fonts/ARCHIVO-OFL.txt`). Inference is by WebLLM / MLC-LLM (Apache-2.0) and llama.cpp through
wllama (MIT).
