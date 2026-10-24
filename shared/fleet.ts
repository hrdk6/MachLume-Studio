/**
 * Fleet submission schema and aggregation, shared by the client (src/fleet) and the API (api/).
 * Privacy by construction: the schema only admits coarse fields. There is no free text beyond short
 * allow-listed tokens, no user agent string, no GPU device or description strings, and no
 * timestamps from the client. Unknown keys are rejected, every number is range-bounded.
 */
import * as z from "zod";
import { MODEL_IDS } from "./model-ids.js";

// No runtime code generation: zod otherwise probes new Function(), which the site's CSP (no unsafe-eval) refuses.
z.config({ jitless: true });

export const SCHEMA_VERSION = 1;
export const MAX_BODY_BYTES = 32_768;
/** Minimum submissions in a group before any aggregate of that group is shown. */
export const MIN_GROUP_N = 3;

const QUANT_IDS = ["q0f32", "q0f16", "q4f32_1", "q4f16_1", "gguf_q4_0", "gguf_q8_0"] as const;
/** Measurements are of the GPU (WebGPU) or of the CPU (WebAssembly); absent means WebGPU (older clients). */
const BACKENDS = ["webgpu", "cpu"] as const;
export type FleetBackend = (typeof BACKENDS)[number];
const OS = ["Android", "iOS", "iPadOS", "macOS", "Windows", "ChromeOS", "Linux", "Unknown"] as const;
const BROWSERS = ["Chrome", "Edge", "Safari", "Firefox", "Samsung Internet", "Opera", "Unknown"] as const;

/** Lower-case tokens such as "intel", "xe-lpg", "apple", "qualcomm", "adreno-7xx". */
const token = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[a-z0-9 ._-]*$/, "only lower-case letters, digits, space, dot, dash, underscore");
const pos = (max: number) => z.number().finite().positive().max(max);
const stat = z.strictObject({ median: pos(1e7), cv: z.number().min(0).max(5), n: z.number().int().min(1).max(100) });

export const CeilingsSchema = z.strictObject({
  peakF32: pos(1e6),
  peakF16: pos(1e6).optional(),
  gemmF32: pos(1e6),
  gemmF16: pos(1e6).optional(),
  bwRead: pos(1e5),
  bwCopy: pos(1e5).optional(),
  bwGemvF32: pos(1e5),
  bwGemvF16: pos(1e5).optional(),
  bwGemvQ4: pos(1e5).optional(),
  bwGemvQ8: pos(1e5).optional(),
  dotQ8: pos(1e6).optional(),
  dotQ4: pos(1e6).optional(),
  threads: z.number().int().min(1).max(256).optional(),
  dispatchUs: z.number().finite().min(0).max(1e5),
  // 0 on the CPU, which has no GPU readback.
  syncUs: z.number().finite().min(0).max(1e6),
  syncWorkerUs: pos(1e6).optional(),
});

const RunSchema = z.strictObject({
  modelId: z.enum(MODEL_IDS),
  quant: z.enum(QUANT_IDS),
  promptTokens: z.number().int().min(1).max(32768),
  genTokens: z.number().int().min(1).max(4096),
  ttftMs: z.strictObject({ predicted: pos(1e7), measured: pos(1e7) }),
  decodeTps: z.strictObject({ predicted: pos(1e5), measured: pos(1e5) }),
  dispatchesPerToken: z.number().min(0).max(1e5).optional(),
  gpuWaitMsPerToken: z.number().min(0).max(1e5).optional(),
  gpuBusyMsPerToken: z.number().min(0).max(1e5).optional(),
});

export const SubmissionSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  appVersion: z.string().max(16).regex(/^[0-9a-z.+-]+$/),
  idempotencyKey: z.uuid(),
  device: z.strictObject({
    browser: z.enum(BROWSERS),
    browserMajor: z.number().int().min(0).max(999).nullable(),
    os: z.enum(OS),
    mobile: z.boolean(),
    gpuVendor: token(32),
    gpuArchitecture: token(48),
    fallbackAdapter: z.boolean(),
  }),
  webgpu: z.strictObject({
    shaderF16: z.boolean(),
    timestampQuery: z.boolean(),
    maxBufferSizeMiB: z.number().int().min(0).max(1 << 20),
    maxStorageBindingMiB: z.number().int().min(0).max(1 << 20),
  }),
  measure: z
    .strictObject({
      backend: z.enum(BACKENDS).optional(),
      timing: z.enum(["timestamp-query", "wall-clock"]),
      ceilings: CeilingsSchema,
      stats: z.strictObject({ gemm: stat.optional(), bwGemv: stat.optional(), bwRead: stat.optional() }),
      thermalDropPct: z.number().min(-1).max(1),
      thermalWarning: z.boolean(),
    })
    .nullable(),
  runs: z.array(RunSchema).max(24),
});

export type Submission = z.infer<typeof SubmissionSchema>;

/**
 * Device class used for grouping: vendor / architecture / OS for GPUs. Browsers do not expose a
 * CPU model, so CPU measurements group by OS only.
 */
export function deviceClass(d: Submission["device"], backend: FleetBackend = "webgpu"): string {
  if (backend === "cpu") return `cpu / ${d.os}`;
  return `${d.gpuVendor || "unknown-vendor"} / ${d.gpuArchitecture || "unknown-arch"} / ${d.os}`;
}

export function submissionBackend(s: Submission): FleetBackend {
  return s.measure?.backend ?? "webgpu";
}

/* ------------------------------------------------------------------ aggregation */

export interface Quartiles {
  n: number;
  median: number;
  q1: number;
  q3: number;
}

export function quartiles(xs: number[]): Quartiles | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => {
    const at = (s.length - 1) * p;
    const lo = Math.floor(at);
    const hi = Math.ceil(at);
    return s[lo]! + (s[hi]! - s[lo]!) * (at - lo);
  };
  return { n: s.length, median: q(0.5), q1: q(0.25), q3: q(0.75) };
}

export type CeilingKey = keyof z.infer<typeof CeilingsSchema>;
export const AGG_KEYS: CeilingKey[] = [
  "gemmF32",
  "gemmF16",
  "peakF32",
  "bwRead",
  "bwGemvF32",
  "bwGemvF16",
  "bwGemvQ4",
  "bwGemvQ8",
  "dotQ8",
  "dotQ4",
  "dispatchUs",
  "syncUs",
  "syncWorkerUs",
];

export interface FleetSummary {
  total: number;
  withMeasure: number;
  runs: number;
  minGroupN: number;
  classes: { deviceClass: string; n: number; ceilings: Partial<Record<CeilingKey, Quartiles>> }[];
  /** Device classes below the minimum group size, counted but not described. */
  smallClasses: { count: number; submissions: number };
  vendors: { vendor: string; n: number; gemm: Quartiles | null; bwGemv: Quartiles | null }[];
  errors: {
    ttft: Quartiles | null;
    decode: Quartiles | null;
    byModel: { modelId: string; quant: string; n: number; ttft: Quartiles; decode: Quartiles }[];
  };
}

/**
 * Aggregates only. A group appears only when it has at least MIN_GROUP_N submissions, so no
 * single submission can be read back. Errors are relative: (predicted − measured) / measured.
 */
export function summarize(rows: Submission[], minN = MIN_GROUP_N): FleetSummary {
  const byClass = new Map<string, Submission[]>();
  for (const r of rows) {
    if (!r.measure) continue;
    const k = deviceClass(r.device, submissionBackend(r));
    byClass.set(k, [...(byClass.get(k) ?? []), r]);
  }
  const classes: FleetSummary["classes"] = [];
  let smallCount = 0;
  let smallSubs = 0;
  for (const [k, rs] of byClass) {
    if (rs.length < minN) {
      smallCount++;
      smallSubs += rs.length;
      continue;
    }
    const ceilings: Partial<Record<CeilingKey, Quartiles>> = {};
    for (const key of AGG_KEYS) {
      const q = quartiles(rs.map((r) => r.measure!.ceilings[key]).filter((v): v is number => typeof v === "number"));
      if (q && q.n >= minN) ceilings[key] = q;
    }
    classes.push({ deviceClass: k, n: rs.length, ceilings });
  }
  const byVendor = new Map<string, Submission[]>();
  // GPU vendors only: CPU measurements say nothing about the GPU.
  for (const r of rows)
    if (r.measure && submissionBackend(r) === "webgpu") byVendor.set(r.device.gpuVendor || "unknown", [...(byVendor.get(r.device.gpuVendor || "unknown") ?? []), r]);
  const vendors = [...byVendor.entries()]
    .filter(([, rs]) => rs.length >= minN)
    .map(([vendor, rs]) => ({
      vendor,
      n: rs.length,
      gemm: quartiles(rs.map((r) => r.measure!.ceilings.gemmF16 ?? r.measure!.ceilings.gemmF32)),
      bwGemv: quartiles(rs.map((r) => r.measure!.ceilings.bwGemvF32)),
    }));
  // Error statistics need runs from at least minN distinct submissions, so one submission's runs
  // can never be read back from an aggregate.
  const allRuns = rows.flatMap((r, i) => r.runs.map((x) => ({ ...x, sub: i })));
  const subsWithRuns = new Set(allRuns.map((x) => x.sub)).size;
  const errT = allRuns.map((x) => (x.ttftMs.predicted - x.ttftMs.measured) / x.ttftMs.measured);
  const errD = allRuns.map((x) => (x.decodeTps.predicted - x.decodeTps.measured) / x.decodeTps.measured);
  const byModel = new Map<string, typeof allRuns>();
  for (const x of allRuns) byModel.set(`${x.modelId}|${x.quant}`, [...(byModel.get(`${x.modelId}|${x.quant}`) ?? []), x]);
  return {
    total: rows.length,
    withMeasure: rows.filter((r) => r.measure).length,
    runs: allRuns.length,
    minGroupN: minN,
    classes: classes.sort((a, b) => b.n - a.n),
    smallClasses: { count: smallCount, submissions: smallSubs },
    vendors,
    errors: {
      ttft: subsWithRuns >= minN ? quartiles(errT) : null,
      decode: subsWithRuns >= minN ? quartiles(errD) : null,
      byModel: [...byModel.entries()]
        .filter(([, xs]) => new Set(xs.map((x) => x.sub)).size >= minN)
        .map(([k, xs]) => ({
          modelId: k.split("|")[0]!,
          quant: k.split("|")[1]!,
          n: xs.length,
          ttft: quartiles(xs.map((x) => (x.ttftMs.predicted - x.ttftMs.measured) / x.ttftMs.measured))!,
          decode: quartiles(xs.map((x) => (x.decodeTps.predicted - x.decodeTps.measured) / x.decodeTps.measured))!,
        })),
    },
  };
}
