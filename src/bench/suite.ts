import {
  copyKernel,
  fillKernel,
  fmaFlops,
  fmaKernel,
  FMA_ITERS,
  GEMM_TILE,
  gemmFlops,
  gemmKernel,
  GEMV_COLS,
  GEMV_ROWS_PER_WG,
  GEMV_Q4_ROWS_PER_WG,
  gemvBytes,
  gemvKernel,
  gemvQ4Kernel,
  readKernel,
  STREAM_WG,
  tinyKernel,
  type Precision,
} from "./kernels";
import { BenchError, createBenchDevice, createBufferChecked, createPipelineChecked, Timer, u32x4, uniformBuffer, type EncodeFn } from "./gpu";
import { linearFit, median, summarize } from "./stats";
import type { BenchResult, Ceilings, Stat, ThermalCheck, TimingSource } from "./types";
import { HIDDEN_MESSAGE, visibilityGuard } from "./visibility";

export interface SuiteOptions {
  /** Measured repetitions per benchmark after warm-up (default 7). */
  reps: number;
  /** Soft cap on total time; optional benchmarks are skipped once exceeded. */
  budgetS: number;
  /** Working-set size for bandwidth tests (MiB); clamped to device limits. */
  streamMiB: number;
  signal: AbortSignal;
  onProgress: (p: { fraction: number; label: string; result?: BenchResult }) => void;
  /** Run only the GEMV f32 bandwidth benchmark (a quick probe used before/after Verify trials). */
  probeOnly?: boolean;
}

/** GPU readback round trip measured inside a dedicated worker (null if WebGPU is unavailable there). */
async function workerSync(reps: number): Promise<{ doneUs: number; mapUs: number; mapSamples: number[] } | null> {
  const w = new Worker(new URL("./syncWorker.ts", import.meta.url), { type: "module" });
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 20_000);
      w.onmessage = (ev) => {
        clearTimeout(timer);
        const d = ev.data as { ok: boolean; doneUs: number; mapUs: number; mapSamples: number[] };
        resolve(d.ok ? d : null);
      };
      w.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      w.postMessage({ reps });
    });
  } finally {
    w.terminate();
  }
}

/** Quick decode-bandwidth probe (GEMV f32, 128 MiB, K = 5). Returns GB/s or null if unavailable. */
export async function bandwidthProbe(signal: AbortSignal): Promise<number | null> {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const out = await runSuite(adapter, { reps: 5, budgetS: 10, streamMiB: 128, signal, onProgress: () => {}, probeOnly: true });
    return out.results[0]?.stat?.median ?? null;
  } catch {
    return null;
  }
}

export interface SuiteOutput {
  results: BenchResult[];
  ceilings: Ceilings | null;
  thermal: ThermalCheck | null;
  timing: TimingSource;
  totalMs: number;
  cancelled: boolean;
  checks: { name: string; ok: boolean; maxRelErr: number }[];
  streamBytes: number;
  errors: string[];
}

const MAX_DISPATCH_PER_SAMPLE = 2000;

/** Number of dispatches needed so one sample lasts at least `targetS`, given a calibration run. */
export function repsFor(targetS: number, reps: number, measuredS: number, maxReps = MAX_DISPATCH_PER_SAMPLE): number {
  if (measuredS >= targetS) return reps;
  const scaled = Math.ceil((reps * targetS * 1.25) / Math.max(measuredS, 1e-5));
  return Math.min(maxReps, Math.max(reps + 1, scaled));
}

/** Split `total` bytes into binding-sized chunks (multiples of 256 bytes). */
export function chunkSizes(total: number, maxBinding: number): number[] {
  const max = Math.floor(maxBinding / 256) * 256;
  const out: number[] = [];
  let left = Math.floor(total / 256) * 256;
  while (left > 0) {
    const c = Math.min(max, left);
    out.push(c);
    left -= c;
  }
  return out;
}

/** 2-D dispatch grid for more workgroups than one dimension allows. */
function grid(workgroups: number, maxDim: number): [number, number] {
  if (workgroups <= maxDim) return [workgroups, 1];
  const y = Math.ceil(workgroups / maxDim);
  return [Math.ceil(workgroups / y), y];
}

export async function runSuite(adapter: GPUAdapter, opts: SuiteOptions): Promise<SuiteOutput> {
  const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  const t0 = performance.now();
  const bd = await createBenchDevice(adapter);
  const guard = opts.probeOnly ? null : visibilityGuard();
  const { device } = bd;
  const timer = new Timer(bd);
  const results: BenchResult[] = [];
  const checks: SuiteOutput["checks"] = [];
  const maxDim = device.limits.maxComputeWorkgroupsPerDimension;
  const maxBinding = device.limits.maxStorageBufferBindingSize;
  const streamBytes = Math.min(opts.streamMiB * 2 ** 20, device.limits.maxBufferSize * 4, 1024 * 2 ** 20);
  let cancelled = false;
  let thermal: ThermalCheck | null = null;
  let fmaStart: { stat: Stat; reps: number; wg: number } | null = null;

  const plan = [
    "fma-f32",
    "fma-f16",
    "check-gemm",
    "gemm-f32",
    "gemm-f16",
    "read",
    "copy",
    "check-gemv",
    "gemv-f32",
    "gemv-f16",
    "gemv-q4",
    "dispatch",
    "sync-worker",
    "thermal",
  ];
  let stepIdx = 0;
  const progress = (label: string, result?: BenchResult) => {
    opts.onProgress({ fraction: Math.min(1, stepIdx / plan.length), label, result });
  };
  const elapsedS = () => (performance.now() - t0) / 1e3;
  const overBudget = () => elapsedS() > opts.budgetS;
  const assertLive = () => {
    if (opts.signal.aborted) throw new BenchError("Benchmark cancelled.", "cancelled");
    if (bd.isLost()) throw new BenchError("The GPU device was lost.", "device-lost");
    if (guard?.wasHidden()) throw new BenchError(HIDDEN_MESSAGE, "hidden");
  };
  const push = (r: BenchResult) => {
    results.push(r);
    progress(r.label, r);
  };

  /** Calibrate dispatches/sample, discard warm-up, then collect K samples of work/time. */
  async function measure(encodeOne: EncodeFn, workPerDispatch: number, fixedReps?: number): Promise<{ stat: Stat; reps: number; sampleS: number }> {
    let reps = fixedReps ?? 1;
    const run = (n: number) =>
      timer.time((pass) => {
        for (let i = 0; i < n; i++) encodeOne(pass);
      });
    let t = await run(reps); // first run includes pipeline warm-up; never used as a sample
    if (fixedReps === undefined) {
      for (let i = 0; i < 4 && t < timer.targetS && reps < MAX_DISPATCH_PER_SAMPLE; i++) {
        assertLive();
        reps = repsFor(timer.targetS, reps, t);
        t = await run(reps);
      }
    }
    assertLive();
    await run(reps); // explicit warm-up, discarded
    const samples: number[] = [];
    const times: number[] = [];
    for (let k = 0; k < opts.reps; k++) {
      assertLive();
      const s = await run(reps);
      times.push(s);
      samples.push((workPerDispatch * reps) / s / 1e9);
    }
    return { stat: summarize(samples), reps, sampleS: median(times) };
  }

  async function fillBuffer(buf: GPUBuffer, kind: "f32" | "f16" | "u32", count: number, seed: number) {
    const pipe = await createPipelineChecked(device, fillKernel(kind), `fill-${kind}`);
    const wgs = Math.ceil(count / 256);
    const [gx, gy] = grid(wgs, maxDim);
    const u = uniformBuffer(device, u32x4(count, seed, gx * 256), "fill-params");
    const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }, { binding: 1, resource: { buffer: u } }] });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(gx, gy);
    pass.end();
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    u.destroy();
  }

  async function readBack(buf: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
    const rb = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(buf, 0, rb, 0, bytes);
    device.queue.submit([enc.finish()]);
    await rb.mapAsync(GPUMapMode.READ);
    const out = rb.getMappedRange().slice(0);
    rb.unmap();
    rb.destroy();
    return out;
  }

  const unavailable = (id: string, group: BenchResult["group"], label: string, unit: BenchResult["unit"], note: string) =>
    push({ id, group, label, unit, status: "unavailable", note });
  const skipped = (id: string, group: BenchResult["group"], label: string, unit: BenchResult["unit"]) =>
    push({ id, group, label, unit, status: "skipped", note: "Skipped to stay within the time budget." });

  /* ---------------- FMA peak ---------------- */
  async function fma(p: Precision, fixed?: { reps: number }) {
    const wg = 512;
    const pipe = await createPipelineChecked(device, fmaKernel(p), `fma-${p}`);
    const out = await createBufferChecked(device, wg * 256 * 16, STORAGE, "fma-out");
    const params = new ArrayBuffer(16);
    new Float32Array(params, 0, 2).set([0.999, 0.001]);
    new Uint32Array(params, 8, 1)[0] = FMA_ITERS;
    const u = uniformBuffer(device, params, "fma-params");
    const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: out } }, { binding: 1, resource: { buffer: u } }] });
    const r = await measure(
      (pass) => {
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(wg);
      },
      fmaFlops(wg),
      fixed?.reps,
    );
    out.destroy();
    u.destroy();
    return { ...r, wg };
  }

  /* ---------------- tiled GEMM ---------------- */
  async function gemm(p: Precision, n: number) {
    const elem = p === "f16" ? 2 : 4;
    const bytes = n * n * elem;
    const A = await createBufferChecked(device, bytes, STORAGE, `gemm-A-${n}`);
    const B = await createBufferChecked(device, bytes, STORAGE, `gemm-B-${n}`);
    const C = await createBufferChecked(device, bytes, STORAGE, `gemm-C-${n}`);
    await fillBuffer(A, p, n * n, 11);
    await fillBuffer(B, p, n * n, 23);
    const pipe = await createPipelineChecked(device, gemmKernel(p), `gemm-${p}`);
    const u = uniformBuffer(device, u32x4(n, n, n), "gemm-dims");
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [A, B, C, u].map((b, i) => ({ binding: i, resource: { buffer: b } })),
    });
    const tiles = n / GEMM_TILE;
    const encode: EncodeFn = (pass) => {
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(tiles, tiles);
    };
    return { A, B, C, u, encode, destroy: () => [A, B, C, u].forEach((b) => b.destroy()) };
  }

  async function gemmCheck(p: Precision) {
    const n = 128;
    const g = await gemm(p, n);
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    g.encode(pass);
    pass.end();
    device.queue.submit([enc.finish()]);
    const elem = p === "f16" ? 2 : 4;
    const [a, b, c] = await Promise.all([readBack(g.A, n * n * elem), readBack(g.B, n * n * elem), readBack(g.C, n * n * elem)]);
    const conv = (buf: ArrayBuffer) => (p === "f16" ? f16ToF32(new Uint16Array(buf)) : new Float32Array(buf));
    const A = conv(a);
    const B = conv(b);
    const C = conv(c);
    let maxErr = 0;
    for (let i = 0; i < n; i += 7)
      for (let j = 0; j < n; j += 5) {
        let s = 0;
        let mag = 0;
        for (let k = 0; k < n; k++) {
          s += A[i * n + k]! * B[k * n + j]!;
          mag += Math.abs(A[i * n + k]! * B[k * n + j]!);
        }
        maxErr = Math.max(maxErr, Math.abs(C[i * n + j]! - s) / Math.max(mag, 1e-6));
      }
    g.destroy();
    const ok = maxErr < (p === "f16" ? 2e-2 : 1e-4);
    checks.push({ name: `GEMM ${p} 128x128 vs CPU`, ok, maxRelErr: maxErr });
    if (!ok) throw new BenchError(`GEMM ${p} kernel self-check failed (relative error ${maxErr.toExponential(2)}).`, "internal");
  }

  /* ---------------- streaming ---------------- */
  async function stream(kind: "read" | "copy") {
    const total = kind === "read" ? streamBytes : streamBytes / 2;
    const sizes = chunkSizes(total, maxBinding);
    const pipe = await createPipelineChecked(device, kind === "read" ? readKernel : copyKernel, `stream-${kind}`);
    const srcs: GPUBuffer[] = [];
    const others: GPUBuffer[] = [];
    const bgs: { bg: GPUBindGroup; wgs: number }[] = [];
    try {
      for (const [i, size] of sizes.entries()) {
        const src = await createBufferChecked(device, size, STORAGE, `${kind}-src-${i}`);
        srcs.push(src);
        await fillBuffer(src, "f32", size / 4, 101 + i);
        const vec4s = size / 16;
        const wgs = Math.min(maxDim, Math.max(1, Math.ceil(vec4s / (STREAM_WG * 16))));
        const second = kind === "read" ? await createBufferChecked(device, wgs * STREAM_WG * 16, STORAGE, "read-out") : await createBufferChecked(device, size, STORAGE, `copy-dst-${i}`);
        others.push(second);
        const u = uniformBuffer(device, u32x4(vec4s), "stream-params");
        others.push(u);
        bgs.push({
          wgs,
          bg: device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [src, second, u].map((b, k) => ({ binding: k, resource: { buffer: b } })),
          }),
        });
      }
      const moved = sizes.reduce((a, b) => a + b, 0) * (kind === "copy" ? 2 : 1);
      const r = await measure((pass) => {
        pass.setPipeline(pipe);
        for (const { bg, wgs } of bgs) {
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(wgs);
        }
      }, moved);
      return { ...r, bytes: moved, chunks: sizes.length, footprint: sizes.reduce((a, b) => a + b, 0) * (kind === "copy" ? 2 : 1) };
    } finally {
      [...srcs, ...others].forEach((b) => b.destroy());
    }
  }

  /* ---------------- GEMV ---------------- */
  async function gemv(kind: "f32" | "f16" | "q4", check = false) {
    const q4ScaleP: Precision = bd.hasF16 ? "f16" : "f32";
    const bpw = kind === "f32" ? 4 : kind === "f16" ? 2 : 0.5 + (q4ScaleP === "f16" ? 2 : 4) / 32;
    const rowBytesW = GEMV_COLS * (kind === "f32" ? 4 : kind === "f16" ? 2 : 0.5);
    const rowBytesS = kind === "q4" ? (GEMV_COLS / 32) * (q4ScaleP === "f16" ? 2 : 4) : 0;
    const rpw = kind === "q4" ? GEMV_Q4_ROWS_PER_WG : GEMV_ROWS_PER_WG;
    const rowsWanted = check ? 64 : Math.floor(streamBytes / (rowBytesW + rowBytesS) / rpw) * rpw;
    const rowsPerChunk = Math.min(rowsWanted, Math.floor(maxBinding / rowBytesW / rpw) * rpw);
    const chunks: number[] = [];
    for (let left = rowsWanted; left > 0; left -= rowsPerChunk) chunks.push(Math.min(rowsPerChunk, left));
    const xP: Precision = kind === "f16" ? "f16" : "f32";
    const pipe = await createPipelineChecked(device, kind === "q4" ? gemvQ4Kernel(q4ScaleP) : gemvKernel(kind), `gemv-${kind}`);
    const x = await createBufferChecked(device, GEMV_COLS * (xP === "f16" ? 2 : 4), STORAGE, "gemv-x");
    await fillBuffer(x, xP, GEMV_COLS, 7);
    const owned: GPUBuffer[] = [x];
    const parts: { bg: GPUBindGroup; gx: number; gy: number; W: GPUBuffer; S?: GPUBuffer; y: GPUBuffer; rows: number }[] = [];
    try {
      for (const [i, rows] of chunks.entries()) {
        const W = await createBufferChecked(device, rows * rowBytesW, STORAGE, `gemv-W-${i}`);
        owned.push(W);
        await fillBuffer(W, kind === "q4" ? "u32" : kind, (rows * rowBytesW) / (kind === "f16" ? 2 : 4), 31 + i);
        let S: GPUBuffer | undefined;
        if (kind === "q4") {
          S = await createBufferChecked(device, Math.max(16, rows * rowBytesS), STORAGE, `gemv-S-${i}`);
          owned.push(S);
          await fillBuffer(S, q4ScaleP, (rows * rowBytesS) / (q4ScaleP === "f16" ? 2 : 4), 57 + i);
        }
        const y = await createBufferChecked(device, rows * 4, STORAGE, `gemv-y-${i}`);
        const u = uniformBuffer(device, u32x4(rows), "gemv-params");
        owned.push(y, u);
        const bufs = kind === "q4" ? [W, S!, x, y, u] : [W, x, y, u];
        const [gx, gy] = grid(rows / rpw, maxDim);
        parts.push({
          bg: device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: bufs.map((b, k) => ({ binding: k, resource: { buffer: b } })) }),
          gx,
          gy,
          W,
          S,
          y,
          rows,
        });
      }
      const encode: EncodeFn = (pass) => {
        pass.setPipeline(pipe);
        for (const p of parts) {
          pass.setBindGroup(0, p.bg);
          pass.dispatchWorkgroups(p.gx, p.gy);
        }
      };
      if (check) {
        const enc = device.createCommandEncoder();
        const pass = enc.beginComputePass();
        encode(pass);
        pass.end();
        device.queue.submit([enc.finish()]);
        const p = parts[0]!;
        const [wb, xb, yb, sb] = await Promise.all([
          readBack(p.W, p.rows * rowBytesW),
          readBack(x, GEMV_COLS * (xP === "f16" ? 2 : 4)),
          readBack(p.y, p.rows * 4),
          p.S ? readBack(p.S, p.rows * rowBytesS) : Promise.resolve(null),
        ]);
        const xs = xP === "f16" ? f16ToF32(new Uint16Array(xb)) : new Float32Array(xb);
        const ys = new Float32Array(yb);
        const words = new Uint32Array(wb);
        const scales = sb ? (q4ScaleP === "f16" ? f16ToF32(new Uint16Array(sb)) : new Float32Array(sb)) : null;
        const dense = kind === "f16" ? f16ToF32(new Uint16Array(wb)) : kind === "f32" ? new Float32Array(wb) : null;
        let maxErr = 0;
        for (let r = 0; r < p.rows; r += 9) {
          let s = 0;
          let mag = 0;
          for (let c = 0; c < GEMV_COLS; c++) {
            let w: number;
            if (kind === "q4") {
              const word = words[(r * GEMV_COLS + c) >> 3]!;
              const nib = (word >>> (4 * (c & 7))) & 15;
              w = (nib - 7) * scales![r * (GEMV_COLS / 32) + (c >> 5)]!;
            } else {
              w = dense![r * GEMV_COLS + c]!;
            }
            s += w * xs[c]!;
            mag += Math.abs(w * xs[c]!);
          }
          maxErr = Math.max(maxErr, Math.abs(ys[r]! - s) / Math.max(mag, 1e-6));
        }
        const ok = maxErr < 1e-3;
        checks.push({ name: `GEMV ${kind} vs CPU`, ok, maxRelErr: maxErr });
        if (!ok) throw new BenchError(`GEMV ${kind} self-check failed (relative error ${maxErr.toExponential(2)}).`, "internal");
        return null;
      }
      const totalRows = chunks.reduce((a, b) => a + b, 0);
      const moved = gemvBytes(totalRows, bpw, xP === "f16" ? 2 : 4);
      const r = await measure(encode, moved);
      return { ...r, rows: totalRows, bytes: moved, bpw, scale: kind === "q4" ? q4ScaleP : undefined };
    } finally {
      owned.forEach((b) => b.destroy());
    }
  }

  /* ---------------- dispatch overhead + sync ---------------- */
  async function dispatchOverhead() {
    const pipe = await createPipelineChecked(device, tinyKernel, "tiny");
    const out = await createBufferChecked(device, 256, STORAGE, "tiny-out");
    const rb = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const layout = pipe.getBindGroupLayout(0);
    const uni = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const args = new Uint32Array(4);
    const entries = [
      { binding: 0, resource: { buffer: out } },
      { binding: 1, resource: { buffer: uni } },
    ];
    const ns = [1, 64, 256, 1024];
    /**
     * Mirrors how WebLLM's TVM runtime issues kernels (read from its source, and confirmed by the
     * Verify call counts: ~1 writeBuffer per dispatch): one shared command encoder, and per kernel a
     * small uniform upload, a new bind group and a new compute pass; one submit, then wait. Timed on
     * the wall clock from the start of encoding, since JS encoding is part of the real overhead.
     */
    const once = async (n: number) => {
      const t = performance.now();
      const enc = device.createCommandEncoder();
      for (let i = 0; i < n; i++) {
        args[0] = i;
        device.queue.writeBuffer(uni, 0, args);
        const bg = device.createBindGroup({ layout, entries });
        const pass = enc.beginComputePass();
        pass.setPipeline(pipe);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(1);
        pass.end();
      }
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      return (performance.now() - t) * 1e3; // µs
    };
    const xs: number[] = [];
    const ys: number[] = [];
    const perN: Record<string, number> = {};
    for (const n of ns) {
      await once(n);
      const samples: number[] = [];
      for (let k = 0; k < Math.max(opts.reps, 7); k++) {
        assertLive();
        samples.push(await once(n));
      }
      const m = median(samples);
      perN[`N=${n}`] = m;
      xs.push(n);
      ys.push(m);
    }
    const fit = linearFit(xs, ys);
    // Readback round trip: one tiny kernel + copy to a mappable buffer + mapAsync, as an engine
    // does every decode step when it brings logits back to the CPU for sampling.
    const syncSamples: number[] = [];
    for (let k = 0; k < Math.max(opts.reps, 7) + 1; k++) {
      assertLive();
      const t = performance.now();
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, device.createBindGroup({ layout, entries }));
      pass.dispatchWorkgroups(1);
      pass.end();
      enc.copyBufferToBuffer(out, 0, rb, 0, 256);
      device.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      rb.unmap();
      if (k > 0) syncSamples.push((performance.now() - t) * 1e3);
    }
    out.destroy();
    rb.destroy();
    uni.destroy();
    return { slopeUs: Math.max(0, fit.b), interceptUs: fit.a, perN, sync: summarize(syncSamples) };
  }

  /* ---------------- probe mode: one GEMV bandwidth number (Verify's thermal evidence) ---------------- */
  if (opts.probeOnly) {
    try {
      const r = (await gemv("f32"))!;
      push({ id: "gemv-f32", group: "gemv", label: "GEMV f32 (probe)", unit: "GB/s", status: "ok", stat: r.stat, timing: timer.effectiveSource });
    } finally {
      timer.destroy();
      device.destroy();
    }
    return { results, ceilings: null, thermal: null, timing: timer.effectiveSource, totalMs: performance.now() - t0, cancelled: false, checks, streamBytes, errors: bd.errors };
  }

  /* ---------------- run everything ---------------- */
  try {
    progress("FMA peak (f32)");
    const f32 = await fma("f32");
    fmaStart = f32;
    push({
      id: "fma-f32",
      group: "fma",
      label: "FMA peak, f32",
      unit: "GFLOP/s",
      status: "ok",
      stat: f32.stat,
      timing: timer.effectiveSource,
      detail: { threads: f32.wg * 256, flopPerDispatch: fmaFlops(f32.wg), dispatchesPerSample: f32.reps, sampleMs: +(f32.sampleS * 1e3).toFixed(2) },
    });
    stepIdx++;

    if (bd.hasF16) {
      progress("FMA peak (f16)");
      const f16 = await fma("f16");
      push({
        id: "fma-f16",
        group: "fma",
        label: "FMA peak, f16",
        unit: "GFLOP/s",
        status: "ok",
        stat: f16.stat,
        timing: timer.effectiveSource,
        detail: { threads: f16.wg * 256, flopPerDispatch: fmaFlops(f16.wg), dispatchesPerSample: f16.reps, sampleMs: +(f16.sampleS * 1e3).toFixed(2) },
      });
    } else unavailable("fma-f16", "fma", "FMA peak, f16", "GFLOP/s", "This GPU or the app's web engine does not expose the shader-f16 feature.");
    stepIdx++;

    progress("Kernel self-check (GEMM vs CPU)");
    await gemmCheck("f32");
    if (bd.hasF16) await gemmCheck("f16");
    stepIdx++;

    for (const p of ["f32", "f16"] as const) {
      if (p === "f16" && !bd.hasF16) {
        unavailable("gemm-f16", "gemm", "Tiled GEMM, f16", "GFLOP/s", "shader-f16 not available.");
        stepIdx++;
        continue;
      }
      let lastSampleS = 0;
      for (const n of [256, 512, 1024, 2048]) {
        assertLive();
        const id = `gemm-${p}-${n}`;
        const label = `Tiled GEMM ${n}³, ${p}`;
        if (n === 2048 && (overBudget() || lastSampleS > 0.25)) {
          skipped(id, "gemm", label, "GFLOP/s");
          continue;
        }
        if (n * n * (p === "f16" ? 2 : 4) > maxBinding) {
          unavailable(id, "gemm", label, "GFLOP/s", "Matrix larger than maxStorageBufferBindingSize.");
          continue;
        }
        progress(label);
        const g = await gemm(p, n);
        try {
          const r = await measure(g.encode, gemmFlops(n));
          lastSampleS = r.sampleS / r.reps;
          push({
            id,
            group: "gemm",
            label,
            unit: "GFLOP/s",
            status: "ok",
            stat: r.stat,
            timing: timer.effectiveSource,
            detail: { n, flopPerDispatch: gemmFlops(n), dispatchesPerSample: r.reps, sampleMs: +(r.sampleS * 1e3).toFixed(2) },
          });
        } finally {
          g.destroy();
        }
      }
      stepIdx++;
    }

    for (const kind of ["read", "copy"] as const) {
      assertLive();
      const label = kind === "read" ? "Stream read (sum)" : "Stream copy";
      if (kind === "copy" && overBudget()) {
        skipped(kind, "stream", label, "GB/s");
        stepIdx++;
        continue;
      }
      progress(label);
      const r = await stream(kind);
      push({
        id: kind,
        group: "stream",
        label,
        unit: "GB/s",
        status: "ok",
        stat: r.stat,
        timing: timer.effectiveSource,
        detail: { footprintMiB: Math.round(r.footprint / 2 ** 20), bytesPerDispatchSet: r.bytes, bindings: r.chunks, dispatchesPerSample: r.reps, sampleMs: +(r.sampleS * 1e3).toFixed(2) },
      });
      stepIdx++;
    }

    progress("Kernel self-check (GEMV vs CPU)");
    await gemv("f32", true);
    await gemv("q4", true);
    if (bd.hasF16) await gemv("f16", true);
    stepIdx++;

    for (const kind of ["f32", "f16", "q4"] as const) {
      assertLive();
      const id = `gemv-${kind}`;
      const label = kind === "q4" ? `GEMV 4-bit (${bd.hasF16 ? "f16" : "f32"} scales)` : `GEMV ${kind}`;
      if (kind === "f16" && !bd.hasF16) {
        unavailable(id, "gemv", label, "GB/s", "shader-f16 not available.");
        stepIdx++;
        continue;
      }
      if (kind !== "f32" && overBudget()) {
        skipped(id, "gemv", label, "GB/s");
        stepIdx++;
        continue;
      }
      progress(label);
      const r = (await gemv(kind))!;
      push({
        id,
        group: "gemv",
        label,
        unit: "GB/s",
        status: "ok",
        stat: r.stat,
        timing: timer.effectiveSource,
        detail: {
          rows: r.rows,
          cols: GEMV_COLS,
          bytesPerWeight: r.bpw,
          footprintMiB: Math.round(r.bytes / 2 ** 20),
          dispatchesPerSample: r.reps,
          sampleMs: +(r.sampleS * 1e3).toFixed(2),
        },
      });
      stepIdx++;
    }

    progress("Dispatch overhead and sync latency");
    const d = await dispatchOverhead();
    push({
      id: "dispatch",
      group: "dispatch",
      label: "Per-dispatch overhead",
      unit: "µs",
      status: "ok",
      stat: { median: d.slopeUs, min: d.slopeUs, max: d.slopeUs, mean: d.slopeUs, cv: 0, n: 4 },
      timing: "wall-clock",
      note: "Slope of a linear fit of wall time vs number of dispatches (N = 1, 64, 256, 1024) in one submit; each N is the median of 7+ runs.",
      detail: { interceptUs: +d.interceptUs.toFixed(1), ...Object.fromEntries(Object.entries(d.perN).map(([k, v]) => [k, +v.toFixed(1)])) },
    });
    push({
      id: "sync",
      group: "dispatch",
      label: "Submit + readback round trip",
      unit: "µs",
      status: "ok",
      stat: d.sync,
      timing: "wall-clock",
      note: "One tiny kernel, copy to a mappable buffer, mapAsync: what an engine pays when it reads logits back each token.",
    });
    stepIdx++;

    if (!opts.signal.aborted) {
      progress("Readback round trip inside a Web Worker");
      const w = await workerSync(Math.max(opts.reps, 7));
      if (w)
        push({
          id: "sync-worker",
          group: "dispatch",
          label: "Readback round trip (in a worker)",
          unit: "µs",
          status: "ok",
          stat: summarize(w.mapSamples),
          timing: "wall-clock",
          note: `Same readback as above, from a dedicated worker (where the Verify engine runs). submit + onSubmittedWorkDone alone: ${w.doneUs.toFixed(0)} µs.`,
        });
      else unavailable("sync-worker", "dispatch", "Readback round trip (in a worker)", "µs", "WebGPU is not available in workers here.");
    }

    progress("Thermal re-check (FMA f32 again)");
    const end = await fma("f32", { reps: fmaStart.reps });
    const dropPct = (fmaStart.stat.median - end.stat.median) / fmaStart.stat.median;
    thermal = { start: fmaStart.stat.median, end: end.stat.median, dropPct, warning: dropPct > 0.1 };
    push({
      id: "fma-f32-end",
      group: "fma",
      label: "FMA peak, f32 (end of run)",
      unit: "GFLOP/s",
      status: "ok",
      stat: end.stat,
      timing: timer.effectiveSource,
      note: dropPct > 0.1 ? `Dropped ${(dropPct * 100).toFixed(0)}% since the start: likely thermal throttling.` : undefined,
    });
    stepIdx++;
  } catch (e) {
    if (e instanceof BenchError && e.kind === "cancelled") cancelled = true;
    else {
      timer.destroy();
      device.destroy();
      guard?.dispose();
      throw e instanceof BenchError ? e : new BenchError(String((e as Error)?.message ?? e), "internal");
    }
  }
  timer.destroy();
  device.destroy();
  guard?.dispose();
  return {
    results,
    ceilings: cancelled ? null : ceilingsFrom(results),
    thermal,
    timing: timer.effectiveSource,
    totalMs: performance.now() - t0,
    cancelled,
    checks,
    streamBytes,
    errors: bd.errors,
  };
}

/** Reduce raw results to the ceilings the model uses (best GEMM size; medians everywhere). */
export function ceilingsFrom(results: BenchResult[]): Ceilings | null {
  const get = (id: string) => results.find((r) => r.id === id && r.status === "ok")?.stat?.median;
  const best = (prefix: string) => {
    const v = results.filter((r) => r.id.startsWith(prefix) && r.status === "ok").map((r) => r.stat!.median);
    return v.length ? Math.max(...v) : undefined;
  };
  const peakF32 = get("fma-f32");
  const gemmF32 = best("gemm-f32-");
  const bwRead = get("read");
  const bwGemvF32 = get("gemv-f32");
  const dispatchUs = get("dispatch");
  const syncUs = get("sync");
  if (!peakF32 || !gemmF32 || !bwRead || !bwGemvF32 || dispatchUs === undefined || syncUs === undefined) return null;
  return {
    peakF32,
    peakF16: get("fma-f16"),
    gemmF32,
    gemmF16: best("gemm-f16-"),
    bwRead,
    bwCopy: get("copy"),
    bwGemvF32,
    bwGemvF16: get("gemv-f16"),
    bwGemvQ4: get("gemv-q4"),
    dispatchUs,
    syncUs,
    syncWorkerUs: get("sync-worker"),
  };
}

/** IEEE half -> float, for CPU-side kernel checks. */
export function f16ToF32(h: Uint16Array): Float32Array {
  const out = new Float32Array(h.length);
  for (let i = 0; i < h.length; i++) {
    const x = h[i]!;
    const s = x & 0x8000 ? -1 : 1;
    const e = (x >> 10) & 0x1f;
    const f = x & 0x3ff;
    out[i] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}
