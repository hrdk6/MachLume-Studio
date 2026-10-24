import { SCHEMA_VERSION, SubmissionSchema, type FleetSummary, type Submission } from "../../shared/fleet";
import { profileBackend, type DeviceProfile, type Stat } from "../bench/types";
import type { VerifiedRun } from "../engine/types";

const BROWSERS = ["Chrome", "Edge", "Safari", "Firefox", "Samsung Internet", "Opera"];
const OSES = ["Android", "iOS", "iPadOS", "macOS", "Windows", "ChromeOS", "Linux"];

/** Adapter strings reduced to short lower-case tokens; anything else is dropped. */
export function cleanToken(s: string, max: number): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ._-]/g, "")
    .slice(0, max);
}

const stat = (s?: Stat) => (s ? { median: s.median, cv: Math.min(5, s.cv), n: Math.min(100, s.n) } : undefined);

/**
 * Build the exact payload the fleet stores. Only coarse fields: no user agent, no GPU device or
 * description string, no timestamps, no ids beyond a random idempotency key.
 */
export function buildPayload(profile: DeviceProfile | null, runs: VerifiedRun[], idempotencyKey: string, appVersion: string): Submission {
  const env = profile?.env;
  const lim = env?.limits ?? {};
  const payload: Submission = {
    schemaVersion: SCHEMA_VERSION,
    appVersion,
    idempotencyKey,
    device: {
      browser: (BROWSERS.includes(env?.browser ?? "") ? env!.browser : "Unknown") as Submission["device"]["browser"],
      browserMajor: env?.browserMajor ?? null,
      os: (OSES.includes(env?.os ?? "") ? env!.os : "Unknown") as Submission["device"]["os"],
      mobile: env?.mobile ?? false,
      gpuVendor: cleanToken(env?.gpuVendor ?? "", 32),
      gpuArchitecture: cleanToken(env?.gpuArchitecture ?? "", 48),
      fallbackAdapter: env?.isFallbackAdapter ?? false,
    },
    webgpu: {
      shaderF16: env?.features.includes("shader-f16") ?? false,
      timestampQuery: env?.features.includes("timestamp-query") ?? false,
      maxBufferSizeMiB: Math.round((lim.maxBufferSize ?? 0) / 2 ** 20),
      maxStorageBindingMiB: Math.round((lim.maxStorageBufferBindingSize ?? 0) / 2 ** 20),
    },
    measure:
      profile && profile.source === "measured"
        ? {
            backend: profileBackend(profile),
            timing: profile.timing ?? "wall-clock",
            // Overheads may be exactly 0 (the CPU has no dispatch or readback cost); other ceilings must be positive.
            ceilings: Object.fromEntries(
              Object.entries(profile.ceilings).filter(([k, v]) => typeof v === "number" && (v > 0 || ((k === "dispatchUs" || k === "syncUs") && v === 0))),
            ) as NonNullable<Submission["measure"]>["ceilings"],
            stats: { gemm: stat(profile.stats?.gemmF16 ?? profile.stats?.gemmF32), bwGemv: stat(profile.stats?.bwGemvF32), bwRead: stat(profile.stats?.bwRead) },
            thermalDropPct: Math.max(-1, Math.min(1, profile.thermal?.dropPct ?? 0)),
            thermalWarning: profile.thermal?.warning ?? false,
          }
        : null,
    runs: runs.slice(0, 24).map((r) => ({
      modelId: r.modelId as Submission["runs"][number]["modelId"],
      quant: r.quant,
      promptTokens: r.promptTokens,
      genTokens: r.genTokens,
      ttftMs: { predicted: r.predicted.ttftS * 1e3, measured: r.ttft.median * 1e3 },
      decodeTps: { predicted: r.predicted.decodeTps, measured: r.decodeTps.median },
      ...(r.dispatch ? { dispatchesPerToken: r.dispatch.perDecodeToken.dispatches, gpuWaitMsPerToken: r.dispatch.perDecodeToken.waitMs } : {}),
      ...(r.kernels ? { gpuBusyMsPerToken: r.kernels.busyUs / 1e3 } : {}),
    })),
  };
  // Drop undefined optional stats so the strict schema sees only present keys.
  if (payload.measure) payload.measure.stats = JSON.parse(JSON.stringify(payload.measure.stats));
  return payload;
}

export function validatePayload(p: Submission): string[] {
  const r = SubmissionSchema.safeParse(p);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
}

export class FleetError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The desktop app has no /api of its own, so it calls the website's API (which allows its origin). */
const API_BASE = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? "https://roofline-lab.vercel.app" : "";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_BASE + path, { ...init, credentials: "omit", cache: "no-store" });
  } catch {
    throw new FleetError("The fleet service is unreachable (offline or blocked).", 0);
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new FleetError(body.error ?? `HTTP ${res.status}`, res.status);
  return body;
}

export function submit(p: Submission): Promise<{ id: string; deleteToken?: string; duplicate?: boolean }> {
  return call("/api/submissions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p) });
}

export function deleteSubmission(id: string, token: string): Promise<{ deleted: boolean }> {
  return call(`/api/submissions?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
}

export function fetchFleet(): Promise<{ summary: FleetSummary; generatedAt: string }> {
  return call("/api/fleet");
}
