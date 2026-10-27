# MachLume Studio: web build plan (history)

Written 2026-10-24, after the recon in Step 1. This file is the plan. What actually happened is recorded in the
status notes at the bottom and in the commit history.

## Recon results (what was checked, not assumed)

| Item | Result |
|---|---|
| Toolchain | Node 24.18.0, npm 11.16.0, git 2.53, gh 2.102 (logged in as `hrdk6`), Vercel CLI 65.2.0 via `npx` (logged in) |
| Database | Neon MCP is authenticated (zero existing projects). The Neon plugin's OAuth is not needed. |
| Network | npm registry, GitHub, Hugging Face, and arXiv reachable |
| This machine's GPU | Intel Arc 130T iGPU (Core Ultra 5 225H), 2x8 GB DDR5-5600 SO-DIMM. Peak is 5600 MT/s x 16 B = **89.6 GB/s**, shared with the CPU. |
| Browsers here | Chrome 155, Edge 155 (both can run WebGPU on Windows) |
| Owner's notes | `hrdk6/Computer-Optimizations-For-ML` cloned read-only. Ch10 (KV cache, PagedAttention), Ch11 (TTFT/TBT/goodput, prefill vs decode), Ch16 (performance characterization), and Ch17 (quantization, GPUs) are the relevant chapters. |

## Verify-engine decision: WebLLM (`@mlc-ai/web-llm`)

Full reasoning is in `docs/DECISIONS.md`. In short:

- **Separate prefill and decode timing comes from the engine.** `usage.extra` reports `time_to_first_token_s`,
  `prefill_tokens_per_s`, `decode_tokens_per_s`, and `time_per_output_token_s`. I read the source (v0.2.86): prefill time
  runs from the start of `samplePrefillStep` to the first sampled token, and decode time is the sum of per-token
  forward plus sample. transformers.js exposes no prefill/decode split, so I would have to rebuild it from streamer callbacks.
- **The quantization layout is documented in source.** MLC `q4f16_1` is group quantization with group size 32 and int4
  symmetric weights (implicit offset 7, so no stored zero-point), packed 8 per `uint32`, with one fp16 scale per group.
  That is **0.5625 bytes/weight**. `q4f32_1` uses fp32 scales, so 0.625 B/w. The embedding and the final FC layer are
  quantized too (`mlc_llm/quantization/quantization.py`, `group_quantization.py`).
- **Small models with per-model memory estimates** (`vram_required_MB`) and an explicit `shader-f16` requirement flag.
  Every f16 model has a `q4f32_1` variant for GPUs without f16.
- **It runs in a Web Worker** (`WebWorkerMLCEngine`), so the UI stays responsive. It caches weights through the Cache
  API, IndexedDB, or OPFS, and has cache-deletion helpers.
- **The prefill graph computes `lm_head` only for the last token** (`index_last_token` in the MLC model code), and the
  engine uses a paged KV cache. The performance model encodes both facts.
- Pinned version: `@mlc-ai/web-llm@0.2.86`.
- **Not offered:** WebLLM ships no int8 (`q8`) builds for these models. The quantization axis is therefore
  fp32 / fp16 / 4-bit (f32 scales) / 4-bit (f16 scales). Int8 is left out instead of being invented.

## Gap check (related work)

Details are in `docs/RELATED_WORK.md`. I found **no** tool or paper that does the whole loop in a browser: measure the
device's own ceilings, predict before running, run the real model on the same device, and explain the error. The
pieces exist separately:

- **RooflineBench** measures ceilings and plots measured operating points, but runs natively (llama.cpp) with no prediction.
- **WebGPU Bench** and **LlamaWeb** measure browser LLM speed, but have no roofline and no prediction.
- **ai-roofline-lab** predicts but never measures.
- **HF Fleet** benchmarks individual kernels, not models.

The project still stands; the claim to make is "integration plus prediction-error analysis", not novelty in any single piece.

## Milestones and acceptance criteria

| # | Milestone | Acceptance (checked by running it, not by reading the code) |
|---|---|---|
| M1 | Scaffold: Vite + Preact + TS, PWA shell, hash router, capability detection, CI | `npm run build`, typecheck, and lint pass. The app loads on a 390 px viewport. An unsupported-WebGPU state renders in headless Chromium. |
| M2 | Measure: FMA peak (f32/f16), tiled GEMM, read/copy bandwidth, GEMV (+ 4-bit GEMV), dispatch overhead and sync latency, plus thermal re-check | Repeated runs on this desktop with CV reported. Results compared against the Arc 130T and DDR5-5600 published specs, with gaps explained. Roofline plot and `docs/METHODOLOGY.md`. |
| M3 | Performance model (pure functions) + `docs/MODEL.md` + Vitest | Tests pass: param counts vs model cards, KV formula, GQA vs MHA, a hand-checked tiny model, bound selection, monotonicity. A hand-worked example in MODEL.md matches the code output (a test asserts it). |
| M4 | Predict screen: per-op table, stacked breakdown, roofline overlay, memory (paged vs static KV) | Works with measured, manual, or fleet ceilings. Labels say where each number came from. |
| M5 | Verify: WebLLM worker, trial protocol, dispatch counting, predicted vs measured, error analysis, calibrated fit with leave-one-out | Real measured numbers on this desktop (Arc 130T), reported as-is. |
| M6 | Recommend: constraints, candidates, Pareto with selectable axes, `quality.json` with sources | Every quality value has `source_url` and `retrieved_on`. Configs with no source show "unknown" and drop out of quality-filtered ranking. |
| M7 | Fleet backend (Vercel functions + Neon), zod validation, rate limit (salted IP hash), idempotency, delete-by-token, aggregates with a minimum N; deploy | Live URL. Submit, aggregate, and delete exercised against the deployment. |
| M8 | Polish: a11y, themes, offline shell, Playwright mobile smoke, bundle size, demo flow, share card | Playwright passes locally and in CI. |
| M9 | Docs: README, INTERVIEW, PHONE_TEST_CHECKLIST, RELATED_WORK, DECISIONS, ASSUMPTIONS | Docs match what was built and run. |

## Top risks and mitigations

1. **Mobile WebGPU support varies.** Chrome Android 121+ supports WebGPU only on Android 12+ with Qualcomm or ARM GPUs.
   Safari 26 ships it on iOS 26. Firefox Android support was still in progress as of the last source I could find.
   *Mitigation:* capability detection on first load, a clear "WebGPU unavailable" state (a valid result), manual or fleet
   ceilings for Predict/Recommend, and real-device claims marked "untested on a real device" until the owner reports.
2. **`shader-f16` may be missing.** *Mitigation:* f16 benchmarks are reported as "unavailable" instead of being faked.
   Verify falls back to the `q4f32_1` build, and the model uses f32 ceilings and 4-byte KV for those configs.
3. **Model memory on phones.** iOS Safari's tab memory is very limited (LlamaWeb reports under 500 MB). *Mitigation:*
   the default Verify model is a small build (SmolLM2-360M-Instruct q4f16_1: a 203.6 MB download per its
   `tensor-cache.json`). Context is capped at 1024
   for Verify, and the app checks predicted memory against device limits and the user-entered RAM before downloading.
   It warns on large models and records "in-progress run" state so a tab kill is detected on reload.
4. **Browser timer resolution.** `performance.now()` is coarsened, and timestamp queries are quantized to 100 µs in
   Chrome. *Mitigation:* use `timestamp-query` when available, otherwise wall-clock around
   `onSubmittedWorkDone()`. Every timed sample is auto-sized to at least 50 ms. The dispatch cost is a linear-fit slope
   over N, not a single-op time (the pitfall noted in arXiv 2608.08730).
5. **Thermal throttling** on phones during a roughly 45 s run. *Mitigation:* re-run the first benchmark at the end
   and warn above a 10% drop. Verify trials record benchmark start/end for comparison. The CV is shown for every number.

Other risks: my own GEMM/GEMV kernels may be slower than MLC's tuned kernels. That would make "achievable" ceilings
pessimistic, so measured performance could beat the "roof". This is shown and explained if it happens, never clipped.

## Could not verify (also in `docs/ASSUMPTIONS.md`)

- Real phone behaviour of anything in this app. The owner tests that.
- Firefox Android WebGPU status beyond the November 2025 web.dev post.
- The exact number of GPU dispatches MLC issues per token. Instead of assuming it, the Verify worker **counts** them
  by wrapping `GPUComputePassEncoder.dispatchWorkgroups`. The pure model uses a documented default until a run exists.

## Status notes

(appended per milestone)
