# Methodology

How every measured number in Roofline Lab is produced, what can go wrong, and what was done about it.
The code is in [`src/bench/`](../src/bench/) (Measure) and [`src/engine/`](../src/engine/) (Verify).

## 1. Measure: microbenchmarks

All kernels are WGSL compute shaders in [`kernels.ts`](../src/bench/kernels.ts).

| # | Benchmark | What it measures | Work counted |
|---|---|---|---|
| 1 | **FMA peak** (f32, and f16 if `shader-f16` exists) | Register-only multiply-add chains: 8 independent `vec4` chains, unrolled 4× per loop iteration, 131,072 threads, 256 iterations | 2 FLOP per FMA, 256 FLOP per thread-iteration |
| 2 | **Tiled GEMM** 256³ to 2048³ (f32, f16) | Register-blocked matmul: 128×128 output tile per workgroup, 8×8 block per thread in 16 `vec4` accumulators, A/B tiles staged in workgroup memory | 2·n³ FLOP; best size = achievable matmul ceiling |
| 3 | **Stream read / copy** | `vec4<f32>` grid-stride sum (read) and copy over a 512 MiB (desktop) / 256 MiB (phone) working set | read: buffer bytes; copy: 2× (read + write) |
| 4 | **GEMV** f32, f16, and **4-bit** | y = W·x with 4096 columns, rows filling the same working set; 4-bit uses the MLC q4 layout (8 nibbles per u32, offset 7, one scale per 32), unpacked in the kernel | matrix bytes + x + y |
| 5 | **Dispatch overhead** and **readback round trip** | N ∈ {1, 64, 256, 1024} tiny kernels per submit, each in its own compute pass with a new bind group (the same pattern WebLLM's TVM runtime uses); separately, one kernel + copy + `mapAsync` | slope (µs/dispatch) and round-trip time |

### Hygiene rules and how each is implemented

- **Dead-code elimination.** Every kernel writes a result that depends on all the data it read: FMA
  writes the sum of its chains, read writes per-thread partial sums, GEMV writes y. The FMA multiplier
  and addend come from a uniform buffer, so the compiler cannot constant-fold the chains.
- **Data is not trivially compressible.** Buffers are filled on the GPU with a hash of the index:
  floats in [−0.5, 0.5) and random bits for packed 4-bit weights. Values are never zero or constant, and
  there is no large CPU-to-GPU upload.
- **Kernel self-checks.** Before timing, a 128×128 GEMM (f32 and f16) and 64-row GEMVs (f32, f16,
  4-bit) are read back and compared with a CPU reference. The run aborts if the relative error exceeds
  10⁻⁴ (f32 GEMM), 2·10⁻² (f16 GEMM), or 10⁻³ (GEMV). A fast but wrong kernel cannot produce a ceiling.
- **Timing source.**
  - When the adapter exposes `timestamp-query`, the device is created with it and each sample's compute
    pass is bracketed with `timestampWrites`. Chrome quantizes these timestamps to 100 µs.
  - Otherwise the sample is timed on the wall clock from `submit` to `onSubmittedWorkDone()`.
  - If timestamps come back zero or larger than the wall time, the harness switches to the wall clock
    for the rest of the run.
  - The source is recorded per result and shown in the table.
- **Sample size versus timer resolution.** Each sample is auto-sized by repeating the dispatch inside
  one pass until it lasts at least 20 ms with timestamps, or 50 ms on the wall clock (up to 4
  calibration runs, capped at 2000 dispatches). At 100 µs resolution the quantization error is then
  below 0.5%.
- **Warm-up.** The first (calibration) runs and one explicit warm-up sample are discarded.
- **Repetitions.** K = 7 by default (configurable 3–21). Reported: median, min, max, coefficient of
  variation (sample std / mean), and n.
- **Working set larger than any cache.** The working set is 512 MiB on desktop and 256 MiB on phones,
  split across several storage bindings if `maxStorageBufferBindingSize` is smaller. Phone system-level
  caches are at most tens of MB, but some desktop GPUs have 64–128 MB of last-level cache, so the
  desktop working set is only about 4× those. That limitation is stated here.
- **Device limits.** The device is requested with the adapter's own `maxBufferSize`,
  `maxStorageBufferBindingSize`, and `maxComputeWorkgroupStorageSize`; the WebGPU defaults would cap
  the bandwidth buffers. GEMM sizes that exceed a binding are marked "unavailable".
- **Thermal check.** The FMA f32 benchmark runs first and again last, with the same dispatch count. A
  drop of more than 10% shows a throttling warning, and both numbers are kept.
- **Time budget and cancel.** The default budget is 45 s. Optional items (GEMM 2048³ after a slow
  1024³, stream copy, the f16 and 4-bit GEMVs) are skipped once the budget is exceeded and are marked
  "skipped". Cancel checks between samples; a cancelled run is not saved.
- **Failures.**
  - `device.lost` is checked before and after each sample.
  - Buffers are created inside `out-of-memory` and `validation` error scopes, and pipelines inside a
    `validation` scope.
  - Each failure becomes a readable message (device lost, out of memory, shader rejected).
  - Uncaptured GPU errors are collected and shown.
- **Dispatch overhead without the sync pitfall.** Timing a single dispatch measures dispatch plus
  synchronization (arXiv 2608.08730). Instead, the per-dispatch cost is the **slope** of a least-squares
  fit of wall time against N. The **intercept** is the fixed submit-and-wait cost, which is reported
  separately as the readback round trip.
- **Fresh adapter per run.** Chrome 155 marks an adapter as "consumed" after one `requestDevice`. A
  second run on the same adapter failed during testing, so every run requests a new adapter.
- **Screen wake lock** is requested during a run, where supported.

## 2. Results on the development machine

| Item | Value |
|---|---|
| Hardware | Intel Core Ultra 5 225H with the integrated **Intel Arc 130T** (reported as `intel` / `xe-lpg`); 2× 8 GB DDR5-5600 SO-DIMM (dual channel, 128-bit) |
| Browser | Chrome 155.0.8059.85, headless, driven by [`scripts/bench-desktop.mjs`](../scripts/bench-desktop.mjs) |
| Timing | `timestamp-query`, K = 7, 20 s cool-down between runs |
| Raw data | [`docs/evidence/measure-arc130t-chrome155.json`](evidence/measure-arc130t-chrome155.json) |

| Ceiling | Run 1 / 2 / 3 (median of K = 7) | Within-run CV | Published reference | Measured / reference |
|---|---|---|---|---|
| FMA peak f32 | 3808 / 3808 / 3809 GFLOP/s | 0.3–1.1% | 7 Xe-cores × 128 FP32 lanes × 2 × 2.2 GHz ≈ 3942 GFLOP/s ¹ | 97% |
| FMA peak f16 | 6950 / 6845 / 6942 GFLOP/s | 0.7–1.2% | 2× f32 ≈ 7885 GFLOP/s ¹ | 87–88% |
| GEMM f32 (2048³) | 2457 / 2424 / 2404 GFLOP/s | 0.3–0.5% | – | 63–65% of measured FMA peak |
| GEMM f16 (2048³) | 2993 / 3038 / 2960 GFLOP/s | 2.0–2.5% | – | 43–44% of measured FMA f16 peak |
| Stream read | 62.9 / 63.1 / 62.7 GB/s | 1.5–2.7% | DDR5-5600 × 16 B = 89.6 GB/s ² | 70% |
| Stream copy | 56.3 / 55.1 / 55.7 GB/s | 1.2–1.9% | 89.6 GB/s | 62% |
| GEMV f32 | 69.8 / 70.3 / 71.6 GB/s | 2.2–2.9% | 89.6 GB/s | 78–80% |
| GEMV f16 | 68.6 / 70.2 / 70.0 GB/s | 0.9–3.7% | 89.6 GB/s | 77–78% |
| GEMV 4-bit | 71.7 / 73.4 / 73.6 GB/s (packed bytes) | 0.9–2.3% | 89.6 GB/s | 80–82% |
| Per-dispatch overhead | 3.47 / 2.91 / 3.85 µs | (fit) | – | – |
| Readback round trip | 2900 / 3000 / 3000 µs | 8.8–15% | – | – |
| Thermal drop (FMA start→end) | 2.8% / 3.8% / 2.8% | – | – | below the 10% warning |

¹ The Xe-core count (7) and the 2.2 GHz maximum graphics clock for the Arc 130T in the 225H come from
third-party spec listings. Intel's own ARK page for the 225H did not load in my session, so treat
these references as unverified. Xe-LPG has 16 vector engines per Xe-core, each 8 FP32 lanes wide; fp16
runs at twice the FP32 rate. Any matrix engines are not reachable from standard WGSL and are not
measured.

² Memory type, speed, and module count were read from Windows (`Win32_PhysicalMemory`: DDR5, 5600 MT/s, 2 × 64-bit).

### What these numbers say, and the discrepancies

- **Compute.** FMA f32 reaches 97% of the theoretical peak, which suggests the kernel is
  issue-limited, as intended. f16 reaches 87%.
- **GEMM gap.** My GEMM kernel reaches 63–65% of FMA peak in f32 and only 43% in f16. The f16 gap is
  a property of **my** kernel: the same tiling with fp16 accumulators, no subgroup or matrix
  instructions. A tuned engine kernel could beat this "achievable" ceiling, so a prefill measurement
  above the GEMM roof would not be a contradiction. My first naive GEMM reached only 178 GFLOP/s (4.7%
  of peak). The 14× improvement came from register blocking, and it shows how much an "achievable
  ceiling" depends on the kernel that measures it.
- **Bandwidth.** GEMV reaches 78–82% of the DDR5 theoretical bandwidth, and streaming read only 70%.
  The read kernel is a grid-stride loop with one `vec4` load per iteration per thread. The GEMV kernels
  issue more independent loads per thread, which hides latency better on this iGPU. The model therefore
  uses the GEMV bandwidth for decode weight streaming and the read bandwidth for everything else
  (MODEL.md §5). The iGPU shares DRAM with the CPU, so background CPU activity lowers these numbers;
  that is the main source of the 1–4% CVs.
- **4-bit GEMV versus f16 GEMV.** 4-bit is as fast or faster per packed byte, so unpacking is hidden
  behind memory latency on this GPU. The first version of the 4-bit kernel reached only 49 GB/s because
  every thread reloaded 8 activation vectors per 16 bytes of weights (cache-bound). Reusing each
  activation load across 4 rows fixed it. MODEL.md therefore does not charge decode a separate
  dequantization term.
- **Sync latency.** The readback round trip is about 3 ms, with timer resolution 100 µs here. For a
  memory-bound 0.5B model a token takes about 4 ms of roofline time, so this overhead is of the same
  order. It is a property of the browser's WebGPU event loop, not of the GPU. The value varies more
  between runs (CV up to 15%) than the throughput numbers do.
- **Thermals.** The first in-app run (Electron/Chrome 152 pane) saw a 12% FMA drop by the end and was
  flagged. The three headless Chrome runs with cool-downs dropped 3–4%. Both outcomes are kept as
  measured.

## 3. Verify: trial protocol

Filled in with the Verify milestone (M5).
