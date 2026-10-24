# Assumptions and unverified facts

Everything the app or the docs rely on that I could not verify directly, or that is a modelling
assumption rather than a measurement. MODEL.md and METHODOLOGY.md refer to these by number. "Risk" says
what goes wrong if the assumption is false.

## Facts I could not verify

| # | Assumption | Source | Risk |
|---|---|---|---|
| A-1 | The Arc 130T in the Core Ultra 5 225H has 7 Xe-cores and a 2.2 GHz maximum graphics clock (theoretical f32 ≈ 3.94 TFLOP/s). | Third-party spec listings; Intel's ARK page for the 225H did not load in my session | Only the "% of theoretical peak" in METHODOLOGY §2 changes; no measured number depends on it. |
| A-2 | WebGPU support: Chrome on Android 121+ (Android 12+, Qualcomm or ARM GPUs); Safari 26 on iOS/iPadOS 26; Firefox on Android not yet shipped. | web.dev announcement (November 2025) and secondary sources | Phones outside this set show "WebGPU unavailable", which the app treats as a valid result. Nothing has been tried on a real phone yet. |
| A-3 | iOS Safari limits a tab to well under 1 GB; the LlamaWeb paper reports under 500 MB. | arXiv 2605.20706 | The default Verify model (204 MB of weights, about 270 MB of GPU memory in total) may still be killed on some iPhones. The app detects a killed run on reload. |
| A-4 | Llama 3.2 and Gemma 2 architecture values come from the MLC builds' `mlc-chat-config.json`, because the official configs are gated. Gemma 2's context is taken as 4096 from that file. | MLC Hugging Face repos | The values reproduce the engine's in-memory weight bytes exactly, so the architecture numbers are right. Only Gemma's maximum context could be understated. |
| A-5 | Chrome quantizes `timestamp-query` results to 100 µs; `performance.now()` here also had 100 µs resolution. | Chrome developer docs; observed | Samples are auto-sized to at least 20–50 ms, so the quantization error stays below 0.5%. |
| A-6 | Vercel's `x-forwarded-for` first hop is the client IP. | Vercel platform behaviour | If not, rate limiting would group clients incorrectly. Privacy is unaffected, since only a salted hash is stored. |
| A-7 | `navigator.connection` is missing on desktop and on Safari, so the connection is treated as "unknown" and the app asks before downloading. | Browser support tables | It asks more often than strictly needed. That is safe. |
| A-8 | Neon's free tier and Vercel Hobby are enough for a small fleet (at most 5000 rows read per aggregate). | Plan pages | A large fleet would need pagination or SQL-side aggregation. |

## Modelling assumptions

| # | Assumption | Where | Risk / evidence so far |
|---|---|---|---|
| A-9 | Dequantization costs about 4 ALU instructions per weight each time a weight is unpacked, charged at half the FMA rate. In prefill a weight is unpacked once per 64-row output tile. Decode uses the measured 4-bit GEMV bandwidth instead. | MODEL.md (Q2, Q3) | Small: at most about 3% of prefill time in the worked example. |
| A-10 | The pure model assumes 10 kernel dispatches per layer plus 8 per forward pass. | MODEL.md §5 | Verify counts the real number. On the laptop it was 344 for SmolLM2-360M against 328 assumed (+5%), 268 for Qwen2.5-0.5B against 248 (+8%), and 324 for SmolLM2-135M against 308 (+5%). |
| A-11 | WebLLM's prebuilt libraries split prefill into 1024-token chunks. | Inferred from `_cs1k` in the library file names | Matters only for prompts over 1024 tokens; Verify never sends one. |
| A-12 | The KV cache is paged in 16-token pages. | MLC `PagedKVCache` | Only the "paged" memory figure changes, by under one page per sequence. |
| A-13 | Prefill attention is fused (scores never written to DRAM), and weights are read once per forward pass. | MODEL.md §4 | Optimistic. The prefill kernel profile shows matmuls at 7–21% of the GEMM ceiling, so kernel quality dominates this error, not traffic. |
| A-14 | Activation scratch ≈ C·(2d + q + 2kv + 3·d_ff)·a + 4V bytes. | MODEL.md (K4) | A rough estimate, labelled as one in the app. It is small next to weights. |
| A-15 | A published score for the original bf16 weights also describes the fp16 and fp32 builds. 4-bit builds have unknown quality unless the user opts into the labelled assumption. | `quality.json`, Recommend | fp16/fp32 conversion is normally near-lossless, but no source checks it for these builds. |
| A-16 | Kernel names map to categories by pattern (matmul, attention, sampling, norm, RoPE / KV append, elementwise, other). | `src/engine/kernels.ts` | A misnamed kernel lands in "other" rather than in a wrong category. In the laptop profiles "other" was about 0.15 ms per token. |
| A-17 | Summing quantized timestamps over thousands of passes estimates total kernel time without bias, because each pass starts at a random phase relative to the 100 µs grid. | METHODOLOGY §3 | Single short kernels are unreliable, so they are only ever reported summed per category and per token. The sums agree with the call-instrumentation wait times (GPU busy < wait in every run). |
| A-18 | Working sets of 512 MiB (desktop) and 256 MiB (phone) are larger than any last-level cache. | METHODOLOGY §1 | Phone caches are tens of MB, so this holds. Desktop GPUs with 96–128 MB of cache are only about 4× covered. |
| A-19 | The engine's `prompt_tokens` (chat template included) is the prompt length the model should use. | METHODOLOGY §3 | This is consistent by construction: the prediction is computed at exactly that count. |

## Not measured at all

- **Memory pressure.** Browsers do not expose it. The app only detects a tab that was killed mid-run.
- **Power and battery drain.**
- **Behaviour on phones.** This waits for the owner's test (PHONE_TEST_CHECKLIST.md).
