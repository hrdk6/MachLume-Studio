/**
 * Fixture PCs for the desktop screens: what hardware discovery and telemetry would report on each,
 * in the native side's shapes (desktop/native.ts), and a stand-in for Tauri's IPC that answers from
 * them. Used by desktop-parts.spec.ts.
 */
import type { Page } from "@playwright/test";

export interface Gpu {
  name: string;
  vendor: string;
  vendorId: number;
  deviceId: number;
  luid: string;
  integrated?: boolean;
  software?: boolean;
}
export interface Npu {
  name: string;
  vendor: string;
  vendorId: number;
  deviceId: number;
  luid: string;
  kind?: "npu" | "accelerator";
}
export interface Scenario {
  id: string;
  cpu: { vendor: string; brand: string };
  gpus: Gpu[];
  npus?: Npu[];
  /** Each part's exact name on the Hardware screen, in discovery's order. */
  names: { cpu: string; gpus: string[]; npus?: string[] };
  /** The processor's tile label. */
  cpuLabel: string;
}

const L = (n: number) => `luid_0x00000000_0x${n.toString(16).padStart(8, "0")}`;
const SOFTWARE: Gpu = { name: "Microsoft Basic Render Driver", vendor: "Microsoft", vendorId: 0x1414, deviceId: 0x8c, luid: L(0xa1b2), software: true };
const ARC: Gpu = { name: "Intel(R) Arc(TM) 130T GPU (8GB)", vendor: "Intel", vendorId: 0x8086, deviceId: 0x7d51, luid: L(0xf8ad), integrated: true };
const AI_BOOST: Npu = { name: "Intel(R) AI Boost", vendor: "Intel", vendorId: 0x8086, deviceId: 0xad1d, luid: L(0xfd7a) };

export const SCENARIOS: Scenario[] = [
  {
    id: "1-intel-integrated",
    cpu: { vendor: "GenuineIntel", brand: "11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz" },
    gpus: [{ name: "Intel(R) Iris(R) Xe Graphics", vendor: "Intel", vendorId: 0x8086, deviceId: 0x9a49, luid: L(0x1001), integrated: true }],
    names: { cpu: "11th Gen Intel® Core™ i7-1165G7 @ 2.80GHz", gpus: ["Intel® Iris® Xe Graphics"] },
    cpuLabel: "11th Gen Intel® Core™ i7-1165G7",
  },
  {
    id: "2-intel-arc",
    cpu: { vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" },
    gpus: [ARC],
    npus: [AI_BOOST],
    names: { cpu: "Intel® Core™ Ultra 5 225H", gpus: ["Intel® Arc™ 130T GPU (8GB)"], npus: ["Intel® AI Boost"] },
    cpuLabel: "Intel® Core™ Ultra 5 225H",
  },
  {
    id: "3-amd-nvidia",
    cpu: { vendor: "AuthenticAMD", brand: "AMD Ryzen 9 7950X 16-Core Processor" },
    gpus: [{ name: "NVIDIA GeForce RTX 4080", vendor: "NVIDIA", vendorId: 0x10de, deviceId: 0x2704, luid: L(0x2001) }],
    names: { cpu: "AMD Ryzen 9 7950X 16-Core Processor", gpus: ["NVIDIA GeForce RTX 4080"] },
    cpuLabel: "AMD Ryzen 9 7950X",
  },
  {
    id: "4-intel-radeon",
    cpu: { vendor: "GenuineIntel", brand: "13th Gen Intel(R) Core(TM) i7-13700K" },
    gpus: [{ name: "AMD Radeon RX 7800 XT", vendor: "AMD", vendorId: 0x1002, deviceId: 0x747e, luid: L(0x3001) }],
    names: { cpu: "13th Gen Intel® Core™ i7-13700K", gpus: ["AMD Radeon RX 7800 XT"] },
    cpuLabel: "13th Gen Intel® Core™ i7-13700K",
  },
  {
    id: "5-unknown-gpu",
    cpu: { vendor: "GenuineIntel", brand: "12th Gen Intel(R) Core(TM) i5-12400" },
    gpus: [{ name: "Virtual Display Adapter", vendor: "Unknown", vendorId: 0x1234, deviceId: 0x1111, luid: L(0x4001) }],
    names: { cpu: "12th Gen Intel® Core™ i5-12400", gpus: ["Virtual Display Adapter"] },
    cpuLabel: "12th Gen Intel® Core™ i5-12400",
  },
  {
    id: "6-npu-generic-name",
    cpu: { vendor: "AuthenticAMD", brand: "AMD Ryzen 7 8840U w/ Radeon 780M Graphics" },
    gpus: [{ name: "AMD Radeon(TM) 780M Graphics", vendor: "AMD", vendorId: 0x1002, deviceId: 0x1900, luid: L(0x5001), integrated: true }],
    npus: [{ name: "NPU Compute Accelerator Device", vendor: "AMD", vendorId: 0x1022, deviceId: 0x1502, luid: L(0x5002) }],
    names: { cpu: "AMD Ryzen 7 8840U w/ Radeon 780M Graphics", gpus: ["AMD Radeon™ 780M Graphics"], npus: ["NPU Compute Accelerator Device"] },
    cpuLabel: "AMD Ryzen 7 8840U w/ Radeon 780M Graphics",
  },
  {
    id: "7-unknown-everything",
    cpu: { vendor: "", brand: "" },
    gpus: [{ name: "", vendor: "Unknown", vendorId: 0, deviceId: 0, luid: L(0x6001) }, SOFTWARE],
    npus: [{ name: "Compute Accelerator", vendor: "Unknown", vendorId: 0x1e3f, deviceId: 1, luid: L(0x6002), kind: "accelerator" }],
    names: { cpu: "CPU", gpus: ["Unnamed adapter", "Microsoft Basic Render Driver"], npus: ["Compute Accelerator"] },
    cpuLabel: "CPU",
  },
  {
    id: "8-several-gpus",
    cpu: { vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 9 285H" },
    gpus: [ARC, { name: "NVIDIA GeForce RTX 4070 Laptop GPU", vendor: "NVIDIA", vendorId: 0x10de, deviceId: 0x2860, luid: L(0x7001) }, SOFTWARE],
    npus: [AI_BOOST],
    names: { cpu: "Intel® Core™ Ultra 9 285H", gpus: ["Intel® Arc™ 130T GPU (8GB)", "NVIDIA GeForce RTX 4070 Laptop GPU", "Microsoft Basic Render Driver"], npus: ["Intel® AI Boost"] },
    cpuLabel: "Intel® Core™ Ultra 9 285H",
  },
  {
    id: "9-snapdragon",
    cpu: { vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" },
    gpus: [{ name: "Qualcomm(R) Adreno(TM) X1-85 GPU", vendor: "Qualcomm", vendorId: 0x4d4f4351, deviceId: 0x36334330, luid: L(0x8001), integrated: true }],
    npus: [{ name: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Hexagon(TM) NPU", vendor: "Qualcomm", vendorId: 0x4d4f4351, deviceId: 0x0d0a, luid: L(0x8002) }],
    names: { cpu: "Snapdragon® X Elite - X1E78100 - Qualcomm® Oryon™ CPU", gpus: ["Qualcomm® Adreno™ X1-85 GPU"], npus: ["Snapdragon® X Elite - X1E78100 - Qualcomm® Hexagon™ NPU"] },
    cpuLabel: "Snapdragon® X Elite - X1E78100 - Qualcomm® Oryon™",
  },
];

/** What discovery and telemetry would report on the scenario's PC, in the native side's shapes (desktop/native.ts). */
export function fixture(s: Scenario) {
  const hw = {
    os: "Windows 11 25H2 (build 26200)",
    cpu: {
      vendor: s.cpu.vendor,
      brand: s.cpu.brand,
      physicalCores: 8,
      logicalProcessors: 16,
      coreClasses: [{ efficiencyClass: 0, cores: 8, logicalProcessors: 16 }],
      logicalClasses: Array(16).fill(0),
      caches: [{ level: 2, kind: "unified", sizeBytes: 1 << 20, count: 8 }],
      features: ["SSE4.2", "AVX2", "FMA"],
    },
    memory: { totalBytes: 32e9, availableBytes: 20e9 },
    gpus: s.gpus.map((g) => ({
      name: g.name,
      vendorId: g.vendorId,
      deviceId: g.deviceId,
      luid: g.luid,
      dedicatedVideoMemory: g.integrated || g.software ? 0 : 16e9,
      sharedSystemMemory: 16e9,
      integrated: Boolean(g.integrated),
      software: Boolean(g.software),
      vendor: g.vendor,
    })),
    npus: (s.npus ?? []).map((n) => ({
      name: n.name,
      vendor: n.vendor,
      vendorId: n.vendorId,
      deviceId: n.deviceId,
      subsystem: null,
      revision: null,
      kind: n.kind ?? "npu",
      generation: null,
      instanceId: null,
      hardwareIds: [],
      luid: n.luid,
      driver: { provider: n.vendor, version: "1.0.0.0", date: "2026-01-01", inf: null, service: null },
      status: "working",
      statusDetail: "",
      problemCode: null,
      dedicatedMemoryBytes: null,
      sharedMemoryBytes: 8e9,
      identifiedBy: ["DXCore"],
      dxAttributes: [],
      publishedPeak: null,
    })),
    npuExpected: null,
    notes: [],
  };
  const metrics: { id: string; label: string; group: string; unit: string; source: string; note: null }[] = [];
  const m = (id: string, label: string, group: string, unit: string) => metrics.push({ id, label, group, unit, source: "fixture", note: null });
  m("cpu.util", "CPU utilisation", "cpu", "%");
  m("cpu.freq", "CPU effective frequency", "cpu", "GHz");
  m("mem.used_pct", "Memory in use", "memory", "%");
  m("mem.available", "Memory available", "memory", "GB");
  m("mem.hard_faults", "Hard page faults", "memory", "pages/s");
  for (const g of s.gpus.filter((x) => !x.software)) {
    for (const e of ["3d", "compute", "copy"]) m(`gpu.${g.luid}.${e}`, `${g.name} ${e}`, "gpu", "%");
    m(`gpu.${g.luid}.util`, `${g.name} busiest engine`, "gpu", "%");
    m(`gpu.${g.luid}.mem.dedicated`, `${g.name} dedicated memory in use`, "gpu-memory", "GB");
    m(`gpu.${g.luid}.mem.shared`, `${g.name} shared memory in use`, "gpu-memory", "GB");
  }
  for (const n of (s.npus ?? []).filter((x) => (x.kind ?? "npu") === "npu")) {
    m(`npu.${n.luid}.util`, `${n.name} busy`, "npu", "%");
    m(`npu.${n.luid}.mem.shared`, `${n.name} shared memory in use`, "npu-memory", "GB");
  }
  m("disk.read", "Disk read", "disk", "MB/s");
  m("disk.write", "Disk write", "disk", "MB/s");
  m("net.rx", "Network received", "network", "MB/s");
  m("net.tx", "Network sent", "network", "MB/s");
  m("app.collector", "Collector time per sample", "app", "ms");
  return { hw, catalog: { metrics, unavailable: [], intervalMs: 500 } };
}

/** What the update feed announces in a test, as the updater plugin hands it to the window. */
export interface UpdateAnswer {
  rid: number;
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  rawJson: Record<string, unknown>;
}

/**
 * Replaces Tauri's IPC: commands answer from the fixture, and telemetry streams a sample every interval.
 * The update feed announces `update`, or no newer version; a download streams its progress and stops
 * where the real app would close for the installer. Every command called is listed in `window.mockInvoked`.
 */
export async function mockNative(page: Page, s: Scenario, opts: { update?: UpdateAnswer | null } = {}) {
  await page.addInitScript((data) => {
    localStorage.setItem("machlume-studio:intro", "seen");
    const { hw, catalog, update } = data;
    const invoked: string[] = [];
    Object.assign(window, { mockInvoked: invoked });
    const callbacks = new Map<number, (m: unknown) => void>();
    let next = 1;
    const t0 = performance.now();
    const sample = (seq: number, tMs: number) => ({
      seq,
      tMs,
      wallMs: Date.now() - (performance.now() - t0 - tMs),
      values: catalog.metrics.map((m: { id: string; unit: string }, i: number) => (m.unit === "%" ? 20 + 15 * Math.sin(seq / 6 + i) : 1 + Math.abs(Math.sin(seq / 9 + i)))),
      collectorUs: 900,
    });
    const history = Array.from({ length: 60 }, (_, k) => sample(k, performance.now() - t0 - (60 - k) * 500));
    const answers: Record<string, unknown> = {
      hardware_info: hw,
      telemetry_catalog: catalog,
      telemetry_history: history,
      ollama_status: { running: false, version: null, models: [], loaded: [], error: "Ollama is not running." },
      sessions_list: [],
      npu_runtimes: { name: "", luid: null, checks: [{ id: "openvino", label: "OpenVINO", status: "not-installed", detail: "Not installed in this test.", facts: [] }], openvino: null, tookMs: 1 },
      "plugin:updater|check": update,
      "plugin:resources|close": null,
    };
    // The object @tauri-apps/api calls into; its presence is also what makes the app run as the desktop app.
    Object.assign(window, {
      ["__TAURI_INTERNALS__"]: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
        transformCallback(cb: (m: unknown) => void) {
          const id = next++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback(id: number) {
          callbacks.delete(id);
        },
        async invoke(cmd: string, args: Record<string, unknown>) {
          invoked.push(cmd);
          if (cmd === "plugin:updater|download_and_install") {
            // Three chunks, then the point where the real app closes and the installer starts.
            const id = (args.onEvent as { id: number }).id;
            const send = (index: number, message: unknown) => callbacks.get(id)?.({ index, message });
            send(0, { event: "Started", data: { contentLength: 3_000_000 } });
            for (let i = 1; i <= 3; i++) send(i, { event: "Progress", data: { chunkLength: 1_000_000 } });
            send(4, { event: "Finished" });
            return null;
          }
          if (cmd === "telemetry_subscribe") {
            const id = (args.onSample as { id: number }).id;
            let seq = 60;
            let index = 0;
            setInterval(() => callbacks.get(id)?.({ index: index++, message: sample(seq++, performance.now() - t0) }), 500);
            return null;
          }
          if (cmd in answers) return structuredClone(answers[cmd]);
          throw new Error(`${cmd} is not available in this test`);
        },
      },
    });
  }, { ...fixture(s), update: opts.update ?? null });
}
