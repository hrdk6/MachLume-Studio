/**
 * The NPU as the desktop UI presents it: three separate stages of evidence (detected, measured live,
 * ran work), the peaks a measurement is compared with, and what the NPU did during a profiled run.
 * On Windows, DXCore counts the NPU's running time, per program; on Linux the NPU's kernel driver counts
 * it for the whole device. The sentences take the OS as a parameter (the one the app runs on unless
 * given). Pure functions, unit-tested in test/unit/desktop-npu.test.ts.
 */
import type { Verdict } from "./analysis";
import type { Catalog, MetricInfo, NpuActivity, NpuBenchOutput, NpuInfo, NpuResult, NpuRuntimes, PublishedPeak, UnavailableMetric } from "./native";
import { currentOs, type Os } from "./platform";

export type Lamp = "ok" | "warn" | "bad" | "off" | "live";

export interface Stage {
  lamp: Lamp;
  title: string;
  detail: string;
}

/** Who counts the NPU's running time, to begin a sentence: "Windows" (DXCore's counters) or "The kernel driver" (Linux). */
export function npuCounter(os: Os): string {
  return os === "linux" ? "The kernel driver" : "Windows";
}

/** Who counts it, inside a sentence. */
const counterIn = (os: Os) => (os === "linux" ? "the kernel driver" : "Windows");

/** Linux's driver for an NPU of this maker, and the kernel release that first had it. */
export function linuxNpuDriver(vendor: string): { module: string; since: string } | null {
  if (/^intel/i.test(vendor)) return { module: "intel_vpu", since: "6.3" };
  if (/^amd/i.test(vendor)) return { module: "amdxdna", since: "6.14" };
  return null;
}

/** What an NPU without a driver needs on Linux: its kernel driver and that driver's firmware, by maker. */
function linuxDriverHint(vendor: string): string {
  const d = linuxNpuDriver(vendor);
  return d
    ? `Linux runs it with the ${d.module} kernel driver (part of Linux since ${d.since}), which also needs the NPU's firmware from the linux-firmware package.`
    : "Linux needs a kernel driver for it, and that driver's firmware.";
}

/** Stage 1: whether the OS found the device, and whether its driver works. */
export function detectedStage(n: NpuInfo, os: Os = currentOs()): Stage {
  const sources = n.identifiedBy.length;
  const by = `${sources} source${sources === 1 ? "" : "s"} identify it`;
  switch (n.status) {
    case "working":
      return { lamp: "ok", title: "Detected", detail: `${by}, and its driver is running.` };
    case "no-driver":
      return { lamp: "bad", title: "Found, but no driver", detail: `${by}. ${n.statusDetail} ${os === "linux" ? linuxDriverHint(n.vendor) : "Install the NPU driver from the PC or processor maker."}` };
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

/** Stage 2: which live counters the OS provides for it. */
export function telemetryStage(catalog: Catalog | null, n: NpuInfo, os: Os = currentOs()): Stage {
  const { metrics, unavailable } = npuMetrics(catalog, n);
  const missing = listMissing(unavailable, n.name);
  if (!metrics.length)
    return { lamp: "off", title: "No live counters", detail: unavailable[0]?.reason ?? `${npuCounter(os)} reports no counters for this device.` };
  const have = [metrics.some((m) => m.id.endsWith(".util")) && "how busy it is", metrics.some((m) => m.group === "npu-memory") && "the memory it uses", metrics.some((m) => m.id.endsWith(".clock")) && "its clock"].filter(Boolean) as string[];
  return {
    lamp: "ok",
    title: "Measured live",
    detail: `${npuCounter(os)} reports ${have.join(" and ")}${missing ? `. Not reported by the driver: ${missing}` : ""}.`,
  };
}

/** The benchmark run that belongs to this NPU, if any. */
export function benchFor(bench: NpuBenchOutput | null, n: Pick<NpuInfo, "luid">): NpuBenchOutput | null {
  return bench && bench.npu.luid === n.luid ? bench : null;
}

/**
 * Stage 3: whether work has actually run on it, proven by OpenVINO and by the OS's counters: the app's
 * own NPU time where the OS counts per program (Windows), the whole device's otherwise (Linux).
 */
export function executionStage(rt: NpuRuntimes | null, bench: NpuBenchOutput | null, os: Os = currentOs()): Stage {
  const done = bench?.results.filter((r) => r.status === "ok") ?? [];
  if (bench && bench.verified && done.length) {
    const own = done.every((r) => r.ownBusyMs !== null);
    const ms = done.reduce((s, r) => s + ((own ? r.ownBusyMs : r.npuBusyMs) ?? 0) * r.inferences, 0);
    const date = new Date(bench.startedWallMs).toLocaleDateString(undefined, { day: "numeric", month: "short" });
    return {
      lamp: "ok",
      title: "Ran work, verified",
      detail: `${done.length} workload${done.length === 1 ? "" : "s"} ran on it on ${date}: OpenVINO named the NPU as the device, and ${counterIn(os)} counted ${fmt(ms / 1e3)} s of NPU time ${own ? "for MachLume Studio" : "while they ran, from every program (it does not count per program)"}.`,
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
export function npuActivityObservation(a: NpuActivity, os: Os = currentOs()): { title: string; verdict: Verdict; evidence: string } {
  const window = `${fmt(a.windowMs / 1e3)} s`;
  const who = npuCounter(os);
  if (a.busyMs === null) return { title: `${a.name} during the run`, verdict: "unknown", evidence: `${who} reports no running time for this NPU.` };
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
      evidence: `${who} counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, from ${os === "linux" ? "its busy-time counter" : "DXCore's running-time counters"} for the ${a.name}.`,
    };
  return {
    title: "The NPU worked, but not for Ollama",
    verdict: "measured",
    evidence:
      a.ollamaBusyMs === null
        ? `${who} counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, but cannot say which program used it.`
        : `${who} counted ${fmt(a.busyMs)} ms of NPU engine time during the ${window} run, none of it from Ollama's ${a.ollamaProcesses} process${a.ollamaProcesses === 1 ? "" : "es"}: another program used the NPU.`,
  };
}

/**
 * What the NPU section says when the OS reports no NPU: a warning when the processor's specification
 * lists one (`expected`), else a plain statement; then what was checked.
 */
export function npuNotFound(expected: Pick<PublishedPeak, "processor" | "tops" | "precision"> | null, os: Os = currentOs()): { title: string | null; text: string; checked: string } {
  const linux = os === "linux";
  const checked = linux
    ? "Checked: PCI devices against the NPU IDs in Linux's intel_vpu and amdxdna drivers, and /sys/class/accel."
    : "Checked: DXCore adapters of hardware type NPU, Plug and Play devices of the ComputeAccelerator class, and PCI devices whose IDs are NPUs in Intel's and AMD's own drivers (found even without a driver).";
  if (!expected) return { title: null, text: `This PC has no NPU that ${linux ? "Linux" : "Windows"} reports.`, checked };
  const spec = `The ${expected.processor} specification lists an NPU (${expected.tops} TOPS ${expected.precision}), but ${linux ? "Linux" : "Windows"} reports none.`;
  return {
    title: "No NPU found, but this processor has one",
    text: linux
      ? `${spec} It may be turned off in the firmware setup (BIOS or UEFI), or its driver may be missing: a working NPU appears under /dev/accel once its kernel driver (intel_vpu for Intel, amdxdna for AMD) and that driver's firmware are loaded.`
      : `${spec} It may be turned off in the firmware setup (BIOS or UEFI), or its driver may be missing: check Device Manager under Neural processors and System devices.`,
    checked,
  };
}

/**
 * Who may open the NPU, on Linux: programs reach it through its device under /dev/accel, which needs read
 * and write access; distributions usually grant that to the render group. Null elsewhere.
 */
export function npuAccessNote(os: Os = currentOs()): string | null {
  return os === "linux"
    ? "Programs open the NPU through its device under /dev/accel, which needs read and write access to it; distributions usually grant that to the render group (to join it: sudo usermod -aG render $USER, then log in again)."
    : null;
}

function fmt(x: number, d = 3): string {
  return Number.isFinite(x) ? Number(x.toPrecision(d)).toString() : "–";
}
