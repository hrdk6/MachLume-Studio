import type { Capabilities } from "../bench/capabilities";
import { BenchError } from "../bench/gpu";
import { runSuite, type SuiteOptions, type SuiteOutput } from "../bench/suite";
import type { DeviceProfile, EnvSummary, Stat } from "../bench/types";
import { newId, saveProfile } from "../state/store";

export function profileLabel(env: EnvSummary): string {
  const gpu = [env.gpuVendor, env.gpuArchitecture].filter(Boolean).join(" ") || "Unknown GPU";
  return `${gpu} (${env.os}, ${env.browser}${env.browserMajor ? ` ${env.browserMajor}` : ""})`;
}

/** Keep the screen on during a run: phones throttle or suspend background tabs. */
async function wakeLock(): Promise<{ release: () => Promise<void> } | null> {
  try {
    const wl = (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock;
    return wl ? await wl.request("screen") : null;
  } catch {
    return null;
  }
}

export interface MeasureOutcome {
  output: SuiteOutput | null;
  profile: DeviceProfile | null;
  error: { kind: BenchError["kind"]; message: string } | null;
}

export function streamMiBFor(env: EnvSummary): number {
  // 256 MiB is >= 4x the system-level caches of current phones; desktops get 512 MiB because
  // some desktop GPUs have 64-128 MB last-level caches.
  return env.mobile ? 256 : 512;
}

export async function runMeasurement(caps: Capabilities, opts: Omit<SuiteOptions, "streamMiB">): Promise<MeasureOutcome> {
  if (caps.gpu.kind !== "ok") return { output: null, profile: null, error: { kind: "unsupported", message: caps.gpu.reason } };
  const lock = await wakeLock();
  try {
    // An adapter can create only one device ("consumed" afterwards), so every run asks for a fresh one.
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return { output: null, profile: null, error: { kind: "unsupported", message: "No GPU adapter was returned for this run." } };
    const output = await runSuite(adapter, { ...opts, streamMiB: streamMiBFor(caps.env) });
    let profile: DeviceProfile | null = null;
    if (output.ceilings) {
      const stats: DeviceProfile["stats"] = {};
      const map: Record<string, keyof DeviceProfile["ceilings"]> = {
        "fma-f32": "peakF32",
        "fma-f16": "peakF16",
        read: "bwRead",
        copy: "bwCopy",
        "gemv-f32": "bwGemvF32",
        "gemv-f16": "bwGemvF16",
        "gemv-q4": "bwGemvQ4",
        dispatch: "dispatchUs",
        sync: "syncUs",
        "sync-worker": "syncWorkerUs",
      };
      for (const r of output.results) {
        if (r.status !== "ok" || !r.stat) continue;
        const key = map[r.id];
        if (key) stats[key] = r.stat;
      }
      const bestGemm = (p: string): Stat | undefined =>
        output.results.filter((r) => r.id.startsWith(`gemm-${p}-`) && r.status === "ok").sort((a, b) => b.stat!.median - a.stat!.median)[0]?.stat;
      stats.gemmF32 = bestGemm("f32");
      const g16 = bestGemm("f16");
      if (g16) stats.gemmF16 = g16;
      profile = {
        id: newId(),
        createdAt: new Date().toISOString(),
        source: "measured",
        label: profileLabel(caps.env),
        env: caps.env,
        ceilings: output.ceilings,
        stats,
        results: output.results,
        timing: output.timing,
        thermal: output.thermal ?? undefined,
        totalMs: output.totalMs,
      };
      saveProfile(profile);
    }
    return { output, profile, error: null };
  } catch (e) {
    const err = e instanceof BenchError ? e : new BenchError(String((e as Error)?.message ?? e), "internal");
    return { output: null, profile: null, error: { kind: err.kind, message: err.message } };
  } finally {
    await lock?.release().catch(() => {});
  }
}
