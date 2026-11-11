import type { EnvSummary } from "./types";

/** WebGPU limits we record and that the performance model checks against. */
export const LIMIT_KEYS = [
  "maxBufferSize",
  "maxStorageBufferBindingSize",
  "maxComputeWorkgroupStorageSize",
  "maxComputeInvocationsPerWorkgroup",
  "maxComputeWorkgroupSizeX",
  "maxComputeWorkgroupsPerDimension",
  "maxStorageBuffersPerShaderStage",
] as const;

export type GpuState =
  | { kind: "unsupported"; reason: string }
  | { kind: "no-adapter"; reason: string }
  | { kind: "ok"; adapter: GPUAdapter; hasF16: boolean; hasTimestamp: boolean };

export interface Capabilities {
  env: EnvSummary;
  gpu: GpuState;
}

interface UAData {
  mobile?: boolean;
  platform?: string;
  brands?: { brand: string; version: string }[];
}

/** Coarse browser and OS from the user agent. Best effort; never precise identifiers. */
export function parseUserAgent(ua: string, uaData?: UAData): { browser: string; browserMajor: number | null; os: string; mobile: boolean } {
  let browser = "Unknown";
  let major: number | null = null;
  const pick = (re: RegExp, name: string) => {
    const m = ua.match(re);
    if (m && browser === "Unknown") {
      browser = name;
      major = Number(m[1]);
    }
  };
  pick(/Edg(?:A|iOS)?\/(\d+)/, "Edge");
  pick(/SamsungBrowser\/(\d+)/, "Samsung Internet");
  pick(/OPR\/(\d+)/, "Opera");
  pick(/Firefox\/(\d+)/, "Firefox");
  pick(/FxiOS\/(\d+)/, "Firefox");
  pick(/CriOS\/(\d+)/, "Chrome");
  pick(/Chrome\/(\d+)/, "Chrome");
  // WebKitGTK (the app's engine on Linux, and GNOME Web) sends Safari's tokens with a fixed, made-up
  // Version/: it is not Safari, and that version says nothing about it.
  if (browser === "Unknown" && /AppleWebKit\//.test(ua) && /\b(X11|Linux)\b/.test(ua) && !/Android/.test(ua)) browser = "WebKitGTK";
  pick(/Version\/(\d+).*Safari/, "Safari");

  let os = "Unknown";
  if (/Android/.test(ua)) os = "Android";
  else if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Macintosh/.test(ua)) os = navigator.maxTouchPoints > 1 ? "iPadOS" : "macOS";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";

  const mobile = uaData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/.test(ua);
  return { browser, browserMajor: major, os, mobile };
}

function baseEnv(): EnvSummary {
  const nav = navigator as Navigator & { userAgentData?: UAData; deviceMemory?: number };
  const ua = parseUserAgent(nav.userAgent, nav.userAgentData);
  return {
    ...ua,
    gpuVendor: "",
    gpuArchitecture: "",
    gpuDevice: "",
    gpuDescription: "",
    isFallbackAdapter: false,
    webgpu: false,
    features: [],
    limits: {},
    deviceMemoryGB: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    cores: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
  };
}

/**
 * Detect WebGPU and record what the adapter exposes. Adapter strings are best-effort:
 * browsers may return empty strings on purpose (privacy), and we never treat them as reliable.
 */
export async function detectCapabilities(): Promise<Capabilities> {
  const env = baseEnv();
  if (!("gpu" in navigator) || !navigator.gpu) {
    return { env, gpu: { kind: "unsupported", reason: "This window does not expose navigator.gpu (WebGPU)." } };
  }
  let adapter: GPUAdapter | null = null;
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch (e) {
    return { env, gpu: { kind: "no-adapter", reason: `requestAdapter() threw: ${(e as Error).message}` } };
  }
  if (!adapter) {
    return {
      env,
      gpu: {
        kind: "no-adapter",
        reason: "WebGPU exists but no GPU adapter was returned (blocklisted driver, disabled hardware acceleration, or unsupported GPU).",
      },
    };
  }
  const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
  const legacyFallback = (adapter as unknown as { isFallbackAdapter?: boolean }).isFallbackAdapter;
  env.webgpu = true;
  env.gpuVendor = info?.vendor ?? "";
  env.gpuArchitecture = info?.architecture ?? "";
  env.gpuDevice = info?.device ?? "";
  env.gpuDescription = info?.description ?? "";
  env.isFallbackAdapter = Boolean((info as unknown as { isFallbackAdapter?: boolean })?.isFallbackAdapter ?? legacyFallback);
  env.features = [...adapter.features].sort();
  for (const k of LIMIT_KEYS) {
    const v = (adapter.limits as unknown as Record<string, number>)[k];
    if (typeof v === "number") env.limits[k] = v;
  }
  return {
    env,
    gpu: {
      kind: "ok",
      adapter,
      hasF16: adapter.features.has("shader-f16"),
      hasTimestamp: adapter.features.has("timestamp-query"),
    },
  };
}

/** Network hints used before large downloads. "unknown" is treated like cellular (ask first). */
export function connectionKind(): "wifi-or-wired" | "cellular" | "unknown" {
  const c = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  if (!c || !c.type) return "unknown";
  if (c.type === "cellular" || c.saveData) return "cellular";
  if (c.type === "wifi" || c.type === "ethernet") return "wifi-or-wired";
  return "unknown";
}

export function deviceClass(env: Pick<EnvSummary, "gpuVendor" | "gpuArchitecture" | "os">): string {
  const v = env.gpuVendor || "unknown-vendor";
  const a = env.gpuArchitecture || "unknown-arch";
  return `${v} / ${a} / ${env.os}`;
}
