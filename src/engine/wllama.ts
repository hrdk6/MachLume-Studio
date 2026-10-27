import type { Wllama } from "@wllama/wllama/esm/index.js";
import type { EngineProgress, GenerateRequest, InferenceEngine, Trial } from "./types";

/** llama.cpp's own timers, as returned by its server API (tools/server, "timings"). */
interface Timings {
  cache_n: number;
  prompt_n: number;
  prompt_ms: number;
  predicted_n: number;
  predicted_ms: number;
}

export const WLLAMA_VERSION = "3.8.1";

/** wllama is ~9 MB of WebAssembly plus glue: imported only when CPU Verify actually runs. */
async function lib() {
  const [mod, assets] = await Promise.all([import("@wllama/wllama/esm/index.js"), import("./wllamaAssets")]);
  return { ...mod, ...assets };
}

/** Whether wllama will fall back to its slower compat build here (no JSPI or no Memory64; Firefox is excluded by wllama). */
export function wllamaNeedsCompat(): boolean {
  const jspi = Boolean((WebAssembly as unknown as { Suspending?: unknown }).Suspending);
  let mem64 = false;
  try {
    mem64 = new WebAssembly.Memory({ address: "i64", initial: 1n } as unknown as WebAssembly.MemoryDescriptor) instanceof WebAssembly.Memory;
  } catch {
    mem64 = false;
  }
  return (!jspi || !mem64) && !/Firefox\//.test(navigator.userAgent);
}

/** Whether the origin-private file system (wllama's model cache) actually works here, not just exists. */
async function privateStorageUsable(): Promise<boolean> {
  try {
    const dir = await navigator.storage.getDirectory();
    const h = await dir.getFileHandle("machlume-studio-probe", { create: true });
    await dir.removeEntry(h.name);
    return true;
  } catch {
    return false;
  }
}

/** A storage backend that stores nothing, for loading a model downloaded into memory. */
const NO_STORAGE = {
  isSupported: () => true,
  read: async () => null,
  write: async () => {
    throw new Error("No persistent storage in this browser.");
  },
  getSize: async () => -1,
  list: async () => [],
  delete: async () => {},
};

/** Download a file into memory, reporting progress (used when the model cannot be cached). */
async function downloadBlob(url: string, onProgress: (loaded: number, total: number) => void): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length") ?? 0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return new Blob(parts as BlobPart[]);
}

let cacheInstance: Promise<Wllama> | null = null;

/** A Wllama instance used only for cache bookkeeping (list / delete); it never loads a model. */
async function cacheOnly(): Promise<Wllama> {
  if (!cacheInstance)
    cacheInstance = lib().then((w) => {
      const inst = new w.Wllama(w.WLLAMA_PATHS, { suppressNativeLog: true, logger: quietLogger });
      return inst;
    });
  return cacheInstance;
}

const quietLogger = { debug: () => {}, log: () => {}, info: () => {}, warn: () => {}, error: (...a: unknown[]) => console.error(...a) };

export async function isGgufCached(url: string): Promise<boolean> {
  try {
    const w = await cacheOnly();
    const name = await w.cacheManager.getNameFromURL(url);
    return (await w.cacheManager.getSize(name)) > 0;
  } catch {
    return false;
  }
}

export async function deleteCachedGguf(url: string): Promise<void> {
  const w = await cacheOnly();
  await w.cacheManager.delete(url);
}

/**
 * Adapter for llama.cpp compiled to WebAssembly (wllama), CPU only. Trials use llama.cpp's own
 * timers: TTFT = prompt evaluation time (until the first token is sampled), decode speed =
 * (generated tokens − 1) / generation time, the same definition as the WebGPU engine's counters.
 */
export class WllamaEngine implements InferenceEngine {
  readonly name: string;
  private w: Wllama | null = null;
  private abort: AbortController | null = null;

  constructor(private readonly threads: number) {
    this.name = `wllama ${WLLAMA_VERSION} (llama.cpp, CPU, ${threads} thread${threads === 1 ? "" : "s"}${wllamaNeedsCompat() ? ", compat build" : ""})`;
  }

  async load(url: string, contextWindow: number, onProgress: (p: EngineProgress) => void): Promise<{ loadS: number }> {
    const w = await lib();
    const t0 = performance.now();
    const params = { n_ctx: contextWindow, n_threads: this.threads, n_gpu_layers: 0 /* CPU only: never initialise WebGPU */, n_parallel: 1 };
    const progress = (loaded: number, total: number) =>
      onProgress({ phase: "download", progress: total ? loaded / total : 0, text: `Downloading the model: ${Math.round((loaded / Math.max(1, total)) * 100)}%` });
    if (await privateStorageUsable()) {
      this.w = new w.Wllama(w.WLLAMA_PATHS, { suppressNativeLog: true, logger: quietLogger, parallelDownloads: 3 });
      this.w.setCompat(w.WLLAMA_COMPAT);
      await this.w.loadModelFromUrl(url, { ...params, progressCallback: ({ loaded, total }: { loaded: number; total: number }) => progress(loaded, total) });
    } else {
      // No usable private file storage (some private modes and embedded browsers): download into
      // memory instead. Nothing is cached, so the next run downloads again.
      const blob = await downloadBlob(url, progress);
      this.w = new w.Wllama(w.WLLAMA_PATHS, { suppressNativeLog: true, logger: quietLogger, cacheManager: new w.CacheManager([NO_STORAGE]) });
      this.w.setCompat(w.WLLAMA_COMPAT);
      await this.w.loadModel([blob], params);
    }
    onProgress({ phase: "load", progress: 1, text: "Model loaded" });
    return { loadS: (performance.now() - t0) / 1e3 };
  }

  /**
   * One greedy generation of exactly `maxTokens` tokens (ignore_eos), penalties neutral, with
   * cache_prompt off so no KV prefix from an earlier trial is reused.
   */
  async generate(req: GenerateRequest): Promise<Trial> {
    if (!this.w) throw new Error("Engine not loaded");
    this.abort = new AbortController();
    const t0 = performance.now();
    const res = (await this.w.createChatCompletion({
      messages: [{ role: "user", content: req.prompt }],
      max_tokens: req.maxTokens,
      temperature: 0,
      top_k: 1,
      top_p: 1,
      penalty_repeat: 1,
      penalty_freq: 0,
      penalty_present: 0,
      ignore_eos: true,
      cache_prompt: false,
      abortSignal: this.abort.signal,
    })) as unknown as { usage?: { prompt_tokens: number; completion_tokens: number }; timings?: Timings };
    const e2eS = (performance.now() - t0) / 1e3;
    const t = res.timings;
    if (!t) throw new Error("The CPU engine returned no timings.");
    if (t.cache_n > 0) throw new Error(`The CPU engine reused ${t.cache_n} cached prompt tokens; the trial would not measure a full prefill.`);
    const n = t.predicted_n || res.usage?.completion_tokens || req.maxTokens;
    const decodeTps = n > 1 ? (n - 1) / (t.predicted_ms / 1e3) : 0;
    return {
      promptTokens: t.prompt_n || res.usage?.prompt_tokens || 0,
      completionTokens: n,
      ttftS: t.prompt_ms / 1e3,
      decodeTps,
      tpotS: decodeTps > 0 ? 1 / decodeTps : 0,
      e2eS,
    };
  }

  async interrupt(): Promise<void> {
    this.abort?.abort();
  }

  async unload(): Promise<void> {
    try {
      await this.w?.exit();
    } finally {
      this.w = null;
    }
  }
}
