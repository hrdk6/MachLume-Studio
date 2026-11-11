import { describe, expect, it } from "vitest";
import { observe } from "../../src/desktop/analysis";
import type { Catalog, NpuActivity, NpuBenchOutput, NpuInfo, NpuResult, NpuRuntimes, ProfileResult } from "../../src/desktop/native";
import {
  benchFor,
  bestCompute,
  bestStreaming,
  detectedStage,
  executionStage,
  linuxNpuDriver,
  npuAccessNote,
  npuActivityObservation,
  npuMetrics,
  npuNotFound,
  peaks,
  telemetryStage,
} from "../../src/desktop/npu";

const LUID = "luid_0x00000000_0x0000fd7a";

/** The Intel AI Boost as discovery reports it on the development PC. */
function npu(over: Partial<NpuInfo> = {}): NpuInfo {
  return {
    name: "Intel(R) AI Boost",
    vendor: "Intel",
    vendorId: 0x8086,
    deviceId: 0x7d1d,
    subsystem: "17aa:381d",
    revision: 5,
    kind: "npu",
    generation: "Meteor Lake generation",
    instanceId: "PCI\\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05\\3&11583659&0&58",
    hardwareIds: ["PCI\\VEN_8086&DEV_7D1D&SUBSYS_381D17AA&REV_05"],
    luid: LUID,
    driver: { provider: "Intel Corporation", version: "32.0.100.4778", date: "2026-04-28", inf: "oem98.inf", service: "npu" },
    status: "working",
    statusDetail: "The driver is loaded and the device is started.",
    problemCode: null,
    dedicatedMemoryBytes: 0,
    sharedMemoryBytes: 9446683361,
    identifiedBy: ["Windows device class ComputeAccelerator (Neural processors)", "PCI ID 8086:7D1D is an NPU in Intel's own driver (Meteor Lake generation)", "DXCore hardware type NPU, declared by the driver"],
    dxAttributes: ["D3D12 machine learning (DirectML)"],
    publishedPeak: { tops: 13, precision: "INT8", processor: "Intel Core Ultra 5 225H", source: "https://www.intel.com/content/www/us/en/products/compare.html?productIds=241749", checked: "2026-10-25" },
    ...over,
  };
}

const catalog: Catalog = {
  intervalMs: 500,
  metrics: [
    { id: `npu.${LUID}.util`, label: "Intel(R) AI Boost busy", group: "npu", unit: "%", source: "DXCore", note: null },
    { id: `npu.${LUID}.mem.shared`, label: "Intel(R) AI Boost shared memory in use", group: "npu-memory", unit: "GB", source: "DXCore", note: null },
    { id: "gpu.luid_0x00000000_0x0000f8ad.util", label: "GPU busiest engine", group: "gpu", unit: "%", source: "PDH", note: null },
  ],
  unavailable: [
    { label: "Intel(R) AI Boost clock", group: "npu", source: "DXCore", reason: "The NPU's driver does not support DXCore's engine frequency query." },
    { label: "Intel(R) AI Boost temperature", group: "npu", source: "DXCore", reason: "The NPU's driver does not support DXCore's temperature query." },
    { label: "Intel(R) AI Boost power", group: "npu", source: "DXCore", reason: "No NPU domain." },
    { label: "CPU die temperature and fan speed", group: "thermal", source: "EC", reason: "Needs a kernel driver." },
  ],
};

function result(over: Partial<NpuResult>): NpuResult {
  return {
    id: "npu-gemm-2048",
    label: "Matrix multiply 2048×2048×2048 (f16)",
    kind: "compute",
    status: "ok",
    error: null,
    executedOn: "NPU",
    compiler: "plugin",
    compileMs: 780,
    firstMs: 23,
    latency: { median: 6.06, min: 5.9, max: 7, mean: 6.1, cv: 0.02, n: 240 },
    inferences: 240,
    ops: 2 * 2048 ** 3,
    weightBytes: 2048 * 2048 * 2,
    gops: 2834,
    weightGbs: 1.38,
    npuBusyMs: 6.13,
    ownBusyMs: 6.13,
    busyShare: 0.97,
    deviceGops: 2800,
    maxRelErr: 0.0004,
    checkOk: true,
    ...over,
  };
}

const runtimes: NpuRuntimes = {
  name: "Intel(R) AI Boost",
  luid: LUID,
  checks: [
    { id: "directml", label: "DirectML (Direct3D 12)", status: "unavailable", detail: "Direct3D 12 cannot open this NPU.", facts: [] },
    { id: "level-zero", label: "Intel Level Zero NPU driver", status: "ready", detail: "Level Zero answers.", facts: [] },
    { id: "openvino", label: "OpenVINO", status: "ready", detail: "OpenVINO sees this NPU.", facts: [] },
  ],
  openvino: {
    version: "2026.4.1-22982-e213a147257-releases/2026/4",
    dir: "C:\\openvino\\libs",
    deviceName: "Intel(R) AI Boost",
    architecture: "3720",
    gops: [
      ["f16", 6553.6],
      ["i8", 13107.2],
      ["u8", 13107.2],
    ],
    driverVersion: "1004778",
    luid: LUID,
    memoryBytes: 8589934592,
  },
  tookMs: 217,
};

function bench(results: NpuResult[], verified = true): NpuBenchOutput {
  return { results, npu: runtimes, compilerNote: null, verified, startedWallMs: Date.UTC(2026, 9, 25), totalMs: 13000, cancelled: false };
}

describe("NPU stages", () => {
  it("detection depends on the driver, not only on the device being present", () => {
    expect(detectedStage(npu())).toMatchObject({ lamp: "ok", title: "Detected" });
    expect(detectedStage(npu()).detail).toContain("3 sources identify it");
    const none = detectedStage(npu({ status: "no-driver", statusDetail: "No driver is installed for this device.", luid: null }), "windows");
    expect(none.lamp).toBe("bad");
    expect(none.title).toBe("Found, but no driver");
    expect(none.detail).toBe("3 sources identify it. No driver is installed for this device. Install the NPU driver from the PC or processor maker.");
    expect(detectedStage(npu({ status: "disabled" })).lamp).toBe("warn");
  });

  it("on Linux, names the kernel driver and firmware an NPU without a driver needs", () => {
    const intel = detectedStage(npu({ status: "no-driver", statusDetail: "No kernel driver is bound to this PCI device.", luid: null }), "linux");
    expect(intel.detail).toBe(
      "3 sources identify it. No kernel driver is bound to this PCI device. Linux runs it with the intel_vpu kernel driver (part of Linux since 6.3), which also needs the NPU's firmware from the linux-firmware package.",
    );
    expect(detectedStage(npu({ status: "no-driver", vendor: "AMD", statusDetail: "" }), "linux").detail).toContain("amdxdna kernel driver (part of Linux since 6.14)");
    expect(linuxNpuDriver("Qualcomm")).toBeNull();
  });

  it("live telemetry lists what is measured and what the driver does not report", () => {
    const m = npuMetrics(catalog, npu());
    expect(m.metrics.map((x) => x.group)).toEqual(["npu", "npu-memory"]);
    expect(m.unavailable).toHaveLength(3);
    const st = telemetryStage(catalog, npu(), "windows");
    expect(st.lamp).toBe("ok");
    expect(st.detail).toBe("Windows reports how busy it is and the memory it uses. Not reported by the driver: clock, temperature and power.");
    // An NPU without a DXCore adapter has no counters.
    const off = telemetryStage(catalog, npu({ luid: null }), "windows");
    expect(off.lamp).toBe("off");
  });

  it("on Linux, the counters are the kernel driver's", () => {
    const key = "pci_0000_00_0b_0";
    const linux: Catalog = {
      intervalMs: 500,
      metrics: [{ id: `npu.${key}.util`, label: "Intel(R) AI Boost busy", group: "npu", unit: "%", source: "/sys/class/accel/accel0/device/npu_busy_time_us", note: null }],
      unavailable: [],
    };
    expect(telemetryStage(linux, npu({ luid: key }), "linux").detail).toBe("The kernel driver reports how busy it is.");
    expect(telemetryStage({ ...linux, metrics: [] }, npu({ luid: key }), "linux").detail).toBe("The kernel driver reports no counters for this device.");
  });

  it("execution is only verified by a benchmark that ran on this NPU", () => {
    expect(executionStage(null, null).lamp).toBe("live");
    expect(executionStage(runtimes, null)).toMatchObject({ lamp: "warn", title: "Ready, not yet run" });
    const done = executionStage(runtimes, bench([result({})]), "windows");
    expect(done).toMatchObject({ lamp: "ok", title: "Ran work, verified" });
    expect(done.detail).toContain("Windows counted 1.47 s of NPU time for MachLume Studio.");
    // Linux counts the whole device's time, not each program's: the sentence says so.
    const linux = executionStage(runtimes, bench([result({ ownBusyMs: null })]), "linux");
    expect(linux.lamp).toBe("ok");
    expect(linux.detail).toContain("the kernel driver counted 1.47 s of NPU time while they ran, from every program (it does not count per program).");
    // A run without Windows' confirmation is not "verified".
    expect(executionStage(runtimes, bench([result({})], false)).lamp).toBe("warn");
    // No runtime: the reason is the OpenVINO check's.
    const missing: NpuRuntimes = { ...runtimes, openvino: null, checks: [runtimes.checks[0]!, { id: "openvino", label: "OpenVINO", status: "not-installed", detail: "OpenVINO is not installed.", facts: [] }] };
    expect(executionStage(missing, null)).toMatchObject({ lamp: "off", detail: "OpenVINO is not installed." });
    // AMD and Qualcomm: the vendor runtime is named, not driven.
    const amd: NpuRuntimes = { ...runtimes, openvino: null, checks: [runtimes.checks[0]!, { id: "vendor", label: "AMD Ryzen AI Software", status: "not-supported", detail: "MachLume Studio does not drive it yet.", facts: [] }] };
    expect(executionStage(amd, null).detail).toBe("MachLume Studio does not drive it yet.");
  });

  it("a benchmark from another NPU does not count for this one", () => {
    const b = bench([result({})]);
    expect(benchFor(b, npu())).toBe(b);
    expect(benchFor(b, npu({ luid: "luid_0x00000000_0x00000001" }))).toBeNull();
  });
});

describe("NPU peaks", () => {
  const b = bench([
    result({}),
    result({ id: "npu-ffn-prefill", kind: "model", gops: 2540 }),
    result({ id: "npu-gemv-4096x8192", kind: "memory", gops: 49.3, weightGbs: 49.3 }),
    result({ id: "npu-ffn-decode", kind: "model", gops: 50.3, weightGbs: 50.3 }),
    result({ id: "npu-gemm-512x4096", gops: 9999, status: "failed" }),
  ]);

  it("picks the best compute and streaming results, ignoring failed ones", () => {
    expect(bestCompute(b)?.id).toBe("npu-gemm-2048");
    expect(bestStreaming(b)?.id).toBe("npu-ffn-decode");
    expect(bestCompute(null)).toBeNull();
  });

  it("labels every figure with where it comes from", () => {
    const p = peaks(npu(), runtimes, b);
    expect(p.map((x) => [x.kind, x.precision, Number(x.tops.toFixed(2))])).toEqual([
      ["published", "INT8", 13],
      ["runtime", "FP16", 6.55],
      ["runtime", "INT8", 13.11],
      ["measured", "FP16", 2.83],
    ]);
    expect(p[0]!.source).toBe("Intel Core Ultra 5 225H specification");
    expect(p[1]!.source).toBe("OpenVINO 2026.4.1 NPU plugin");
    // Without a published figure and without a run, only OpenVINO's figures remain.
    expect(peaks(npu({ publishedPeak: null }), runtimes, null).map((x) => x.kind)).toEqual(["runtime", "runtime"]);
  });
});

describe("NPU during a profiled run", () => {
  const a = (over: Partial<NpuActivity>): NpuActivity => ({ name: "Intel(R) AI Boost", luid: LUID, busyMs: 0, ollamaBusyMs: 0, ollamaProcesses: 2, windowMs: 12_400, ...over });

  it("says the NPU was idle when Windows counted no engine time", () => {
    const o = npuActivityObservation(a({}), "windows");
    expect(o.verdict).toBe("not observed");
    expect(o.title).toBe("The NPU was idle: this run did not use it");
    expect(o.evidence).toBe("Windows counted 0 ms of NPU engine time during the 12.4 s run, from DXCore's running-time counters for the Intel(R) AI Boost.");
  });

  it("on Linux, names the kernel driver's counter, which cannot tell programs apart", () => {
    expect(npuActivityObservation(a({}), "linux").evidence).toBe("The kernel driver counted 0 ms of NPU engine time during the 12.4 s run, from its busy-time counter for the Intel(R) AI Boost.");
    const busy = npuActivityObservation(a({ busyMs: 300, ollamaBusyMs: null }), "linux");
    expect(busy.title).toBe("The NPU worked, but not for Ollama");
    expect(busy.evidence).toBe("The kernel driver counted 300 ms of NPU engine time during the 12.4 s run, but cannot say which program used it.");
    expect(npuActivityObservation(a({ busyMs: null }), "linux").evidence).toBe("The kernel driver reports no running time for this NPU.");
  });

  it("attributes NPU time to Ollama only when Windows does", () => {
    expect(npuActivityObservation(a({ busyMs: 300, ollamaBusyMs: 290 })).title).toBe("Ollama used the NPU");
    const other = npuActivityObservation(a({ busyMs: 300, ollamaBusyMs: 0 }));
    expect(other.title).toBe("The NPU worked, but not for Ollama");
    expect(other.evidence).toContain("none of it from Ollama's 2 processes");
    expect(npuActivityObservation(a({ busyMs: 300, ollamaBusyMs: null })).evidence).toContain("cannot say which program");
    expect(npuActivityObservation(a({ busyMs: null })).verdict).toBe("unknown");
    expect(npuActivityObservation(a({ busyMs: null }), "windows").evidence).toBe("Windows reports no running time for this NPU.");
  });

  it("appears among a run's observations, and not for older sessions", () => {
    const base: ProfileResult = {
      model: "llama3:latest",
      ollamaVersion: "0.12.0",
      requestMs: 0,
      firstTokenMs: 1000,
      doneMs: 12_400,
      engine: { loadMs: 0, promptTokens: 40, promptMs: 800, evalTokens: 64, evalMs: 5000, totalMs: 6000, decodeTps: 12.6, prefillTps: 50 },
      phases: [],
      loaded: [],
      outputChars: 300,
      catalog: { intervalMs: 500, metrics: [], unavailable: [] },
      samples: [],
    };
    expect(observe(base, null).some((o) => o.id.startsWith("npu-"))).toBe(false);
    const obs = observe({ ...base, npu: [a({})] }, null).find((o) => o.id === `npu-${LUID}`);
    expect(obs?.verdict).toBe("not observed");
  });
});

describe("no NPU found", () => {
  const expected = { processor: "Intel Core Ultra 5 225H", tops: 13, precision: "INT8" };

  it("on Windows, points to the firmware setup and Device Manager", () => {
    const w = npuNotFound(expected, "windows");
    expect(w.title).toBe("No NPU found, but this processor has one");
    expect(w.text).toBe(
      "The Intel Core Ultra 5 225H specification lists an NPU (13 TOPS INT8), but Windows reports none. It may be turned off in the firmware setup (BIOS or UEFI), or its driver may be missing: check Device Manager under Neural processors and System devices.",
    );
    expect(w.checked).toMatch(/^Checked: DXCore adapters of hardware type NPU, Plug and Play devices/);
    expect(npuNotFound(null, "windows")).toMatchObject({ title: null, text: "This PC has no NPU that Windows reports." });
  });

  it("on Linux, points to the kernel driver, its firmware and /dev/accel", () => {
    const l = npuNotFound(expected, "linux");
    expect(l.text).toContain("but Linux reports none.");
    expect(l.text).toContain("appears under /dev/accel once its kernel driver (intel_vpu for Intel, amdxdna for AMD) and that driver's firmware are loaded.");
    expect(l.checked).toBe("Checked: PCI devices against the NPU IDs in Linux's intel_vpu and amdxdna drivers, and /sys/class/accel.");
    expect(npuNotFound(null, "linux").text).toBe("This PC has no NPU that Linux reports.");
    for (const t of [l.text, l.checked]) expect(t).not.toMatch(/Windows|DXCore|Device Manager/);
  });

  it("names the render group only on Linux", () => {
    expect(npuAccessNote("linux")).toContain("render group");
    expect(npuAccessNote("windows")).toBeNull();
  });
});
