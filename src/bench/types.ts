/** Summary statistics over K repetitions of one benchmark. */
export interface Stat {
  median: number;
  min: number;
  max: number;
  mean: number;
  /** Coefficient of variation = sample std / mean (0..1). */
  cv: number;
  n: number;
}

export type BenchGroup = "fma" | "gemm" | "stream" | "gemv" | "dispatch";
export type BenchStatus = "ok" | "unavailable" | "failed" | "skipped";
export type TimingSource = "timestamp-query" | "wall-clock";

export interface BenchResult {
  id: string;
  group: BenchGroup;
  label: string;
  unit: "GFLOP/s" | "GB/s" | "µs";
  status: BenchStatus;
  stat?: Stat;
  note?: string;
  /** Problem sizes, bytes/flops per sample, buffer sizes: enough to reproduce the number. */
  detail?: Record<string, number | string>;
  timing?: TimingSource;
}

/**
 * The achievable ceilings the performance model consumes. All throughput values are
 * GFLOP/s or GB/s (1 GB = 1e9 bytes); overheads are microseconds.
 */
export interface Ceilings {
  /** Register-resident FMA chain, f32. The classic roofline "peak". */
  peakF32: number;
  peakF16?: number;
  /** Best tiled GEMM throughput, f32 / f16: the achievable compute roof for matmuls. */
  gemmF32: number;
  gemmF16?: number;
  /** Streaming read (sum) bandwidth over a buffer far larger than any cache. */
  bwRead: number;
  bwCopy?: number;
  /** Matrix-vector bandwidth (decode shape). */
  bwGemvF32: number;
  bwGemvF16?: number;
  /** 4-bit packed GEMV (with dequantization), in packed-bytes per second. */
  bwGemvQ4?: number;
  /** CPU only: 8-bit block GEMV (llama.cpp q8_0 x q8_0), in packed bytes per second. */
  bwGemvQ8?: number;
  /** CPU only: cache-resident q8_0 x q8_0 dot products, the prefill compute roof for 8-bit weights (GFLOP/s, multiply-add = 2). */
  dotQ8?: number;
  /** CPU only: cache-resident q4_0 x q8_0 dot products, the prefill compute roof for 4-bit weights (GFLOP/s). */
  dotQ4?: number;
  /** Native CPU only: f16 dot products from cache (GFLOP/s); prefill attention runs at about this rate. */
  dotF16?: number;
  /**
   * Native CPU only: llama.cpp's CPU flash attention for one decoded token over an fp16 KV cache (dot
   * product, online softmax and fp16 value accumulation per cached position), in GFLOP/s at 4 · d_h FLOPs
   * per position and head.
   */
  attnF16?: number;
  /**
   * Native CPU only: llama.cpp's repacked 4-bit kernels (q4_0 interleaved as q4_0x8, which ggml does
   * on every AVX2 CPU): the GEMM at a 512-token prefill shape (GFLOP/s) and the decode GEMV (GB/s).
   */
  gemmQ4x8?: number;
  bwGemvQ4x8?: number;
  /** CPU only: threads the benchmarks ran on, the same number the CPU engine uses. */
  threads?: number;
  /** Marginal cost of one extra compute dispatch inside a submitted command buffer (µs). */
  dispatchUs: number;
  /** Fixed submit -> GPU -> CPU round trip for a tiny command buffer (µs), main thread. */
  syncUs: number;
  /** The same readback round trip measured inside a Web Worker, where the Verify engine runs (µs). */
  syncWorkerUs?: number;
}

export type CeilingKey = keyof Ceilings;

export interface EnvSummary {
  browser: string;
  browserMajor: number | null;
  os: string;
  mobile: boolean;
  gpuVendor: string;
  gpuArchitecture: string;
  gpuDevice: string;
  gpuDescription: string;
  isFallbackAdapter: boolean;
  webgpu: boolean;
  features: string[];
  limits: Record<string, number>;
  deviceMemoryGB: number | null;
  cores: number | null;
}

export interface ThermalCheck {
  /** First-benchmark median at the start and the end of the run (GFLOP/s). */
  start: number;
  end: number;
  dropPct: number;
  warning: boolean;
}

export type ProfileSource = "measured" | "manual" | "fleet";

/** What the ceilings describe: the GPU through WebGPU, or the CPU through WebAssembly SIMD. */
export type Backend = "webgpu" | "cpu";

/** Profiles saved before the CPU backend existed have no backend field: they are WebGPU. */
export function profileBackend(p: { backend?: Backend }): Backend {
  return p.backend ?? "webgpu";
}

/**
 * How a CPU profile was measured: in the browser through WebAssembly (what the in-browser engine
 * runs), or natively by the desktop app with llama.cpp's own x86 kernels (what Ollama runs).
 */
export type CpuEngine = "wasm" | "native";

export function profileCpuEngine(p: { backend?: Backend; cpuEngine?: CpuEngine }): CpuEngine | null {
  return profileBackend(p) === "cpu" ? (p.cpuEngine ?? "wasm") : null;
}

export interface DeviceProfile {
  id: string;
  createdAt: string;
  source: ProfileSource;
  backend?: Backend;
  /** CPU profiles: "native" when measured by the desktop app; absent (WebAssembly) otherwise. */
  cpuEngine?: CpuEngine;
  label: string;
  env: EnvSummary;
  ceilings: Ceilings;
  stats?: Partial<Record<CeilingKey, Stat>>;
  results?: BenchResult[];
  timing?: TimingSource;
  thermal?: ThermalCheck;
  totalMs?: number;
  /** For fleet profiles: number of submissions behind the median. */
  fleetN?: number;
}
