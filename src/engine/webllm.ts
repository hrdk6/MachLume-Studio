import type { ChatCompletion, MLCEngineInterface } from "@mlc-ai/web-llm";
import type { EngineProgress, GenerateRequest, GpuCounts, InferenceEngine, RawKernelProfile, Trial } from "./types";

/** WebLLM is ~6 MB of JS: imported only when Verify actually runs. */
async function webllm() {
  return import("@mlc-ai/web-llm");
}

let backend: Promise<"cache" | "indexeddb"> | null = null;

/**
 * Where weights are cached. WebLLM defaults to the Cache API, which some browsers and profiles
 * refuse (private modes, locked-down or headless profiles: "Failed to execute 'open' on
 * 'CacheStorage'"). Probe it once and fall back to IndexedDB.
 */
export function cacheBackend(): Promise<"cache" | "indexeddb"> {
  if (!backend)
    backend = (async () => {
      try {
        const probe = (async () => {
          await caches.open("machlume-studio-probe");
          await caches.delete("machlume-studio-probe");
        })();
        await Promise.race([probe, new Promise((_, reject) => setTimeout(() => reject(new Error("Cache API timed out")), 3000))]);
        return "cache" as const;
      } catch {
        return "indexeddb" as const;
      }
    })();
  return backend;
}

async function appConfig() {
  const w = await webllm();
  return { ...w.prebuiltAppConfig, cacheBackend: await cacheBackend() };
}

export async function isModelCached(modelId: string): Promise<boolean> {
  try {
    const w = await webllm();
    return await w.hasModelInCache(modelId, await appConfig());
  } catch {
    return false;
  }
}

export async function deleteCachedModel(modelId: string): Promise<void> {
  const w = await webllm();
  await w.deleteModelAllInfoInCache(modelId, await appConfig());
}

/**
 * Adapter for WebLLM (MLC) in a dedicated worker. Trials use the engine's own counters
 * (usage.extra) for TTFT and decode speed, and the worker's WebGPU call counts.
 */
export class WebLLMEngine implements InferenceEngine {
  readonly name = "WebLLM 0.2.86";
  readonly countsCalls = true;
  private worker: Worker | null = null;
  private engine: MLCEngineInterface | null = null;
  private port: MessagePort | null = null;

  private async ask<T>(op: string): Promise<T | null> {
    const port = this.port;
    if (!port) return null;
    return new Promise((resolve) => {
      port.onmessage = (ev) => resolve(ev.data as T);
      port.postMessage({ op });
    });
  }

  private counts(op: "get" | "reset"): Promise<GpuCounts | null> {
    return this.ask<GpuCounts>(op);
  }

  /** One generation with per-kernel GPU timestamps; null when the device has no timestamp-query. */
  async profile(req: GenerateRequest): Promise<RawKernelProfile | null> {
    await this.ask("profile-start");
    try {
      await this.generate(req);
    } finally {
      // always switch profiling off, even if the generation failed
    }
    const p = await this.ask<RawKernelProfile>("profile-stop");
    return p?.available ? p : null;
  }

  async load(engineModelId: string, contextWindow: number, onProgress: (p: EngineProgress) => void): Promise<{ loadS: number }> {
    const w = await webllm();
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.worker.postMessage({ kind: "roofline-counter-port" }, [channel.port2]);
    const t0 = performance.now();
    this.engine = await w.CreateWebWorkerMLCEngine(
      this.worker,
      engineModelId,
      {
        appConfig: await appConfig(),
        initProgressCallback: (r) => {
          const fetching = /fetch|download|loading model from cache/i.test(r.text) && r.progress < 1;
          onProgress({ phase: fetching ? "download" : "load", progress: r.progress, text: r.text });
        },
      },
      { context_window_size: contextWindow },
    );
    return { loadS: (performance.now() - t0) / 1e3 };
  }

  /**
   * One greedy generation of exactly `maxTokens` tokens (ignore_eos), with penalties neutral so the
   * sampler does no extra work. The chat is reset first so no KV prefix is reused between trials.
   */
  async generate(req: GenerateRequest): Promise<Trial> {
    if (!this.engine) throw new Error("Engine not loaded");
    await this.engine.resetChat();
    await this.counts("reset");
    const reply = (await this.engine.chat.completions.create({
      messages: [{ role: "user", content: req.prompt }],
      temperature: 0,
      top_p: 1,
      max_tokens: req.maxTokens,
      ignore_eos: true,
      frequency_penalty: 0,
      presence_penalty: 0,
      repetition_penalty: 1,
      stream: false,
    })) as ChatCompletion;
    const c = await this.counts("get");
    const u = reply.usage!;
    return {
      promptTokens: u.prompt_tokens,
      completionTokens: u.completion_tokens,
      ttftS: u.extra.time_to_first_token_s,
      decodeTps: u.extra.decode_tokens_per_s,
      tpotS: u.extra.time_per_output_token_s,
      e2eS: u.extra.e2e_latency_s,
      gpu: c ?? undefined,
    };
  }

  async interrupt(): Promise<void> {
    this.engine?.interruptGenerate();
  }

  async unload(): Promise<void> {
    try {
      await this.engine?.unload();
    } finally {
      this.worker?.terminate();
      this.worker = null;
      this.engine = null;
      this.port?.close();
      this.port = null;
    }
  }
}
