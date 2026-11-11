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
  /** The kernel driver, on Linux ("i915", "nvidia"). */
  driver?: string;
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
  /** The OS the native side reports; Windows when absent. */
  os?: "windows" | "linux";
  /** How the app was installed, as getBundleType answers ("nsis" when absent on Windows, "appimage" on Linux). */
  bundle?: "nsis" | "appimage" | "deb" | "rpm" | null;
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

/**
 * A Linux laptop as the native side reports it there: PCI addresses as adapter keys, the kernel's engine
 * names, NVML for the NVIDIA GPU, package power unavailable (RAPL is root-only), a hybrid CPU, and an NPU
 * found through /sys/class/accel.
 */
export const LINUX: Scenario = {
  id: "linux-intel-nvidia",
  os: "linux",
  bundle: "appimage",
  cpu: { vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 7 155H" },
  gpus: [
    { name: "Intel Arc Graphics", vendor: "Intel", vendorId: 0x8086, deviceId: 0x7d55, luid: "pci_0000_00_02_0", integrated: true, driver: "i915" },
    { name: "NVIDIA GeForce RTX 4060 Laptop GPU", vendor: "NVIDIA", vendorId: 0x10de, deviceId: 0x28e0, luid: "pci_0000_01_00_0", driver: "nvidia" },
  ],
  npus: [{ name: "Intel AI Boost", vendor: "Intel", vendorId: 0x8086, deviceId: 0x7d1d, luid: "pci_0000_00_0b_0" }],
  names: { cpu: "Intel® Core™ Ultra 7 155H", gpus: ["Intel Arc Graphics", "NVIDIA GeForce RTX 4060 Laptop GPU"], npus: ["Intel AI Boost"] },
  cpuLabel: "Intel® Core™ Ultra 7 155H",
};

/** The reason the native side gives on Linux for RAPL power (telemetry/linux.rs). */
export const RAPL_REASON =
  "Linux lets only root read the processor's energy counters (RAPL) since a 2020 security fix (CVE-2020-8694); MachLume Studio runs without root, so it does not read them; docs/LINUX.md explains how to give your account read access and what that exposes.";

/** What discovery and telemetry would report on the scenario's PC, in the native side's shapes (desktop/native.ts). */
export function fixture(s: Scenario) {
  const linux = s.os === "linux";
  const hw = {
    os: linux ? "Ubuntu 24.04.1 LTS (Linux 6.8.0-49-generic)" : "Windows 11 25H2 (build 26200)",
    platform: linux ? "linux" : "windows",
    cpu: linux
      ? {
          vendor: s.cpu.vendor,
          brand: s.cpu.brand,
          physicalCores: 16,
          logicalProcessors: 22,
          coreClasses: [
            { efficiencyClass: 1, cores: 6, logicalProcessors: 12 },
            { efficiencyClass: 0, cores: 10, logicalProcessors: 10 },
          ],
          logicalClasses: [...Array(12).fill(1), ...Array(10).fill(0)],
          logicalIds: Array.from({ length: 22 }, (_, i) => String(i)),
          caches: [{ level: 2, kind: "unified", sizeBytes: 2 << 20, count: 8 }],
          features: ["SSE4.2", "AVX2", "FMA", "AVX-VNNI"],
          defaultThreads: 6,
        }
      : {
          vendor: s.cpu.vendor,
          brand: s.cpu.brand,
          physicalCores: 8,
          logicalProcessors: 16,
          coreClasses: [{ efficiencyClass: 0, cores: 8, logicalProcessors: 16 }],
          logicalClasses: Array(16).fill(0),
          caches: [{ level: 2, kind: "unified", sizeBytes: 1 << 20, count: 8 }],
          features: ["SSE4.2", "AVX2", "FMA"],
          defaultThreads: 8,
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
      driver: g.driver ?? null,
    })),
    npus: (s.npus ?? []).map((n) => ({
      name: n.name,
      vendor: n.vendor,
      vendorId: n.vendorId,
      deviceId: n.deviceId,
      subsystem: null,
      revision: null,
      kind: n.kind ?? "npu",
      generation: linux ? "Meteor Lake generation" : null,
      instanceId: linux ? "0000:00:0b.0" : null,
      hardwareIds: [],
      luid: n.luid,
      driver: linux
        ? { provider: "Linux kernel", version: "6.8.0-49-generic", date: null, inf: null, service: "intel_vpu" }
        : { provider: n.vendor, version: "1.0.0.0", date: "2026-01-01", inf: null, service: null },
      status: "working",
      statusDetail: linux ? "The intel_vpu driver runs it, and this account can open /dev/accel/accel0." : "",
      problemCode: null,
      dedicatedMemoryBytes: null,
      sharedMemoryBytes: linux ? null : 8e9,
      identifiedBy: linux ? ["Its PCI ID 8086:7d1d is an NPU in the list of Linux's intel_vpu driver.", "The kernel bound intel_vpu to it and created /dev/accel/accel0."] : ["DXCore"],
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
  m("mem.hard_faults", "Hard page faults", "memory", linux ? "faults/s" : "pages/s");
  const unavailable: { label: string; group: string; source: string; reason: string }[] = [];
  if (linux) {
    m("mem.pressure", "Memory pressure (PSI)", "memory", "%");
    for (const [label, domain] of [
      ["CPU package power", "intel-rapl:0"],
      ["CPU core power", "intel-rapl:0:0"],
      ["Integrated GPU power", "intel-rapl:0:1"],
    ])
      unavailable.push({ label: label!, group: "power", source: `/sys/class/powercap/${domain}/energy_uj`, reason: RAPL_REASON });
    m("thermal.cpu_package.temp", "CPU package temperature", "thermal", "°C");
    m("thermal.zone0.temp", "Thermal zone 0 (acpitz)", "thermal", "°C");
    m("thermal.cpu.throttle", "CPU thermal throttling", "thermal", "%");
    m("thermal.fan1.rpm", "Fan 1 (thinkpad)", "thermal", "RPM");
  }
  for (const g of s.gpus.filter((x) => !x.software)) {
    if (linux) {
      // i915: the device's busy share (RC6) and the user's programs' engine time; NVIDIA: NVML.
      m(`gpu.${g.luid}.util`, `${g.name} busy`, "gpu", "%");
      if (g.driver === "i915") {
        for (const e of ["render", "copy", "video", "video-enhance"]) m(`gpu.${g.luid}.${e}`, `${g.name} ${e} (your programs)`, "gpu", "%");
        m(`gpu.${g.luid}.mem.shared`, `${g.name} memory in use (your programs)`, "gpu-memory", "GB");
      } else {
        m(`gpu.${g.luid}.mem.dedicated`, `${g.name} dedicated memory in use`, "gpu-memory", "GB");
        m(`gpu.${g.luid}.temp`, `${g.name} temperature`, "gpu-sensor", "°C");
        m(`gpu.${g.luid}.power`, `${g.name} power`, "gpu-sensor", "W");
      }
      m(`gpu.${g.luid}.clock`, `${g.name} clock`, "gpu-sensor", "MHz");
      continue;
    }
    for (const e of ["3d", "compute", "copy"]) m(`gpu.${g.luid}.${e}`, `${g.name} ${e}`, "gpu", "%");
    m(`gpu.${g.luid}.util`, `${g.name} busiest engine`, "gpu", "%");
    m(`gpu.${g.luid}.mem.dedicated`, `${g.name} dedicated memory in use`, "gpu-memory", "GB");
    m(`gpu.${g.luid}.mem.shared`, `${g.name} shared memory in use`, "gpu-memory", "GB");
  }
  for (const n of (s.npus ?? []).filter((x) => (x.kind ?? "npu") === "npu")) {
    m(`npu.${n.luid}.util`, `${n.name} busy`, "npu", "%");
    if (linux) m(`npu.${n.luid}.clock`, `${n.name} clock`, "npu", "MHz");
    else m(`npu.${n.luid}.mem.shared`, `${n.name} shared memory in use`, "npu-memory", "GB");
  }
  m("disk.read", "Disk read", "disk", "MB/s");
  m("disk.write", "Disk write", "disk", "MB/s");
  m("net.rx", "Network received", "network", "MB/s");
  m("net.tx", "Network sent", "network", "MB/s");
  m("app.collector", "Collector time per sample", "app", "ms");
  return { hw, catalog: { metrics, unavailable, intervalMs: 500 }, bundle: s.bundle === undefined ? (linux ? "appimage" : "nsis") : s.bundle, linux };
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
    const { hw, catalog, update, bundle, linux } = data;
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
      npu_runtimes: linux
        ? {
            name: "Intel AI Boost",
            luid: "pci_0000_00_0b_0",
            checks: [
              { id: "level-zero", label: "Intel Level Zero NPU driver", status: "ready", detail: "Intel's NPU driver answers through Level Zero.", facts: [] },
              { id: "openvino", label: "OpenVINO", status: "not-installed", detail: "Not installed in this test.", facts: [] },
            ],
            openvino: null,
            tookMs: 1,
          }
        : { name: "", luid: null, checks: [{ id: "openvino", label: "OpenVINO", status: "not-installed", detail: "Not installed in this test.", facts: [] }], openvino: null, tookMs: 1 },
      "plugin:updater|check": update,
      "plugin:app|bundle_type": bundle,
      restart_app: null,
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
