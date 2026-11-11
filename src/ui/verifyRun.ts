import { deleteCachedModel, isModelCached, WebLLMEngine } from "../engine/webllm";
import { deleteCachedGguf, isGgufCached, WllamaEngine } from "../engine/wllama";
import { cpuBandwidthProbe, cpuThreads } from "../cpu/suite";
import { QUANTS } from "../model/quant";
import { cpuStreamMiBFor, wakeLock } from "./measureRun";
import { HIDDEN_MESSAGE, visibilityGuard } from "../bench/visibility";
import { runVerify, VerifyCancelled } from "../engine/protocol";
import type { EngineProgress, VerifiedRun } from "../engine/types";
import type { DeviceProfile } from "../bench/types";
import type { EngineBuild, ModelArch, QuantId } from "../model/types";
import { setState } from "../state/store";
import { engineName } from "../desktop/platform";

export interface VerifyParams {
  model: ModelArch;
  quant: QuantId;
  buckets: number[];
  genTokens: number;
  trials: number;
  contextWindow: number;
  profile: DeviceProfile;
  signal: AbortSignal;
  onProgress: (p: EngineProgress & { fraction: number }) => void;
}

export interface VerifyOutcome {
  runs: VerifiedRun[];
  error: string | null;
  cancelled: boolean;
}

/** Is this build's download already stored in the browser? GGUF files live in wllama's cache (OPFS), MLC builds in WebLLM's. */
export function isBuildCached(b: EngineBuild): Promise<boolean> {
  return b.url ? isGgufCached(b.url) : isModelCached(b.modelId);
}

export function deleteBuild(b: EngineBuild): Promise<void> {
  return b.url ? deleteCachedGguf(b.url) : deleteCachedModel(b.modelId);
}

/** Explain engine failures in plain terms; the raw message is shown underneath. */
export function explainEngineError(message: string): string {
  if (/shader-f16|f16/i.test(message) && /support|feature/i.test(message)) return "This GPU does not support f16 shaders; choose a q4f32_1 or q0f32 build.";
  if (/out of memory|OOM|allocation|Device lost|device was lost/i.test(message))
    return "The GPU ran out of memory or was reset. Try a smaller model or a shorter context window, and close other programs.";
  if (/network|fetch|Failed to fetch|NetworkError/i.test(message)) return "The model download failed. Check the connection and try again; partial downloads are resumed from the cache.";
  if (/QuotaExceeded|quota/i.test(message)) return `${engineName()} refused to store the model (storage quota). Free some space or delete other cached models.`;
  if (message === HIDDEN_MESSAGE) return "Nothing was saved: timings from a hidden window are not measurements of this device.";
  if (/RuntimeError|memory access out of bounds|Out of memory|Cannot allocate/i.test(message))
    return "The CPU engine ran out of memory. Try a smaller model or the 4-bit build, and close other programs.";
  return "The engine stopped with an error.";
}

/**
 * Runs the Verify protocol and stores the runs. An "in flight" marker is written first so that if
 * the tab is killed (typically out of memory on phones) the next page load can say what happened.
 */
export async function startVerify(p: VerifyParams): Promise<VerifyOutcome> {
  const build = p.model.engine[p.quant]!;
  const cpu = QUANTS[p.quant].backend === "cpu";
  const threads = cpuThreads();
  const fromCache = await isBuildCached(build);
  setState((s) => ({ ...s, inFlightRun: { modelId: p.model.id, quant: p.quant, startedAt: new Date().toISOString() } }));
  const engine = cpu ? new WllamaEngine(threads) : new WebLLMEngine();
  const probe = cpu ? (signal: AbortSignal) => cpuBandwidthProbe(signal, threads, cpuStreamMiBFor(p.profile.env)) : undefined;
  const onAbort = () => void engine.interrupt();
  p.signal.addEventListener("abort", onAbort);
  // Keep the screen on, and refuse results from a run that spent time in a background tab (throttled).
  const lock = await wakeLock();
  const guard = visibilityGuard();
  try {
    const runs = await runVerify(engine, { ...p, fromCache, probe });
    if (guard.wasHidden()) {
      setState((s) => ({ ...s, inFlightRun: null }));
      return { runs: [], error: HIDDEN_MESSAGE, cancelled: false };
    }
    setState((s) => ({ ...s, runs: [...runs, ...s.runs].slice(0, 200), inFlightRun: null }));
    return { runs, error: null, cancelled: false };
  } catch (e) {
    await engine.unload().catch(() => {});
    setState((s) => ({ ...s, inFlightRun: null }));
    if (e instanceof VerifyCancelled || p.signal.aborted) return { runs: [], error: null, cancelled: true };
    return { runs: [], error: String((e as Error)?.message ?? e), cancelled: false };
  } finally {
    p.signal.removeEventListener("abort", onAbort);
    guard.dispose();
    await lock?.release().catch(() => {});
  }
}
