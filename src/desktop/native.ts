/**
 * The desktop app's native side (Rust, src-tauri). These types mirror the Rust structs; every call
 * goes through Tauri's IPC and is only allowed if src-tauri/capabilities/default.json grants it.
 * On the website none of this exists, and `isDesktop()` is false.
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
  luid: string;
  dedicatedVideoMemory: number;
  sharedSystemMemory: number;
  integrated: boolean;
  software: boolean;
  vendor: string;
}

export interface HardwareInfo {
  os: string;
  cpu: {
    vendor: string;
    brand: string;
    physicalCores: number;
    logicalProcessors: number;
    coreClasses: CoreClass[];
    /** Efficiency class of each logical processor; the highest class is the performance cores. */
    logicalClasses: number[];
    caches: CacheInfo[];
    features: string[];
  };
  memory: { totalBytes: number; availableBytes: number };
  gpus: GpuAdapter[];
  notes: string[];
}

export interface MetricInfo {
  id: string;
  label: string;
  group: "cpu" | "core" | "memory" | "power" | "thermal" | "gpu" | "gpu-memory" | "gpu-sensor" | "disk" | "network" | "app";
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
  promptTokens: number;
  promptMs: number;
  evalTokens: number;
  evalMs: number;
  totalMs: number;
  decodeTps: number;
  prefillTps: number;
}

export interface ProfileResult {
  model: string;
  ollamaVersion: string | null;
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
  /** Saves an HTML report under Downloads\Roofline Lab; returns the path written. */
  reportSave: (name: string, html: string) => call<string>("report_save", { name, html }),
};
