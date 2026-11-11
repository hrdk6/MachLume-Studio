/**
 * Turns a recorded workload (Ollama run + telemetry on one clock) into per-phase statistics and
 * observations. Every observation states what was measured and how strong the link is:
 *  - "measured": a direct reading or a value derived only from readings;
 *  - "consistent": readings that fit an explanation, which co-occurrence alone does not prove;
 *  - "not observed": the reading was available and showed nothing;
 *  - "unknown": the reading needed is not available on this PC.
 * Pure functions, unit-tested in test/unit/desktop-analysis.test.ts.
 */
import type { ModelFacts, Phase, ProfileResult, Sample } from "./native";
import { npuActivityObservation } from "./npu";
import { currentOs, type Os } from "./platform";

export type Verdict = "measured" | "consistent" | "not observed" | "unknown";

/** A number worth reading at a glance, alongside the sentence that explains it. */
export interface Figure {
  label: string;
  value: string;
  unit?: string;
}

export interface Observation {
  id: string;
  title: string;
  verdict: Verdict;
  evidence: string;
  /** True when the observation describes something that slows the workload down (shown as a warning). */
  concern?: boolean;
  /** The one or two numbers that carry it. */
  figures?: Figure[];
}

export interface PhaseStat {
  phase: Phase["name"];
  mean: number | null;
  max: number | null;
}

function idx(r: ProfileResult, id: string): number {
  return r.catalog.metrics.findIndex((m) => m.id === id);
}

function inPhase(samples: Sample[], p: Phase): Sample[] {
  return samples.filter((s) => s.tMs >= p.startMs && s.tMs <= p.endMs);
}

export function phaseOf(r: ProfileResult, name: Phase["name"]): Phase | undefined {
  return r.phases.find((p) => p.name === name);
}

export function stat(r: ProfileResult, id: string, name: Phase["name"]): PhaseStat {
  const i = idx(r, id);
  const p = phaseOf(r, name);
  if (i < 0 || !p) return { phase: name, mean: null, max: null };
  const v = inPhase(r.samples, p)
    .map((s) => s.values[i])
    .filter((x): x is number => x !== null && x !== undefined);
  if (!v.length) return { phase: name, mean: null, max: null };
  return { phase: name, mean: v.reduce((a, b) => a + b, 0) / v.length, max: Math.max(...v) };
}

/** ∫ rate dt over a phase, for a metric in units per second (for example MB/s → MB). */
export function integrate(r: ProfileResult, id: string, name: Phase["name"]): number | null {
  const i = idx(r, id);
  const p = phaseOf(r, name);
  if (i < 0 || !p) return null;
  const pts = r.samples.filter((s) => s.values[i] !== null && s.values[i] !== undefined);
  if (pts.length < 2) return null;
  let total = 0;
  for (let k = 1; k < pts.length; k++) {
    const a = Math.max(pts[k - 1]!.tMs, p.startMs);
    const b = Math.min(pts[k]!.tMs, p.endMs);
    // A rate (PDH's on Windows, a counter's difference on Linux) is the average over the interval that ends at the sample.
    if (b > a) total += pts[k]!.values[i]! * ((b - a) / 1e3);
  }
  return total;
}

/** Weight bytes read per decoded token: every matrix once, plus one embedding row. */
export function weightBytesPerToken(f: ModelFacts): number {
  return f.opBytes.attn + f.opBytes.ffn + f.opBytes.head + (f.vocab ? f.opBytes.embed / f.vocab : 0);
}

const fmt = (x: number, d = 3) => (Number.isFinite(x) ? Number(x.toPrecision(d)).toString() : "–");

/** Why the catalogue lists a reading as unavailable: the first entry whose label matches. */
function unavailableReason(r: ProfileResult, label: RegExp): string | null {
  return r.catalog.unavailable.find((u) => label.test(u.label))?.reason ?? null;
}

/** `opts.os` is the OS the sentences are worded for; the one the app runs on unless given. */
export function observe(r: ProfileResult, facts: ModelFacts | null, opts: { streamGBs?: number | null; fileBytes?: number | null; os?: Os } = {}): Observation[] {
  const out: Observation[] = [];
  const os = opts.os ?? currentOs();
  const linux = os === "linux";
  const e = r.engine;
  const loaded = r.loaded.find((m) => m.name === r.model);

  /* Where the model ran */
  if (loaded && loaded.sizeBytes > 0) {
    const gpu = loaded.sizeVramBytes / loaded.sizeBytes;
    out.push({
      id: "placement",
      title: gpu > 0.99 ? "The model ran on the GPU" : gpu < 0.01 ? "The model ran on the CPU" : "The model was split between CPU and GPU",
      verdict: "measured",
      evidence: `Ollama reports ${fmt(loaded.sizeBytes / 1e9)} GB loaded, ${fmt(gpu * 100, 2)}% of it in GPU memory.`,
      figures: [
        { label: "Loaded", value: fmt(loaded.sizeBytes / 1e9), unit: "GB" },
        { label: "In GPU memory", value: fmt(gpu * 100, 2), unit: "%" },
      ],
    });
  } else
    out.push({ id: "placement", title: "Where the model ran", verdict: "unknown", evidence: "Ollama did not list the model as loaded after the run." });

  /* How llama.cpp ran: Ollama's log, cross-checked with the per-processor load */
  const cfg = r.engineConfig;
  if (cfg?.threads) {
    const cores = r.catalog.metrics.filter((m) => m.group === "core");
    const busy = cores.filter((m) => (stat(r, m.id, "decode").mean ?? 0) > 50).length;
    const isa = ["AVX512F", "AVX_VNNI", "AVX2"].filter((f) => cfg.features.includes(f)).join(", ");
    out.push({
      id: "threads",
      title: `llama.cpp ran on ${cfg.threads} threads`,
      verdict: "measured",
      evidence:
        `Ollama's log${cfg.fromThisRun ? "" : " (from an earlier load of this model)"}: ${cfg.threads} threads of ${cfg.hardwareThreads ?? "?"} logical processors, ggml's "${cfg.cpuBackend ?? "?"}" CPU build${isa ? ` (${isa})` : ""}` +
        `${cfg.repackMib ? `, with ${fmt(cfg.repackMib / 1024)} GiB of weights repacked for its interleaved kernels` : ""}.` +
        (cores.length ? ` During decode ${busy} of ${cores.length} logical processors averaged more than half busy.` : ""),
      figures: [
        { label: "Threads", value: String(cfg.threads), unit: cfg.hardwareThreads ? `of ${cfg.hardwareThreads}` : undefined },
        ...(cores.length ? [{ label: "Busy in decode", value: String(busy), unit: `of ${cores.length}` }] : []),
      ],
    });
  }
  else if (!cfg && r.engineConfigNote)
    out.push({ id: "threads", title: "How llama.cpp ran", verdict: "unknown", evidence: `Ollama's log, which says how llama.cpp ran, could not be read: ${r.engineConfigNote}` });
  if (cfg?.igpuDropped)
    out.push({
      id: "igpu",
      title: "Ollama left the integrated GPU unused",
      verdict: "measured",
      evidence: `Its log at start-up: it set aside ${cfg.igpuDropped}. An integrated GPU shares the same memory as the CPU, so decode would gain only if the GPU reaches more of that bandwidth than the CPU does.`,
    });

  /* Decode: weights streamed per second */
  if (facts && e.decodeTps > 0) {
    const perTok = weightBytesPerToken(facts);
    const rate = (perTok * e.decodeTps) / 1e9;
    const bw = opts.streamGBs ?? null;
    out.push({
      id: "decode-bandwidth",
      title: bw && rate > 0.7 * bw ? "Decode streamed weights near the memory bandwidth" : "Decode weight streaming",
      verdict: bw && rate > 0.7 * bw ? "consistent" : "measured",
      evidence:
        `Each token reads ${fmt(perTok / 1e9)} GB of weights (from the model's tensor table); at ${fmt(e.decodeTps)} tok/s that is ${fmt(rate)} GB/s.` +
        (bw ? ` The measured streaming-read bandwidth of this PC is ${fmt(bw)} GB/s (${fmt((rate / bw) * 100, 2)}% of it), which is consistent with decode being limited by memory bandwidth.` : " Measure the CPU on the Measure screen to compare it with this PC's memory bandwidth."),
      figures: [
        { label: "Weights streamed", value: fmt(rate), unit: "GB/s" },
        ...(bw ? [{ label: "Of bandwidth", value: fmt((rate / bw) * 100, 2), unit: "%" }] : []),
      ],
    });
  }

  /* Energy */
  const pkgDecode = stat(r, "power.package", "decode").mean;
  const pkgBase = stat(r, "power.package", "baseline").mean;
  if (pkgDecode !== null && e.decodeTps > 0)
    out.push({
      id: "energy",
      title: "Energy per generated token (processor package)",
      verdict: "measured",
      evidence: `Package power averaged ${fmt(pkgDecode)} W during decode${pkgBase !== null ? ` (${fmt(pkgBase)} W before the request)` : ""}: ${fmt(pkgDecode / e.decodeTps)} J per token at ${fmt(e.decodeTps)} tok/s. RAPL covers the processor package only, not memory or the rest of the PC.`,
      figures: [
        { label: "Per token", value: fmt(pkgDecode / e.decodeTps), unit: "J" },
        { label: "During decode", value: fmt(pkgDecode), unit: "W" },
      ],
    });
  else
    out.push({
      id: "energy",
      title: "Energy per generated token",
      verdict: "unknown",
      evidence: linux ? (unavailableReason(r, /^CPU package power/i) ?? "This PC does not report processor power to Linux.") : "This PC does not report processor power to Windows.",
    });

  /* CPU clock during decode */
  const fBase = stat(r, "cpu.freq", "baseline").mean;
  const fDec = stat(r, "cpu.freq", "decode").mean;
  const uDec = stat(r, "cpu.util", "decode").mean;
  if (fBase !== null && fDec !== null) {
    const drop = (fBase - fDec) / fBase;
    out.push({
      id: "clock",
      title: drop > 0.1 ? "CPU clocks fell during decode" : "CPU clocks during decode",
      verdict: drop > 0.1 ? "consistent" : "measured",
      concern: drop > 0.1,
      evidence: `Average effective clock ${fmt(fBase)} GHz before the request and ${fmt(fDec)} GHz during decode${uDec !== null ? `, with ${fmt(uDec, 2)}% CPU utilisation` : ""}.${drop > 0.1 ? " A busy all-core load runs at lower turbo clocks; that limits compute-bound phases (prefill) more than memory-bound decode." : ""}`,
      figures: [
        { label: "Before", value: fmt(fBase), unit: "GHz" },
        { label: "During decode", value: fmt(fDec), unit: "GHz" },
      ],
    });
  }

  /* Loading: from disk or from the file cache */
  const load = phaseOf(r, "load");
  const readMB = integrate(r, "disk.read", "load");
  if (load && readMB !== null && load.endMs - load.startMs > 200) {
    const file = opts.fileBytes ?? null;
    const share = file ? (readMB * 1e6) / file : null;
    out.push({
      id: "load-source",
      title: share !== null && share > 0.5 ? "The model was read from disk while loading" : "Loading read little from disk",
      verdict: share === null ? "measured" : "consistent",
      evidence: `${fmt(readMB)} MB were read from disk during the ${fmt((load.endMs - load.startMs) / 1e3)} s load phase${file ? `; the model file is ${fmt(file / 1e6)} MB` : ""}.${share !== null && share < 0.5 ? ` Most of the file came from ${linux ? "Linux's page cache" : "Windows' file cache"} in RAM, which is why a second load is faster.` : ""} Disk counters cover every process, not only Ollama.`,
      figures: [
        { label: "Read from disk", value: fmt(readMB), unit: "MB" },
        { label: "Load phase", value: fmt((load.endMs - load.startMs) / 1e3), unit: "s" },
      ],
    });
  }

  /* Memory pressure */
  const fault = stat(r, "mem.hard_faults", "decode").mean;
  const faultBase = stat(r, "mem.hard_faults", "baseline").mean;
  const availLoad = stat(r, "mem.available", "decode").mean;
  if (fault !== null) {
    const pressured = fault > 500 && fault > 3 * (faultBase ?? 0);
    // The catalogue's unit: pages/s on Windows (PDH's Pages/sec), faults/s on Linux (the kernel's pgmajfault).
    const unit = r.catalog.metrics.find((m) => m.id === "mem.hard_faults")?.unit || "/s";
    const avail = availLoad !== null ? `, with ${fmt(availLoad)} GB of RAM available` : "";
    out.push({
      id: "memory-pressure",
      title: pressured ? "Memory pressure during decode" : "No memory pressure during decode",
      verdict: pressured ? "consistent" : "not observed",
      concern: pressured,
      evidence: linux
        ? `Major page faults averaged ${fmt(fault)} ${unit} during decode (${fmt(faultBase ?? NaN)} ${unit} before)${avail}.${pressured ? " Each one waits for a page read from disk, from swap or from a file mapped into memory such as the model, which slows anything that touches that memory, including model weights." : ""}`
        : `Hard page faults averaged ${fmt(fault)}/s during decode (${fmt(faultBase ?? NaN)}/s before)${avail}.${pressured ? " Paging to disk slows anything that touches the paged memory, including model weights." : ""}`,
      figures: [
        linux ? { label: "Major faults", value: fmt(fault), unit } : { label: "Hard faults", value: fmt(fault), unit: "/s" },
        ...(availLoad !== null ? [{ label: "RAM available", value: fmt(availLoad), unit: "GB" }] : []),
      ],
    });
  }

  /* Thermal throttling */
  const throttles = r.catalog.metrics.filter((m) => m.id.endsWith(".throttle"));
  if (throttles.length) {
    const any = throttles.some((m) => ["load", "prefill", "decode"].some((p) => (stat(r, m.id, p as Phase["name"]).max ?? 0) > 0));
    // On Linux the counters come from the processor through the kernel; their source names the files.
    const sources = [...new Set(throttles.map((m) => m.source).filter(Boolean))].join("; ");
    out.push({
      id: "thermal",
      title: any ? `The ${linux ? "processor" : "firmware"} reported throttling during the run` : `No ${linux ? "throttling reported" : "firmware throttling"} during the run`,
      verdict: any ? "consistent" : "not observed",
      concern: any,
      evidence: linux
        ? `From ${sources || "the kernel's throttling counters"}. Any time spent throttled counts; they cover what the processor reports to the kernel, not every clock limit.`
        : "From the ACPI thermal zones' throttle-reason flags. They cover what the firmware reports, not every clock limit.",
    });
  } else
    out.push({
      id: "thermal",
      title: "Thermal throttling",
      verdict: "unknown",
      evidence: linux ? (unavailableReason(r, /throttl/i) ?? "This PC reports no throttling counters to Linux.") : "This PC exposes no ACPI thermal zones.",
    });

  /* The NPU: what it did, measured rather than assumed */
  for (const a of r.npu ?? []) out.push({ id: `npu-${a.luid}`, ...npuActivityObservation(a, os) });

  return out;
}
