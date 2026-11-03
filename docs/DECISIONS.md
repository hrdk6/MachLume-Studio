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
- **Hash routing and a hand-written service worker.** The app is a static file set that works offline
  and on any host. The service worker precaches only our own files; build-time injection lists them.
  Model weights are cached by WebLLM, and `/api` is never cached.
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

## Fleet

- **Vercel functions + Neon Postgres (Singapore region, functions in `sin1`).** This is the closest
  region pair to Bengaluru. The functions use the Web-standard `fetch` handler, and the Neon HTTP driver
  needs no connection pool.
- **Privacy by schema.**
  - The zod schema is strict: unknown keys are rejected, numbers are bounded, and strings are short
    allow-listed tokens.
  - There is no user agent string, no GPU device or description string, and no client timestamps.
  - IPs are never stored. Rate limiting keeps an HMAC of the IP keyed with a secret and the UTC date,
    per hour window, deleted after two days.
  - Delete tokens are stored only as SHA-256 and compared in constant time.
- **Aggregates need at least 3 distinct submissions.** A unit test caught that error statistics were
  first gated on run count, so one submission with three runs could have been read back.
- **Same response for "no such id" and "wrong token"** on delete, so ids cannot be probed.

## Design

- **A bench instrument.**
  - The page is a matte faceplate, and every chart is a recessed display screen in both themes. The
    semantic colour tokens switch to phosphor traces inside a screen, so charts need no theme code.
  - One typeface, Archivo, self-hosted under the OFL. Its width axis does the work: extended for
    headings, condensed for readouts.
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

- **Measure and verify the CPU when there is no WebGPU, instead of stopping.** WebGPU reaches only part of
  the devices people use:
  - iPhones before iOS 26;
  - many Android GPUs;
  - Firefox on Linux and Android;
  - Chrome on most Linux GPUs.

  Manual or fleet ceilings were the only path there before. Now every step works on any browser with
  WebAssembly SIMD.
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
- **COOP + COEP on the whole site.** WebAssembly threads need cross-origin isolation.
  - The risk was the GPU engine's downloads; they are CORS fetches, which `require-corp` allows.
  - It was verified by a full GPU Verify run under the new headers, with identical results.
  - `credentialless` would be looser, but Safari does not support it.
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
- **Recover from stale deploys.** After a deploy, an open tab's lazily loaded chunks no longer exist.
  Vite's `vite:preloadError` triggers one reload. A controller change from the service worker shows a
  "new version" bar instead of reloading under the user.
- **Refuse results from background tabs.** Browsers throttle hidden tabs, so a benchmark sample or a
  Verify run that spent time hidden is discarded with an explanation, never saved.
- **CSP adjustments found by the WebKit tests:**
  - allow inline style *attributes* only (`style-src-attr 'unsafe-inline'`), because WebKit sets one
    on `<select>` itself;
  - make zod jitless instead of allowing `unsafe-eval`;
  - never inline WebAssembly as a `data:` URL.
- **Test all three engines in CI** at phone and desktop sizes, with a real CPU measurement in each.
