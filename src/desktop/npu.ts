/**
 * The NPU as the desktop UI presents it: the vendor's own name for it, three separate stages of
 * evidence (detected, measured live, ran work), the peaks a measurement is compared with, and what
 * the NPU did during a profiled run. Pure functions, unit-tested in test/unit/desktop-npu.test.ts.
 */
import type { Verdict } from "./analysis";
import type { Catalog, MetricInfo, NpuActivity, NpuBenchOutput, NpuInfo, NpuResult, NpuRuntimes, UnavailableMetric } from "./native";

export type VendorKey = "intel" | "amd" | "qualcomm" | "other";

/** The vendor's brand for its NPU line, with its trademark marks, as the vendor writes it. */
export function npuBrand(n: Pick<NpuInfo, "vendor" | "name">): { vendor: VendorKey; line: string } {
  switch (n.vendor) {
    case "Intel":
      return { vendor: "intel", line: /ai boost/i.test(n.name) ? "Intel® AI Boost" : "Intel® NPU" };
    case "AMD":
      return { vendor: "amd", line: "AMD Ryzen™ AI NPU" };
    case "Qualcomm":
      return { vendor: "qualcomm", line: "Qualcomm® Hexagon™ NPU" };
    default:
      return { vendor: "other", line: `${n.vendor} NPU` };
  }
}

export type Lamp = "ok" | "warn" | "bad" | "off" | "live";

export interface Stage {
  lamp: Lamp;
  title: string;
  detail: string;
}

/** Stage 1: whether Windows found the device, and whether its driver works. */
export function detectedStage(n: NpuInfo): Stage {
  const sources = n.identifiedBy.length;
  const by = `${sources} source${sources === 1 ? "" : "s"} identify it`;
  switch (n.status) {
    case "working":
      return { lamp: "ok", title: "Detected", detail: `${by}, and its driver is running.` };
    case "no-driver":
      return { lamp: "bad", title: "Found, but no driver", detail: `${by}. ${n.statusDetail} Install the NPU driver from the PC or processor maker.` };
    case "disabled":
      return { lamp: "warn", title: "Found, but disabled", detail: `${by}. ${n.statusDetail}` };
    case "problem":
      return { lamp: "bad", title: "Found, with a driver problem", detail: `${by}. ${n.statusDetail}` };
    default:
      return { lamp: "warn", title: "Found", detail: `${by}. ${n.statusDetail}` };
  }
}

/** The live metrics of one NPU, and what it cannot report. */
export function npuMetrics(catalog: Catalog | null, n: Pick<NpuInfo, "luid" | "name">): { metrics: MetricInfo[]; unavailable: UnavailableMetric[] } {
  if (!catalog) return { metrics: [], unavailable: [] };
  return {
    metrics: n.luid ? catalog.metrics.filter((m) => m.id.startsWith(`npu.${n.luid}.`)) : [],
    unavailable: catalog.unavailable.filter((u) => u.group === "npu" && u.label.startsWith(n.name)),
  };
}

/** "clock, temperature and power" from the unavailable entries' labels. */
function listMissing(u: UnavailableMetric[], name: string): string {
  const parts = u.map((x) => x.label.slice(name.length).trim()).filter(Boolean);
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** Stage 2: which live counters Windows provides for it. */
export function telemetryStage(catalog: Catalog | null, n: NpuInfo): Stage {
  const { metrics, unavailable } = npuMetrics(catalog, n);
  const missing = listMissing(unavailable, n.name);
  if (!metrics.length)
    return { lamp: "off", title: "No live counters", detail: unavailable[0]?.reason ?? "Windows reports no counters for this device." };
  const have = [metrics.some((m) => m.id.endsWith(".util")) && "how busy it is", metrics.some((m) => m.group === "npu-memory") && "the memory it uses", metrics.some((m) => m.id.endsWith(".clock")) && "its clock"].filter(Boolean) as string[];
  return {
    lamp: "ok",
    title: "Measured live",
    detail: `Windows reports ${have.join(" and ")}${missing ? `. Not reported by the driver: ${missing}` : ""}.`,
  };
}

/** The benchmark run that belongs to this NPU, if any. */
export function benchFor(bench: NpuBenchOutput | null, n: Pick<NpuInfo, "luid">): NpuBenchOutput | null {
  return bench && bench.npu.luid === n.luid ? bench : null;
}

/** Stage 3: whether work has actually run on it, proven by OpenVINO and by Windows' counters. */
export function executionStage(rt: NpuRuntimes | null, bench: NpuBenchOutput | null): Stage {
  const done = bench?.results.filter((r) => r.status === "ok") ?? [];
  if (bench && bench.verified && done.length) {
    const own = done.reduce((s, r) => s + (r.ownBusyMs ?? 0) * r.inferences, 0);
    const date = new Date(bench.startedWallMs).toLocaleDateString(undefined, { day: "numeric", month: "short" });
    return {
      lamp: "ok",
      title: "Ran work, verified",
      detail: `${done.length} workload${done.length === 1 ? "" : "s"} ran on it on ${date}: OpenVINO named the NPU as the device, and Windows counted ${fmt(own / 1e3)} s of NPU time for MachLume Studio.`,
    };
  }
  if (!rt) return { lamp: "live", title: "Checking", detail: "Testing which runtimes can open the NPU." };
  const ov = rt.checks.find((c) => c.id === "openvino");
  if (ov?.status === "ready") return { lamp: "warn", title: "Ready, not yet run", detail: "OpenVINO can open it. Run the NPU benchmark to see it work, and to measure it." };
  const ready = rt.checks.find((c) => c.status === "ready" && c.id !== "level-zero");
  if (ready) return { lamp: "warn", title: "Reachable, not run", detail: `${ready.label} can open it, but MachLume Studio does not run work through it.` };
  const why = ov ?? rt.checks.find((c) => c.id === "vendor") ?? rt.checks[0];
  return { lamp: "off", title: "Cannot run work yet", detail: why?.detail ?? "No runtime can open this NPU." };
}

/** The fastest compute result (TOPS-class workloads) and the fastest weight streaming (one token). */
export function bestCompute(bench: NpuBenchOutput | null): NpuResult | null {
  const ok = (bench?.results ?? []).filter((r) => r.status === "ok" && r.gops !== null && r.kind !== "memory" && !r.id.endsWith("decode"));
  return ok.reduce<NpuResult | null>((b, r) => (!b || r.gops! > b.gops! ? r : b), null);
}

export function bestStreaming(bench: NpuBenchOutput | null): NpuResult | null {
  const ok = (bench?.results ?? []).filter((r) => r.status === "ok" && r.weightGbs !== null && (r.kind === "memory" || r.id.endsWith("decode")));
  return ok.reduce<NpuResult | null>((b, r) => (!b || r.weightGbs! > b.weightGbs! ? r : b), null);
}

export interface Peak {
  /** "published" (the processor vendor's specification), "runtime" (OpenVINO's figure from the NPU's
   * clock and size) or "measured" (this app, on this PC). */
  kind: "published" | "runtime" | "measured";
  label: string;
  precision: string;
  tops: number;
  source: string;
}

/** Every peak figure there is for this NPU, each labelled with where it comes from. */
export function peaks(n: NpuInfo, rt: NpuRuntimes | null, bench: NpuBenchOutput | null): Peak[] {
  const out: Peak[] = [];
  const p = n.publishedPeak;
  if (p) out.push({ kind: "published", label: "Published peak", precision: p.precision, tops: p.tops, source: `${p.processor} specification` });
  const ov = rt?.openvino ?? bench?.npu.openvino ?? null;
  for (const [prec, gops] of ov?.gops ?? []) {
    if (prec === "i8" || prec === "f16")
      out.push({ kind: "runtime", label: "OpenVINO's peak", precision: prec === "i8" ? "INT8" : "FP16", tops: gops / 1e3, source: `OpenVINO ${ov!.version.split("-")[0]} NPU plugin` });
  }
  const best = bestCompute(bench);
  if (best) out.push({ kind: "measured", label: "Measured", precision: "FP16", tops: best.gops! / 1e3, source: best.label });
  return out;
}

/** What the NPU did during a profiled Ollama run, as an observation. */
export function npuActivityObservation(a: NpuActivity): { title: string; verdict: Verdict; evidence: string } {
  const window = `${fmt(a.windowMs / 1e3)} s`;
  if (a.busyMs === null) return { title: `${a.name} during the run`, verdict: "unknown", evidence: "Windows reports no running time for this NPU." };
  if (a.ollamaBusyMs !== null && a.ollamaBusyMs >= 0.5)
    return {
      title: "Ollama used the NPU",
      verdict: "measured",
      evidence: `${fmt(a.ollamaBusyMs)} ms of NPU engine time came from Ollama's processes during the ${window} run (${fmt(a.busyMs)} ms from all programs).`,
    };
  if (a.busyMs < 0.5)
    return {
      title: "The NPU was idle: this run did not use it",
      verdict: "not observed",
      evidence: `Windows counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, from DXCore's running-time counters for the ${a.name}.`,
    };
  return {
    title: "The NPU worked, but not for Ollama",
    verdict: "measured",
    evidence:
      a.ollamaBusyMs === null
        ? `Windows counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, but cannot say which program used it.`
        : `Windows counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, none of it from Ollama's ${a.ollamaProcesses} process${a.ollamaProcesses === 1 ? "" : "es"}: another program used the NPU.`,
  };
}

function fmt(x: number, d = 3): string {
  return Number.isFinite(x) ? Number(x.toPrecision(d)).toString() : "–";
}
