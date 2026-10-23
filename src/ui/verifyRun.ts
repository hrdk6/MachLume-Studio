import { isModelCached, WebLLMEngine } from "../engine/webllm";
import { runVerify, VerifyCancelled } from "../engine/protocol";
import type { EngineProgress, VerifiedRun } from "../engine/types";
import type { DeviceProfile } from "../bench/types";
import type { ModelArch, QuantId } from "../model/types";
import { setState } from "../state/store";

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

/** Explain engine failures in plain terms; the raw message is shown underneath. */
export function explainEngineError(message: string): string {
  if (/shader-f16|f16/i.test(message) && /support|feature/i.test(message)) return "This GPU does not support f16 shaders; choose a q4f32_1 or q0f32 build.";
  if (/out of memory|OOM|allocation|Device lost|device was lost/i.test(message))
    return "The GPU ran out of memory or was reset. Try a smaller model or a shorter context window, and close other tabs.";
  if (/network|fetch|Failed to fetch|NetworkError/i.test(message)) return "The model download failed. Check the connection and try again; partial downloads are resumed from the cache.";
  if (/QuotaExceeded|quota/i.test(message)) return "The browser refused to store the model (storage quota). Free some space or delete other cached models.";
  return "The engine stopped with an error.";
}

/**
 * Runs the Verify protocol and stores the runs. An "in flight" marker is written first so that if
 * the tab is killed (typically out of memory on phones) the next page load can say what happened.
 */
export async function startVerify(p: VerifyParams): Promise<VerifyOutcome> {
  const build = p.model.engine[p.quant]!;
  const fromCache = await isModelCached(build.modelId);
  setState((s) => ({ ...s, inFlightRun: { modelId: p.model.id, quant: p.quant, startedAt: new Date().toISOString() } }));
  const engine = new WebLLMEngine();
  const onAbort = () => void engine.interrupt();
  p.signal.addEventListener("abort", onAbort);
  try {
    const runs = await runVerify(engine, { ...p, fromCache });
    setState((s) => ({ ...s, runs: [...runs, ...s.runs].slice(0, 200), inFlightRun: null }));
    return { runs, error: null, cancelled: false };
  } catch (e) {
    await engine.unload().catch(() => {});
    setState((s) => ({ ...s, inFlightRun: null }));
    if (e instanceof VerifyCancelled || p.signal.aborted) return { runs: [], error: null, cancelled: true };
    return { runs: [], error: String((e as Error)?.message ?? e), cancelled: false };
  } finally {
    p.signal.removeEventListener("abort", onAbort);
  }
}
