# Assumptions and unverified facts

Everything the app or the docs rely on that I could not verify directly, or that is a modelling
assumption rather than a measurement. MODEL.md and METHODOLOGY.md refer to these by number. "Risk" says
what goes wrong if the assumption is false.

## Facts I could not verify

| # | Assumption | Source | Risk |
|---|---|---|---|
| A-1 | The Arc 130T in the Core Ultra 5 225H has 7 Xe-cores and a 2.2 GHz maximum graphics clock (theoretical f32 ≈ 3.94 TFLOP/s). | Third-party spec listings; Intel's ARK page for the 225H did not load in my session | Only the "% of theoretical peak" in METHODOLOGY §2 changes; no measured number depends on it. |
| A-2 | WebGPU support: Chrome on Android 121+ (Android 12+, Qualcomm or ARM GPUs); Safari 26 on iOS/iPadOS 26; Firefox on Android not yet shipped. | web.dev announcement (November 2025) and secondary sources | Devices outside this set run the CPU backend instead, so a wrong guess only changes which backend a device gets. Nothing has been tried on a real phone yet. |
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
| A-20 | My WebAssembly kernels run the same instruction mix as llama.cpp's WebAssembly build for Q4_0 × Q8_0, Q8_0 × Q8_0 and f32 dot products. | `src/cpu/kernels.wat`, read against ggml-cpu's `__wasm_simd128__` paths | If llama.cpp's loops differ, the CPU ceilings describe a different kernel. Verify shows the engine at 20–24% of them in prefill, so the engine build loses more than any loop detail could explain alone. |
| A-21 | LM heads stored in types other than Q4_0/Q8_0 (Q6_K in some files) run at the 8-bit ceilings. | MODEL.md §10 | Q6_K's kernel was not benchmarked; its real rate could differ. It only affects files with a Q6_K head (Llama 3.2 1B Q4_0, Qwen2.5-1.5B Q4_0). |
| A-22 | The CPU model has no per-operation overhead (thread barriers, graph scheduling). | MODEL.md §10 | Pure CPU predictions are optimistic by whatever this costs. For native llama.cpp it was measured (MODEL.md §12): prefill reaches 91–94% of the GEMM ceiling, a scale and not a fixed cost, which calibration takes up. |
| A-23 | wllama uses ⌊logical cores / 2⌋ threads when cross-origin isolated, else 1, and the benchmarks match that. | wllama source (`wllama.ts`); the app passes `n_threads` explicitly | Set explicitly, so the only risk is a browser that reports fewer cores than it has (`hardwareConcurrency` is capped on some browsers). |
| A-24 | llama.cpp's KV cache is fp16 and is reserved for the whole context window (2048 tokens for the catalog's CPU builds). | llama.cpp defaults (`cache_type_k/v`, `n_ctx`) | Only the memory figure changes; for the small models it is under 50 MB. |
| A-25 | Real Safari lacks JSPI and 64-bit WebAssembly memory, so it runs the engine's compatibility build. | wllama-compat documentation; Safari 26 release notes | If Safari gains both, it runs the default build instead, which is also served from this site. |
| A-26 | The native kernels, ports of ggml's x86 loops compiled by rustc, run at the speed of Ollama's ggml build, which another compiler builds. | Same instruction sequence (MODEL.md §11); prefill and decode on the development PC land within 6% and 1% of Ollama's own timings at 427 tokens | Register allocation and scheduling could differ. That would shift the 4-bit GEMM, and so prefill, by a few percent. |
| A-27 | Q4_1, Q4_K, IQ4 and MXFP4 layers run at the Q4_0 kernels' rates; Q5 and Q6 layers at Q8_0's. | MODEL.md §11 | Bytes stay exact, so decode is unaffected. The K-quant kernels unpack more per block, so prefill of Q4_K_M files may be slower than predicted. The app names this approximation on every such prediction. |
| A-28 | llama.cpp keeps every thread busy until an operation ends and asks Windows not to throttle its threads, so the native ceilings sum the rates of all threads running at once, with throttling turned off the same way. | `ggml_threadpool_chunk_add` in repack.cpp and ggml-cpu.c; `ggml_thread_apply_priority` in ggml-cpu.c | The chunks are coarse: about four per thread per operation. The slack at the end of each operation is one source of the prefill shortfall that calibration fits (A-22). |
| A-30 | llama.cpp's CPU decode attention cannot overlap its KV reads with its compute, so its memory time adds to its compute time (R1s). | Its loop is a dependent chain per position (ggml-cpu ops.cpp); streaming the KV cost about the sum of the two times; a bracketed run's long-context slowdown is predicted as 13.7% against 11.4% measured (MODEL.md §12) | One bracketed comparison on one model. Prefill attention keeps the f16 dot rate, since llama.cpp runs a tiled path there. |
| A-31 | The roofline describes steady state, so the first prompt after Ollama loads a model is left out of the prefill calibration and reported as a cold-start penalty. | The 4 cold first prompts recorded ran a median 14% slower than the warm fit | A user whose runs are mostly cold starts sees the penalty reported, not folded into the calibrated prediction. |
| A-29 | When Ollama's log is unreadable or describes another model, llama.cpp's defaults apply: half the logical processors, repacked 4-bit weights, 512-token micro-batches. | llama.cpp `common.cpp`; Ollama's log on the development PC | A user who set `num_thread` or `num_batch` in Ollama gets a prediction for the defaults, which the prediction then says. |
| A-32 | A model needs its weights, an fp16 KV cache at Ollama's default 4,096-token context, and 0.15 GB of buffers. More than 85% of RAM is "too big"; more than the memory free now is "tight". | Llama 3 8B: 5.34 GB computed, 5.32 GB that Ollama reported loaded | One model measured. A model with a larger vocabulary or a vision tower has larger compute buffers. A user who raised `num_ctx` needs more KV cache than shown. |
| A-33 | "A typical chat turn" is a 150-token prompt and a 300-token answer. | A short question and an answer of about 220 words | Advice ranks thread counts by this workload, so prompt-heavy work is reported separately ("for long prompts"). |
| A-34 | The kernel sweep's ratios between thread counts carry over to a whole model. | Kernels +18% from 7 to 14 threads; Llama 3 8B prompts +35% and generation about 0% (docs/evidence/desktop-threads-llama3-*) | Measured to fail for generation on the development PC. So sweep-based advice says "confirm with the profiler", and the user's own runs at several counts replace it. |
| A-35 | IGCL's energy counter over its own timestamps gives the GPU's average power between samples. | Header documentation (`gpuEnergyCounter`). On the Arc 130T it agrees with RAPL's GPU domain within 0.4%: 2.56 W mean and 14.6 W peak on both during the WebGPU benchmark, with the clock at up to 2,200 MHz | One integrated GPU. On a discrete Arc card the counter covers the card's GPU chip, which RAPL does not see. |

## Not measured at all

- **Memory pressure.** Browsers do not expose it. The app only detects a tab that was killed mid-run.
- **Power and battery drain.**
- **Behaviour on phones.** Neither backend has run on a real phone yet. This waits for the owner's test.
- **Safari model downloads.** The Windows WebKit build used for testing cannot reach Hugging Face, so a
  download in real Safari is untested.
- **Firefox on the development machine.** Playwright's Firefox did not launch there; Firefox is tested in
  CI on Linux.
