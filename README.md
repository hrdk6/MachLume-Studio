# Roofline Lab

Roofline Lab measures the GPU of the device it runs on from inside the browser, predicts how fast a
language model will run there with a roofline model, then runs a real model on the same device to check
the prediction. When the prediction is wrong, it shows by how much and which measured cause explains it.

**Live:** https://roofline-lab.vercel.app (desktop Chrome or Edge with WebGPU; phones untested so far,
see [PHONE_TEST_CHECKLIST.md](PHONE_TEST_CHECKLIST.md))

![Home: the device's measured roofline on an instrument screen](docs/screenshots/home.png)

| Predicted operating points on the measured roofline | Where a decoded token's time actually went (phone layout) |
|---|---|
| ![Predict](docs/screenshots/predict-roofline.png) | ![Verify breakdown](docs/screenshots/verify-breakdown-phone.png) |

## How it works

```mermaid
flowchart LR
  M["Measure<br/>WGSL microbenchmarks:<br/>FMA, tiled GEMM, stream,<br/>GEMV f32/f16/4-bit,<br/>dispatch + round trip"] --> C["Device ceilings<br/>(median, CV, n)"]
  C --> P["Predict<br/>per-op FLOPs and bytes,<br/>max(compute, memory),<br/>plus launch overhead"]
  P --> V["Verify<br/>WebLLM in a worker,<br/>engine counters,<br/>WebGPU call counts,<br/>kernel timestamps"]
  V --> E["Explain<br/>error by phase and cause,<br/>calibrated fit with<br/>leave-one-out"]
  C --> R["Recommend<br/>every model x quant<br/>under RAM, TTFT, speed,<br/>quality limits"]
  E --> R
  V -. opt-in, anonymous .-> F[("Fleet<br/>Vercel + Neon,<br/>aggregates only")]
```

1. **Measure.** WGSL compute shaders time:
   - register-only FMA chains (the peak);
   - a register-blocked tiled GEMM (the achievable matmul rate);
   - streaming reads and copies over a buffer far larger than any cache;
   - matrix-vector products in f32, f16, and the engine's own 4-bit layout;
   - the cost of one more kernel launch and of a GPU→CPU round trip.

   Every number is the median of K runs after warm-up, with its spread. Kernels are checked against a
   CPU reference before they are timed. Details: [docs/METHODOLOGY.md](docs/METHODOLOGY.md).
2. **Predict.** A small roofline model in pure functions (a few hundred lines in `src/model/`) counts FLOPs and bytes for each
   operation class of a transformer and takes the slower of compute and memory for each. It then adds the
   measured launch and round-trip overhead. Nothing is fitted in the pure prediction.
   Derivation and a hand-worked example: [docs/MODEL.md](docs/MODEL.md).
3. **Verify.** WebLLM 0.2.86 runs a small model (default SmolLM2-360M, 4-bit) in a Web Worker:
   - one warm-up, then three greedy generations of exactly 64 tokens at about 32, 128, and 512 prompt tokens;
   - time to first token (TTFT) and decode speed come from the engine's own counters;
   - the worker counts every WebGPU call;
   - in a separate profiled generation, the worker times every kernel with GPU timestamps.
4. **Explain.** Each candidate cause of the error, such as slow engine kernels, launch overhead, idle
   waiting, sampling, dequantization, context length, or throttling, is checked against what was measured.
   It is labelled supported, not supported, or not enough evidence. After three runs, a calibrated
   prediction appears: it has two fitted parameters and is graded leave-one-run-out.
5. **Recommend.** Every model × quantization in the data file is checked against your RAM, TTFT and speed
   targets, plus an optional quality floor. Each rejected configuration shows the limit that eliminated
   it, and a Pareto chart shows the trade-offs. Quality numbers come only from published sources; where
   none exists, quality is shown as unknown.
6. **Fleet (opt-in).** You see the exact payload before anything is sent. The API stores no IP addresses,
   sets no cookies, and has no accounts. Aggregates appear only for groups of at least 3 submissions.
   You can delete your submission with a token kept in your browser.

## The model in one page

For a model with L layers, width d, h query heads, h_kv KV heads of size d_h, FFN width d_ff and vocabulary
V, stored at b_w bytes per weight (0.5625 for 4-bit with fp16 scales, i.e. 4 bits + one 2-byte scale per
32 weights) and a bytes per activation/KV element:

| Phase | Op | FLOPs | Bytes |
|---|---|---|---|
| decode (1 token, KV length c) | projections + FFN + LM head | 2 × weights | weights × b_w |
| | attention | 4·L·h·d_h·c | 2·L·h_kv·d_h·c·a (read K and V) |
| prefill (P tokens) | projections + FFN | 2 × weights × P | weights × b_w (read once) |
| | causal attention | 2·L·h·d_h·P(P+1) | Q, K, V, O traffic |
| | LM head | last token only | V·d·b_w |

**Time.**
- Each op takes t = max(FLOPs / C + dequant / (Π/2), bytes / β), where C, Π and β are the measured matmul,
  FMA peak and bandwidth ceilings.
- A phase adds n_dispatch · t_dispatch + n_sync · t_sync on top. The engine encodes, submits and waits in
  sequence, so nothing overlaps.

**Decode is memory-bound:** about 2 FLOPs per weight against b_w bytes per weight gives 1–3.6 FLOP/byte,
far left of the measured ridge point (48 FLOP/byte on the development laptop). **Prefill becomes
compute-bound** once 2P/b_w passes the ridge.

**Memory.**
- Weights at b_w; the code reproduces every WebLLM build's in-memory bytes within 0.1%.
- KV cache 2·L·h_kv·d_h·a per token: paged in 16-token blocks versus a static max-context reservation.
- A labelled scratch estimate.

## Results on the development laptop

Intel Core Ultra 5 225H (Arc 130T iGPU, DDR5-5600 dual channel), Chrome 155. Raw data is in
[docs/evidence/](docs/evidence/).

| Ceiling | Measured | Reference |
|---|---|---|
| FMA peak f32 / f16 | 3.81 / 6.8–7.0 TFLOP/s | about 3.94 / 7.9 theoretical (third-party spec) |
| Tiled GEMM f32 / f16 (2048³) | 2.40–2.46 / 2.96–3.04 TFLOP/s | 63–65% / 43% of FMA peak |
| Stream read / GEMV f16 / GEMV 4-bit | 63 / 69–70 / 72–74 GB/s | 89.6 GB/s DDR5 peak |
| Per-dispatch overhead, GPU→CPU round trip | 7.6 µs, 3.0 ms | |

| Verify (9 runs: 3 models × 3 prompt lengths) | |
|---|---|
| Pure prediction error, decode speed | +75% to +227% (too optimistic) |
| Pure prediction error, TTFT | −82% to −88% (too optimistic) |
| Calibrated (α = 5.95, τ = 0), leave-one-out median error | TTFT 35%, decode 22% |

**Why the pure model misses:** these causes were measured, not guessed.
- **Matmul kernels.** WebLLM's matrix-vector kernels reach about half the bandwidth of my GEMV benchmark,
  so they take 6.5–8 ms per token against about 3 ms predicted.
- **Attention.** The batch-1 paged-attention kernel is latency-bound: it grows by 6–15 µs per extra
  context token depending on the model, 17–58× what its memory traffic would take.
- **Idle waiting and CPU.** About 5 ms per token is spent waiting with the GPU idle, and about 2 ms on the CPU.
- **Prefill.** Prefill matmuls reach 7–21% of my GEMM ceiling.
- **Sampling is not the cause.** The full-vocabulary sort the model ignores costs only 0.4–0.8 ms.

Full analysis: [docs/METHODOLOGY.md §4](docs/METHODOLOGY.md#4-error-analysis).

## Run, test, deploy

Requirements: Node 22.12 or newer (developed on Node 24) and a browser with WebGPU.

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run check
```

`npm run check` runs typecheck, lint, the 109 unit tests and the production build. The Playwright smoke
tests (phone and desktop viewports, against `vite preview` with the production CSP) need a Chromium once:

```bash
npx playwright install chromium
```

```bash
npm run e2e
```

**Measuring and verifying from the command line.** These scripts drive the real app in local Chrome and
save evidence files:

```bash
node scripts/bench-desktop.mjs --runs 3 --out docs/evidence/measure-desktop.json
```

```bash
node scripts/verify-desktop.mjs --models smollm2-360m,qwen2.5-0.5b --out docs/evidence/verify-desktop.json
```

**Deploy.**
- Pushing to `main` deploys to production through Vercel's Git integration.
- To deploy by hand, run `npx vercel --prod`. To roll back to the previous production deployment, run
  `npx vercel rollback`, or promote an older one with `npx vercel promote <deployment-url>`.
- Production environment variables (names only):
  - `DATABASE_URL`: the Neon Postgres connection string.
  - `IP_HASH_SECRET`: the key for the daily-salted IP hash used by rate limiting.
  - `APP_ORIGIN`: the single origin CORS allows (https://roofline-lab.vercel.app).
- The API creates its tables on first use.
- To check a deployment end to end, run `node scripts/verify-live-fleet.mjs --url <site>`. It shares a
  real result, checks the aggregate, deletes the result, and checks again.

## Repository layout

| Path | What |
|---|---|
| `src/bench/` | WGSL kernels, timing harness, capability detection |
| `src/model/` | performance model (pure functions), calibration, error analysis, recommendation |
| `src/engine/` | WebLLM adapter, worker with call counters and kernel profiler, trial protocol |
| `src/data/` | `models.json` (official configs + engine build facts, generated by `scripts/`), `quality.json` (published scores with sources) |
| `src/ui/` | Preact screens and SVG charts |
| `api/`, `shared/` | Vercel functions and the zod schema shared with the client |
| `test/unit/`, `test/e2e/` | Vitest (model, stats, engine maths, fleet schema), Playwright smoke tests |
| `docs/` | MODEL, METHODOLOGY, DECISIONS, ASSUMPTIONS, RELATED_WORK, evidence, screenshots |

## Honest limitations

- **Not tested on a real phone yet.** Mobile behaviour is untested until the owner's phone test.
- **The pure model ignores what Verify shows to matter most on this laptop:** engine kernel quality,
  latency-bound decode attention, and idle round-trip time. The calibration has only two parameters
  (the brief's limit) and leaves structured residuals.
- **"Achievable" ceilings depend on my benchmark kernels.** A better-tuned engine kernel could beat them.
  My first naive GEMM reached only 5% of peak, so this matters.
- **One development machine.** All evidence is from an Intel integrated GPU. Discrete GPUs, Apple
  silicon and phones may behave differently, and the fleet is empty until people share results.
- **Quality data.** No published quality figures exist for the engine's 4-bit format, so 4-bit
  configurations have unknown quality unless you opt into a labelled assumption.
- **Not modelled:** memory pressure (browsers do not expose it), power, batching beyond the optional
  batch control, and speculative decoding.
- Every unverified fact and modelling assumption is listed in [docs/ASSUMPTIONS.md](docs/ASSUMPTIONS.md).

## Related work

RooflineBench measures ceilings and plots runs natively but does not predict. LlamaWeb and WebGPU Bench
benchmark browser LLM speed without a roofline. ai-roofline-lab predicts without measuring. I found no
tool that measures, predicts, verifies and explains in the browser on the user's own device; the claim
here is that integration, not a new technique. Details: [docs/RELATED_WORK.md](docs/RELATED_WORK.md).

## License

MIT, see [LICENSE](LICENSE). The Archivo typeface is under the SIL Open Font License
(`public/fonts/ARCHIVO-OFL.txt`). Inference is by WebLLM / MLC-LLM (Apache-2.0).
