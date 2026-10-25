import type { Capabilities } from "../bench/capabilities";
import { BenchError } from "../bench/gpu";
import { runSuite, type SuiteOptions, type SuiteOutput } from "../bench/suite";
import type { Backend, CeilingKey, DeviceProfile, EnvSummary, Stat } from "../bench/types";
import { cpuSimdSupported, cpuThreads, runCpuSuite } from "../cpu/suite";
import { isDesktop } from "../desktop/native";
import { NATIVE_STATS, runNativeSuite } from "../desktop/nativeBench";
import { newId, saveProfile } from "../state/store";
import { holdStill } from "./particles/engine";

/** What the Measure screen can measure: the GPU, the CPU through WebAssembly, or (desktop app) the CPU natively. */
export type MeasureTarget = Backend | "native";

export function profileLabel(env: EnvSummary, backend: Backend = "webgpu", threads?: number): string {
  const where = `${env.os}, ${env.browser}${env.browserMajor ? ` ${env.browserMajor}` : ""}`;
  if (backend === "cpu") return `CPU, ${threads ?? 1} thread${threads === 1 ? "" : "s"} (${where})`;
  const gpu = [env.gpuVendor, env.gpuArchitecture].filter(Boolean).join(" ") || "Unknown GPU";
  return `${gpu} (${where})`;
}

/** Keep the screen on during a run: phones throttle or suspend background tabs. */
export async function wakeLock(): Promise<{ release: () => Promise<void> } | null> {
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

/** CPU caches are smaller than GPU ones; 128 MiB on phones keeps memory use low on 3-4 GB devices. */
export function cpuStreamMiBFor(env: EnvSummary): number {
  return env.mobile ? 128 : 512;
}

/** Which backend a device can measure: WebGPU when an adapter exists, otherwise the CPU. */
export function availableBackends(caps: Capabilities): { webgpu: boolean; cpu: boolean; native: boolean } {
  return { webgpu: caps.gpu.kind === "ok", cpu: cpuSimdSupported(), native: isDesktop() };
}

const GPU_STATS: Record<string, CeilingKey> = {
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

const CPU_STATS: Record<string, CeilingKey> = {
  "cpu-fma-f32": "peakF32",
  "cpu-dot-f32": "gemmF32",
  "cpu-dot-q8": "dotQ8",
  "cpu-dot-q4": "dotQ4",
  "cpu-read": "bwRead",
  "cpu-gemv-f32": "bwGemvF32",
  "cpu-gemv-q8": "bwGemvQ8",
  "cpu-gemv-q4": "bwGemvQ4",
};

/** The desktop app's native CPU suite, saved as a CPU profile marked as native. */
async function runNative(caps: Capabilities, opts: Omit<SuiteOptions, "streamMiB">, threads: number | undefined, cpuName: string): Promise<MeasureOutcome> {
  try {
    const output = await runNativeSuite({ reps: opts.reps, threads, signal: opts.signal, onProgress: opts.onProgress });
    let profile: DeviceProfile | null = null;
    if (output.ceilings) {
      const stats: DeviceProfile["stats"] = {};
      for (const r of output.results) if (r.status === "ok" && r.stat && NATIVE_STATS[r.id]) stats[NATIVE_STATS[r.id]!] = r.stat;
      profile = {
        id: newId(),
        createdAt: new Date().toISOString(),
        source: "measured",
        backend: "cpu",
        cpuEngine: "native",
        label: `CPU native, ${output.threads} threads (${cpuName || "this PC"}, ${output.kernelPath})`,
        env: caps.env,
        ceilings: output.ceilings,
        stats,
        results: output.results,
        timing: "wall-clock",
        thermal: output.thermal ?? undefined,
        totalMs: output.totalMs,
      };
      saveProfile(profile);
    }
    return { output, profile, error: null };
  } catch (e) {
    return { output: null, profile: null, error: { kind: "internal", message: String((e as Error)?.message ?? e) } };
  }
}

export async function runMeasurement(
  caps: Capabilities,
  opts: Omit<SuiteOptions, "streamMiB">,
  target: MeasureTarget = "webgpu",
  native?: { threads?: number; cpuName: string },
): Promise<MeasureOutcome> {
  // Nothing animates while the device is measured, so drawing never competes with the benchmarks.
  const release = holdStill();
  try {
    return await measure(caps, opts, target, native);
  } finally {
    release();
  }
}

async function measure(caps: Capabilities, opts: Omit<SuiteOptions, "streamMiB">, target: MeasureTarget, native?: { threads?: number; cpuName: string }): Promise<MeasureOutcome> {
  if (target === "native") return runNative(caps, opts, native?.threads, native?.cpuName ?? "");
  const backend: Backend = target;
  if (backend === "webgpu" && caps.gpu.kind !== "ok") return { output: null, profile: null, error: { kind: "unsupported", message: caps.gpu.reason } };
  if (backend === "cpu" && !cpuSimdSupported())
    return { output: null, profile: null, error: { kind: "unsupported", message: "This browser does not support WebAssembly SIMD, which the CPU benchmarks need." } };
  const lock = await wakeLock();
  try {
    let output: SuiteOutput;
    let threads: number | undefined;
    if (backend === "cpu") {
      threads = cpuThreads();
      output = await runCpuSuite({ ...opts, threads, streamMiB: cpuStreamMiBFor(caps.env) });
    } else {
      // An adapter can create only one device ("consumed" afterwards), so every run asks for a fresh one.
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) return { output: null, profile: null, error: { kind: "unsupported", message: "No GPU adapter was returned for this run." } };
      output = await runSuite(adapter, { ...opts, streamMiB: streamMiBFor(caps.env) });
    }
    let profile: DeviceProfile | null = null;
    if (output.ceilings) {
      const stats: DeviceProfile["stats"] = {};
      const map = backend === "cpu" ? CPU_STATS : GPU_STATS;
      for (const r of output.results) {
        if (r.status !== "ok" || !r.stat) continue;
        const key = map[r.id];
        if (key) stats[key] = r.stat;
      }
      if (backend === "webgpu") {
        const bestGemm = (p: string): Stat | undefined =>
          output.results.filter((r) => r.id.startsWith(`gemm-${p}-`) && r.status === "ok").sort((a, b) => b.stat!.median - a.stat!.median)[0]?.stat;
        stats.gemmF32 = bestGemm("f32");
        const g16 = bestGemm("f16");
        if (g16) stats.gemmF16 = g16;
      }
      profile = {
        id: newId(),
        createdAt: new Date().toISOString(),
        source: "measured",
        backend,
        label: profileLabel(caps.env, backend, threads),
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
