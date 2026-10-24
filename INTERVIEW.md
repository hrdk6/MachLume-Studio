# Interview notes: Roofline Lab

Live: https://roofline-lab.vercel.app. Code: https://github.com/hrdk6/RooflineLab

## 60-second pitch

Everyone quotes tokens per second, but few people can say *why* a model runs at the speed it does on a given
device. Roofline Lab answers that in the browser:

1. It measures the GPU it's running on with WebGPU microbenchmarks: compute peak, a real matmul,
   memory bandwidth, and the cost of launching a kernel.
2. It predicts time-to-first-token and decode speed with a roofline model I can derive on a whiteboard.
3. It runs a real LLM on the same device and compares.

The interesting part is the miss. On my laptop the pure model predicts decode speed 2–3× too high. The
app shows exactly why, with evidence: it counts every WebGPU call the engine makes and times every
kernel with GPU timestamps. It turns out the engine's matrix-vector kernels reach only half the bandwidth
my benchmark does, and the batch-1 attention kernel is latency-bound. It is not the sampling step I first
suspected. It also recommends a model and quantization for your memory and speed limits, using only
published quality numbers.

## 3-minute walkthrough (what to click, what to say)

1. **Home (15 s).** "This screen is the device's roofline: memory bandwidth is the slope, compute is the
   flat roof, and the ridge point between them is about 48 FLOP per byte on this laptop."
2. **Measure (40 s).** Press *Measure again* and let the roofline draw itself.
   - "Each ceiling is the median of 7 timed runs after warm-up, with the spread shown. I use GPU
     timestamp queries when available and size every sample to at least 20 ms because Chrome quantizes
     timestamps to 100 µs."
   - "Every kernel is checked against a CPU reference before it is timed."
   - "The FMA peak hits 97% of the spec; my tiled GEMM reaches 63% of that."
3. **Predict (45 s).** Pick Qwen2.5-0.5B, 4-bit, 128 tokens.
   - Show the op table: "Decode ops sit at 3.5 FLOP/byte, far left of the ridge, so they're
     memory-bound. Prefill FFN at 128 tokens is at 290 FLOP/byte, so compute-bound."
   - Change the prompt length and watch the points glide right.
   - Show the memory card: "A paged KV cache needs 2.4 MB here; a static 4096-token reservation would
     waste 48 MB."
4. **Verify (50 s).** Open an existing run card instead of running one live.
   - "Predicted 119 tok/s, measured 56."
   - Open the error analysis and point at the two bars: "The model expected 3 ms of kernels plus
     overhead. The profiler measured 10 ms of kernels: matmuls at half my benchmark's bandwidth, and
     attention that grows with context because it is latency-bound at batch 1. Plus 5 ms waiting with
     the GPU idle."
   - "Sampling, which I suspected first, is only 0.4 ms."
5. **Recommend (20 s).** Set RAM to 1 GB and minimum decode to 40 tok/s.
   - Show the ranked list and a rejected config with its reason.
   - "4-bit quality shows as unknown because nobody publishes numbers for this format; I don't guess."
6. **Close (10 s).** "Next step: phone results from the fleet to see if the same causes dominate on
   mobile GPUs."

## Architecture

```mermaid
flowchart TB
  subgraph Browser
    UI["Preact UI<br/>(screens + SVG charts)"]
    B["src/bench<br/>WGSL kernels, timer,<br/>capability detection"]
    Mo["src/model<br/>roofline model, memory,<br/>calibration, errors, recommend"]
    subgraph Worker["Web Worker"]
      W["WebLLM 0.2.86 (TVM/WebGPU)"]
      I["instrumentation:<br/>call counters,<br/>kernel timestamp profiler"]
    end
    LS[("localStorage<br/>profiles, runs")]
  end
  subgraph Vercel["Vercel (sin1)"]
    A1["/api/submissions<br/>POST, DELETE"]
    A2["/api/fleet<br/>GET aggregates"]
  end
  DB[("Neon Postgres<br/>Singapore")]
  HF["Hugging Face + GitHub<br/>model weights and WASM"]
  UI --> B --> LS
  UI --> Mo
  UI --> W
  I --- W
  W --> HF
  UI -- opt-in --> A1 --> DB
  UI --> A2 --> DB
```

## Key numbers (real runs only)

### Development laptop: Intel Arc 130T (Core Ultra 5 225H), DDR5-5600 dual channel, Chrome 155

| | Value | Source |
|---|---|---|
| FMA peak f32 | 3.81 TFLOP/s (97% of the about 3.94 spec) | docs/evidence/measure-arc130t-chrome155.json |
| Tiled GEMM f16 | 3.0 TFLOP/s | same |
| GEMV bandwidth f16 / 4-bit | 69–70 / 72–74 GB/s (about 80% of 89.6 GB/s DDR5 peak) | same |
| Ridge point | about 48 FLOP/byte | same |
| Kernel launch / GPU→CPU round trip | 7.6 µs / 3.0 ms | docs/evidence/verify-arc130t-chrome155.json |
| SmolLM2-360M q4f16_1, 129-token prompt: decode | **50.5 tok/s measured** vs 118.4 predicted (+134%) | same |
| Same run: TTFT | **257 ms measured** vs 35.9 ms predicted | same |
| Same run: per-token breakdown | 19.8 ms total. GPU kernels 10.9 ms (matmul 6.5, attention 2.9, sampling 0.4), about 6.7 ms waiting with the GPU idle, about 2 ms CPU | same |
| Calibrated model (9 runs) | α = 5.95, τ = 0; leave-one-out median error 35% TTFT, 22% decode | same |

### Phone: blank until the phone test (PHONE_TEST_CHECKLIST.md)

| | Value |
|---|---|
| Device, OS, browser | ______ |
| WebGPU available? shader-f16? | ______ |
| GEMM f16 / GEMV bandwidth | ______ TFLOP/s / ______ GB/s |
| Round trip | ______ ms |
| SmolLM2-360M decode measured vs predicted | ______ vs ______ tok/s |
| TTFT measured vs predicted | ______ vs ______ ms |
| Thermal warning? | ______ |

## Likely questions

**1. Why is decode memory-bound?**
Each decoded token multiplies every weight matrix by a single vector: about 2 FLOPs per weight, and
every weight byte must come from DRAM. That is about 1 FLOP/byte for fp16 and 3.6 for 4-bit with fp16
scales (2 / 0.5625). The measured ridge is about 48, so decode sits far left of it and its time is
bytes / bandwidth. Attention over the KV cache has intensity 2·(h/h_kv)/a. GQA raises it, but it still
stays left of the ridge (`test/unit/model.test.ts` asserts this).

**2. How do you find the ridge point?**
Ridge = compute ceiling / bandwidth ceiling, both measured on the device. I use the best tiled-GEMM
throughput (achievable, not the FMA peak) over the streaming-read bandwidth: 3096 / 64.4 ≈ 48 FLOP/byte.
The FMA peak and the GEMV bandwidth are drawn dashed for reference.

**3. Why does the prediction differ from the measurement?**
I measured instead of guessing. The worker counts every WebGPU call and, in a separate run, puts
timestamp queries on every compute pass, attributed to TVM's kernel names. On this laptop:
- The engine's GEMV kernels reach about half my benchmark's bandwidth.
- The paged decode-attention kernel is latency-bound: 6–15 µs per extra context token, against well
  under 1 µs predicted from its memory traffic.
- About 5 ms per token is spent waiting with the GPU idle around the readback.
- About 2 ms is CPU encoding.
Sampling, my first suspect, is 1–4% of a token's time. The model's dispatch count was right within 5–8%, so the structure
is right and the per-kernel efficiency assumption is what fails.

**4. What does quantization change in the model?**
Bytes per weight, which includes the scales: MLC's q4f16_1 is int4 in groups of 32 with an fp16 scale,
so 0.5625 B/weight, against 2 for fp16. Decode time falls almost in proportion. FLOPs do not change,
since weights are unpacked and multiplied in fp16. Unpacking costs ALU work: I measured a 4-bit GEMV in
the exact layout, and on this GPU it is as fast per packed byte as fp16, so unpacking hides behind memory
latency. The model reproduces every build's in-memory bytes within 0.1%. Quality: no source publishes
scores for this 4-bit scheme, so the app says "unknown".

**5. How does the KV cache scale?**
2·L·h_kv·d_h·bytes per token, linear in context and batch. GQA divides it by h/h_kv. Qwen2.5-0.5B is
12,288 B/token, so 48 MiB at 4096 tokens. A naive engine reserves the maximum context up front; a paged
one (PagedAttention, 16-token blocks) wastes less than one block per sequence. The Predict screen shows
both numbers.

**6. How did you avoid benchmarking mistakes?**
- **Warm-up runs are discarded,** and I report the median of K = 7 with min, max and CV.
- **Timing:** GPU timestamp queries when available, otherwise the wall clock around
  `onSubmittedWorkDone`. Every sample is auto-sized to at least 20–50 ms because timers are quantized to
  100 µs.
- **Dead code:** every kernel writes a result depending on all its input, and FMA operands come from a
  uniform buffer so they can't be constant-folded.
- **Caches:** buffers are filled on the GPU with hashed values, and the working set is 512 MiB, far
  larger than any cache.
- **Correctness:** CPU reference checks run before timing.
- **Thermals:** the first benchmark is re-run at the end to detect throttling.
- **Dispatch cost** is a regression slope over N, because a single-op time includes the sync.
- **One real bug found:** Chrome 155 "consumes" an adapter after one device, so every run requests a
  fresh one.

**7. How does fleet data stay private?**
- Opt-in only, with the exact JSON shown before sending.
- The strict zod schema rejects unknown keys, bounds numbers, and allows only short tokens: no user
  agent, no GPU device string, no timestamps.
- No IP is stored: rate limiting uses an HMAC of the IP with a daily-rotating salt, deleted after two days.
- No cookies, no accounts.
- Aggregates appear only for groups of at least 3 distinct submissions. A unit test caught an early
  version that gated on run count instead.
- Deletion uses a random token kept only in the browser, stored server-side as a hash and compared in
  constant time.
- Wrong-token and unknown-id deletes return the same 404.

**8. What would you do next?**
1. Phone results to see whether the same causes dominate on Adreno and Mali.
2. A per-kernel efficiency model fitted across devices, replacing the single α. That would be a fair
   use of the fleet.
3. A batched or split-K decode-attention benchmark, to show that the latency-bound attention is fixable
   in the engine.

**9. How is this different from existing tools?**
- RooflineBench measures ceilings and plots runs natively (llama.cpp) but doesn't predict.
- LlamaWeb (arXiv 2605.20706) and WebGPU Bench benchmark browser LLMs without any roofline.
- ai-roofline-lab predicts without measuring or validating.

I found nobody doing measure → predict → verify → explain in the browser on the user's own device. The
contribution is that integration plus explained error, not a new technique.

**10. Why WebLLM instead of transformers.js?**
WebLLM reports prefill and decode timing separately from its own counters. It runs in a worker, its
quantization layout is documented in source, and every build lists its exact parameter bytes, which let
me validate the memory model exactly. transformers.js gives no prefill/decode split. The cost: no int8
builds, and about 12 MB of JS loaded only on Verify.

**11. What are TTFT, TPOT and goodput?**
- **TTFT:** time to first token, which is prefill plus first sampling. It grows with prompt length.
- **TPOT:** time per output token, which is 1 / decode speed.
- **Goodput:** requests per second that meet both a TTFT and a TPOT target. A configuration that is
  fast on average but misses the TTFT target adds nothing.

The Recommend screen's limits are exactly these service-level objectives.

**12. Why leave-one-out for the calibration?**
Fitting α and τ on all runs and reporting the error on the same runs would grade the model on its
training data. Leave-one-run-out predicts each run from a fit on the others. Even so, with α = 5.95 and
τ clamped to 0, the residuals are structured. One efficiency factor can't capture both the fixed
per-token cost and attention growing with context. That is a finding, not something to hide with more
parameters.
