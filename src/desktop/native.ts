/**
 * The desktop app's native side (Rust, src-tauri). These types mirror the Rust structs; every call
 * goes through Tauri's IPC and is only allowed if src-tauri/capabilities/default.json grants it.
 * Outside the app's window (the end-to-end tests, a plain browser) none of this exists, and `isDesktop()` is false.
 */
import type { Channel } from "@tauri-apps/api/core";
import type { BenchResult, Stat } from "../bench/types";

export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export interface CoreClass {
  efficiencyClass: number;
  cores: number;
  logicalProcessors: number;
}

export interface CacheInfo {
  level: number;
  kind: "data" | "instruction" | "unified";
  sizeBytes: number;
  count: number;
}

export interface GpuAdapter {
  name: string;
  vendorId: number;
  deviceId: number;
  /**
   * The adapter's key in metric ids ("gpu.<key>.util"): its LUID on Windows ("luid_0x..._0x..."), its PCI
   * address on Linux ("pci_0000_00_02_0" for 0000:00:02.0). Opaque except for display (vendors.ts `adapterKeyLabel`).
   */
  luid: string;
  dedicatedVideoMemory: number;
  sharedSystemMemory: number;
  integrated: boolean;
  /** Windows' software rasterizer, or on Linux an adapter that only drives a display. */
  software: boolean;
  vendor: string;
  /** The kernel driver that runs it on Linux ("i915", "xe", "amdgpu", "nvidia"); null on Windows. */
  driver: string | null;
}

/** A vendor's published peak for the processor's own NPU (hardware/npu_specs.rs). */
export interface PublishedPeak {
  tops: number;
  precision: string;
  processor: string;
  source: string;
  checked: string;
}

/** An NPU or other compute-only accelerator: from DXCore and Plug and Play on Windows (hardware/npu.rs), from PCI and /sys/class/accel on Linux. */
export interface NpuInfo {
  name: string;
  vendor: string;
  vendorId: number;
  deviceId: number;
  subsystem: string | null;
  revision: number | null;
  kind: "npu" | "accelerator";
  generation: string | null;
  instanceId: string | null;
  hardwareIds: string[];
  luid: string | null;
  driver: { provider: string | null; version: string | null; date: string | null; inf: string | null; service: string | null };
  status: "working" | "no-driver" | "disabled" | "problem" | "unknown";
  statusDetail: string;
  problemCode: number | null;
  dedicatedMemoryBytes: number | null;
  sharedMemoryBytes: number | null;
  identifiedBy: string[];
  dxAttributes: string[];
  publishedPeak: PublishedPeak | null;
}

export interface HardwareInfo {
  os: string;
  /** Which OS this is, for wording and for what the UI offers (desktop/platform.ts). Absent from older native builds. */
  platform?: "windows" | "linux" | "macos" | (string & {});
  cpu: {
    vendor: string;
    brand: string;
    physicalCores: number;
    logicalProcessors: number;
    coreClasses: CoreClass[];
    /** Efficiency class of each logical processor, in the order of `logicalIds`; the highest class is the performance cores. */
    logicalClasses: number[];
    /** Each logical processor as the OS names it: "group,number" on Windows (a CPU with more than 64 spans several processor groups), the CPU number on Linux. */
    logicalIds?: string[];
    caches: CacheInfo[];
    features: string[];
    /**
     * The thread count llama.cpp picks by itself here, which Ollama runs with unless num_thread is set:
     * half the logical processors on Windows, one per physical core (per performance core on a hybrid
     * Intel CPU) on Linux. Absent or 0 from older versions (models.ts `llamaDefaultThreads`).
     */
    defaultThreads?: number;
  };
  memory: { totalBytes: number; availableBytes: number };
  gpus: GpuAdapter[];
  npus: NpuInfo[];
  /** No NPU found, but the processor's vendor lists one for this processor. */
  npuExpected: PublishedPeak | null;
  notes: string[];
}

export interface MetricInfo {
  id: string;
  label: string;
  group: "cpu" | "core" | "memory" | "power" | "thermal" | "gpu" | "gpu-memory" | "gpu-sensor" | "npu" | "npu-memory" | "disk" | "network" | "app";
  unit: string;
  source: string;
  note: string | null;
}

export interface UnavailableMetric {
  label: string;
  group: string;
  source: string;
  reason: string;
}

export interface Catalog {
  metrics: MetricInfo[];
  unavailable: UnavailableMetric[];
  intervalMs: number;
  /** Collection is paused (from the Live monitor). Absent from catalogues saved by 0.3.0 and earlier. */
  paused?: boolean;
  /** Sources that stopped after an internal error; their metrics read as missing from then on. Absent from catalogues saved by 0.3.0 and earlier. */
  errors?: string[];
}

export interface Sample {
  seq: number;
  /** Milliseconds since the collector started (monotonic, shared with workload events). */
  tMs: number;
  wallMs: number;
  values: (number | null)[];
  collectorUs: number;
}

export interface OllamaModel {
  name: string;
  sizeBytes: number;
  family: string;
  parameterSize: string;
  quantization: string;
}

export interface LoadedModel {
  name: string;
  sizeBytes: number;
  sizeVramBytes: number;
}

export interface OllamaStatus {
  running: boolean;
  version: string | null;
  models: OllamaModel[];
  loaded: LoadedModel[];
  error: string | null;
}

export interface ModelFacts {
  name: string;
  architecture: string;
  parameterCount: number;
  quantization: string;
  layers: number;
  dModel: number;
  heads: number;
  kvHeads: number;
  headDim: number;
  dFfn: number;
  vocab: number;
  maxContext: number;
  opBytes: { attn: number; ffn: number; head: number; embed: number };
  /** Weight counts per op class and summed attention widths, from the tensor table (absent in older sessions). */
  opParams?: { attn: number; ffn: number; head: number; embed: number };
  attnDims?: { q: number; kv: number };
  tensorBytes: number;
  bytesByType: Record<string, number>;
  headType: string;
  headTied: boolean;
  layerTypes: string[];
  unknownTypes: string[];
  qkvBias: boolean;
  qkNorm: boolean;
  normsPerLayer: number;
  /** Mixture of experts (0 when the model is dense). */
  experts: number;
  expertsUsed: number;
  expertFfn: number;
  /** sha256 of the GGUF blob, to match Ollama's log. */
  blob: string | null;
}

/** llama.cpp's configuration for the latest model load, from Ollama's server log. */
export interface EngineConfig {
  fromThisRun: boolean;
  modelBlob: string | null;
  cpuBackend: string | null;
  threads: number | null;
  threadsBatch: number | null;
  hardwareThreads: number | null;
  features: string[];
  repackMib: number | null;
  cpuBufferMib: number | null;
  gpuLayers: string | null;
  nCtx: number | null;
  nBatch: number | null;
  nUbatch: number | null;
  flashAttn: string | null;
  igpuDropped: string | null;
}

export interface ProfileRequest {
  model: string;
  prompt: string;
  numPredict: number;
  numCtx?: number;
  baselineS?: number;
  unloadAfter?: boolean;
  unloadBefore?: boolean;
  /** llama.cpp threads for this run; Ollama's default when absent. */
  numThread?: number;
}

export type ProfileEvent =
  | { kind: "started"; tMs: number }
  | { kind: "firstToken"; tMs: number }
  | { kind: "tokens"; tMs: number; count: number }
  | { kind: "done"; tMs: number };

export interface Phase {
  name: "baseline" | "load" | "prefill" | "decode" | "tail";
  startMs: number;
  endMs: number;
  source: string;
}

export interface EngineTimings {
  loadMs: number;
  /** Every prompt token, including those Ollama reused from its cache. */
  promptTokens: number;
  /**
   * Prompt tokens Ollama reused from its cache instead of evaluating; `promptMs` times only the others
   * and `prefillTps` leaves them out. Null from Ollama versions that do not report it, absent in older
   * sessions.
   */
  promptCached?: number | null;
  promptMs: number;
  evalTokens: number;
  evalMs: number;
  totalMs: number;
  decodeTps: number;
  prefillTps: number;
}

/** NPU engine time during a profiled run, from DXCore's counters on Windows and the NPU driver's on Linux (workload.rs). */
export interface NpuActivity {
  name: string;
  luid: string;
  busyMs: number | null;
  ollamaBusyMs: number | null;
  ollamaProcesses: number;
  windowMs: number;
}

export interface ProfileResult {
  model: string;
  ollamaVersion: string | null;
  /** The tag put before the prompt so Ollama cannot reuse a cached copy of it; absent in older sessions. */
  promptTag?: string;
  requestMs: number;
  firstTokenMs: number | null;
  doneMs: number;
  engine: EngineTimings;
  phases: Phase[];
  loaded: LoadedModel[];
  outputChars: number;
  catalog: Catalog;
  samples: Sample[];
  /** Absent in sessions recorded before Ollama's log was read. */
  engineConfig?: EngineConfig | null;
  /** Why Ollama's log (llama.cpp's configuration) could not be read, when it could not. Absent in older sessions. */
  engineConfigNote?: string | null;
  /** Absent in sessions recorded before NPU support. */
  npu?: NpuActivity[];
}

export interface NativeBenchRequest {
  threads?: number;
  reps?: number;
  streamMib?: number;
  windowMs?: number;
  /** Run only these benchmarks (result ids). */
  only?: string[];
}

export type NativeBenchEvent = { kind: "progress"; fraction: number; label: string } | { kind: "result"; result: BenchResult };

export interface NativeBenchOutput {
  results: (BenchResult & { stat?: Stat })[];
  checks: { name: string; ok: boolean; maxRelErr: number }[];
  thermal: { start: number; end: number; dropPct: number; warning: boolean } | null;
  threads: number;
  kernelPath: string;
  isa: string[];
  streamBytes: number;
  totalMs: number;
  cancelled: boolean;
}

export interface RuntimeCheck {
  id: "directml" | "level-zero" | "openvino" | "vendor";
  label: string;
  status: "ready" | "unavailable" | "not-installed" | "not-supported";
  detail: string;
  facts: { label: string; value: string }[];
}

export interface NpuRuntimes {
  name: string;
  luid: string | null;
  checks: RuntimeCheck[];
  openvino: {
    version: string;
    dir: string;
    deviceName: string;
    architecture: string;
    /** OpenVINO's theoretical peak per precision, GOPS. */
    gops: [string, number][];
    driverVersion: string;
    luid: string | null;
    memoryBytes: number | null;
  } | null;
  tookMs: number;
}

export interface NpuResult {
  id: string;
  label: string;
  kind: "compute" | "memory" | "model";
  status: "ok" | "failed";
  error: string | null;
  executedOn: string | null;
  compiler: "driver" | "plugin" | null;
  compileMs: number | null;
  firstMs: number | null;
  latency: Stat | null;
  inferences: number;
  ops: number;
  weightBytes: number;
  gops: number | null;
  weightGbs: number | null;
  npuBusyMs: number | null;
  ownBusyMs: number | null;
  busyShare: number | null;
  deviceGops: number | null;
  maxRelErr: number | null;
  checkOk: boolean;
}

export interface NpuBenchOutput {
  results: NpuResult[];
  npu: NpuRuntimes;
  compilerNote: string | null;
  verified: boolean;
  startedWallMs: number;
  totalMs: number;
  cancelled: boolean;
}

export type NpuBenchEvent = { kind: "progress"; fraction: number; label: string } | { kind: "result"; result: NpuResult };

export interface SessionMeta {
  id: string;
  createdMs: number;
  label: string;
  model: string;
  bytes: number;
}

async function core() {
  return import("@tauri-apps/api/core");
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await core();
  return invoke<T>(cmd, args);
}

export const native = {
  hardwareInfo: () => call<HardwareInfo>("hardware_info"),
  telemetryCatalog: () => call<Catalog>("telemetry_catalog"),
  telemetryHistory: (seconds: number) => call<Sample[]>("telemetry_history", { seconds }),
  telemetrySetInterval: (ms: number) => call<number>("telemetry_set_interval", { ms }),
  telemetryPause: (paused: boolean) => call<void>("telemetry_pause", { paused }),
  async telemetrySubscribe(onSample: (s: Sample) => void): Promise<Channel<Sample>> {
    const { Channel, invoke } = await core();
    const ch = new Channel<Sample>();
    ch.onmessage = onSample;
    await invoke("telemetry_subscribe", { onSample: ch });
    return ch;
  },
  sessionSave: (session: object) => call<SessionMeta>("session_save", { session }),
  sessionsList: () => call<SessionMeta[]>("sessions_list"),
  sessionLoad: <T>(id: string) => call<T>("session_load", { id }),
  sessionDelete: (id: string) => call<void>("session_delete", { id }),
  ollamaStatus: () => call<OllamaStatus>("ollama_status"),
  ollamaModel: (name: string) => call<ModelFacts>("ollama_model", { name }),
  async profileOllama(request: ProfileRequest, onEvent: (e: ProfileEvent) => void): Promise<ProfileResult> {
    const { Channel, invoke } = await core();
    const ch = new Channel<ProfileEvent>();
    ch.onmessage = onEvent;
    return invoke<ProfileResult>("profile_ollama", { request, onEvent: ch });
  },
  async benchCpu(request: NativeBenchRequest, onEvent: (e: NativeBenchEvent) => void): Promise<NativeBenchOutput> {
    const { Channel, invoke } = await core();
    const ch = new Channel<NativeBenchEvent>();
    ch.onmessage = onEvent;
    return invoke<NativeBenchOutput>("bench_cpu", { request, onEvent: ch });
  },
  benchCancel: () => call<void>("bench_cancel"),
  /** What can run work on the NPU, tested now (loads OpenVINO the first time). */
  npuRuntimes: (luid?: string) => call<NpuRuntimes>("npu_runtimes", { luid: luid ?? null }),
  async benchNpu(request: { only?: string[]; seconds?: number }, onEvent: (e: NpuBenchEvent) => void): Promise<NpuBenchOutput> {
    const { Channel, invoke } = await core();
    const ch = new Channel<NpuBenchEvent>();
    ch.onmessage = onEvent;
    return invoke<NpuBenchOutput>("bench_npu", { request, onEvent: ch });
  },
  /** Saves an HTML report under the Downloads folder's MachLume Studio folder; returns the path written. */
  reportSave: (name: string, html: string) => call<string>("report_save", { name, html }),
  /** Starts the app again, after an update was installed in place (the AppImage on Linux). */
  restartApp: () => call<void>("restart_app"),
};
