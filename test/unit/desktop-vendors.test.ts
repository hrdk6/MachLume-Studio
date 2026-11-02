import { describe, expect, it } from "vitest";
import type { GpuAdapter, HardwareInfo, NpuInfo } from "../../src/desktop/native";
import { cpuMaker, cpuName, makersOf, prettyName, vendorOf } from "../../src/desktop/vendors";

function gpu(over: Partial<GpuAdapter>): GpuAdapter {
  return {
    name: "Intel(R) Arc(TM) 130T GPU (8GB)",
    vendorId: 0x8086,
    deviceId: 0x7d51,
    luid: "luid_0x00000000_0x0000f8ad",
    dedicatedVideoMemory: 134217728,
    sharedSystemMemory: 8589934592,
    integrated: true,
    software: false,
    vendor: "Intel",
    ...over,
  };
}

function npu(over: Partial<NpuInfo>): NpuInfo {
  return { vendor: "Intel", name: "Intel(R) AI Boost", kind: "npu", luid: "luid_0x00000000_0x0000fd7a", ...over } as NpuInfo;
}

const SOFTWARE = gpu({ name: "Microsoft Basic Render Driver", vendorId: 0x1414, deviceId: 0x8c, vendor: "Microsoft", software: true, luid: "luid_0x00000000_0x0000a1b2" });

/** A PC as discovery reports it. */
function pc(cpu: { vendor: string; brand: string }, gpus: GpuAdapter[], npus: NpuInfo[] = []): Pick<HardwareInfo, "cpu" | "gpus" | "npus"> {
  return { cpu: cpu as HardwareInfo["cpu"], gpus, npus };
}

describe("hardware makers", () => {
  it("maps the vendor names discovery reports, and nothing else", () => {
    expect(vendorOf("Intel")).toBe("intel");
    expect(vendorOf("AMD")).toBe("amd");
    expect(vendorOf("NVIDIA")).toBe("nvidia");
    expect(vendorOf("Qualcomm")).toBe("qualcomm");
    expect(vendorOf("Microsoft")).toBeNull();
    expect(vendorOf("Unknown")).toBeNull();
    expect(vendorOf(undefined)).toBeNull();
  });

  it("says who made the processor, and which source says so", () => {
    expect(cpuMaker({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" })).toEqual({ vendor: "intel", from: "CPUID" });
    expect(cpuMaker({ vendor: "AuthenticAMD", brand: "AMD Ryzen 7 7840HS w/ Radeon 780M Graphics" })).toEqual({ vendor: "amd", from: "CPUID" });
  });

  it("reads a Snapdragon from its brand string when CPUID has no vendor (x64 emulation on Arm)", () => {
    expect(cpuMaker({ vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" })).toEqual({ vendor: "qualcomm", from: "brand" });
  });

  it("never guesses: unknown, missing or conflicting sources leave the maker unknown", () => {
    const unknown = { vendor: null, from: null };
    expect(cpuMaker({ vendor: "HygonGenuine", brand: "Hygon C86 3185 8-core Processor" })).toEqual(unknown);
    expect(cpuMaker({ vendor: "", brand: "" })).toEqual(unknown);
    // CPUID and the brand string disagree: neither is trusted
    expect(cpuMaker({ vendor: "GenuineIntel", brand: "AMD Ryzen 5 5600X" })).toEqual(unknown);
    // a brand naming two makers is not evidence for either
    expect(cpuMaker({ vendor: "", brand: "Intel and AMD" })).toEqual(unknown);
    // a field missing altogether, as from an older or partial discovery result
    expect(cpuMaker({ vendor: "GenuineIntel" } as HardwareInfo["cpu"])).toEqual({ vendor: "intel", from: "CPUID" });
  });

  it("lists each maker once, processor first, identifying every part on its own", () => {
    const hw = pc(
      { vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 9 285H" },
      [
        gpu({}),
        gpu({ name: "NVIDIA GeForce RTX 4070 Laptop GPU", vendorId: 0x10de, deviceId: 0x2860, vendor: "NVIDIA", integrated: false, luid: "luid_0x00000000_0x0001c0de" }),
        gpu({ name: "AMD Radeon RX 7600M XT", vendorId: 0x1002, deviceId: 0x7480, vendor: "AMD", integrated: false, luid: "luid_0x00000000_0x0002beef" }),
        SOFTWARE,
      ],
      [npu({})],
    );
    expect(makersOf(hw)).toEqual(["intel", "nvidia", "amd"]);
    // a GPU's maker is never taken from the processor's
    expect(makersOf(pc({ vendor: "AuthenticAMD", brand: "AMD Ryzen 9 7950X 16-Core Processor" }, [gpu({ name: "NVIDIA GeForce RTX 4080", vendor: "NVIDIA" })]))).toEqual(["amd", "nvidia"]);
    // the PCI vendor ID decides, not the name: an unrecognised ID with a familiar name stays unknown
    expect(makersOf(pc({ vendor: "", brand: "" }, [gpu({ name: "NVIDIA GeForce RTX 4090", vendorId: 0x1234, vendor: "Unknown" }), SOFTWARE], [npu({ vendor: "Unknown", name: "" })]))).toEqual([]);
    // a software renderer has no maker, whatever it reports
    expect(makersOf(pc({ vendor: "", brand: "" }, [gpu({ vendor: "Intel", software: true })]))).toEqual([]);
    // an accelerator not identified as an NPU still has a maker
    expect(makersOf(pc({ vendor: "", brand: "" }, [], [npu({ vendor: "Qualcomm", kind: "accelerator" })]))).toEqual(["qualcomm"]);
  });
});

describe("device names", () => {
  it("writes the makers' marks as symbols in device names, and nothing else", () => {
    expect(prettyName("Intel(R) Core(TM) Ultra 5 225H")).toBe("Intel® Core™ Ultra 5 225H");
    expect(prettyName("Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM)  CPU ")).toBe("Snapdragon® X Elite - X1E78100 - Qualcomm® Oryon™ CPU");
    expect(prettyName("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics")).toBe("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics");
    expect(prettyName(undefined)).toBe("");
  });

  it("names a processor for labels without its clock or core-count suffix", () => {
    expect(cpuName("Intel(R) Core(TM) Ultra 5 225H")).toBe("Intel® Core™ Ultra 5 225H");
    expect(cpuName("Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz")).toBe("Intel® Core™ i7-10750H");
    expect(cpuName("11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz")).toBe("11th Gen Intel® Core™ i7-1165G7");
    expect(cpuName("AMD Ryzen 9 7950X 16-Core Processor")).toBe("AMD Ryzen 9 7950X");
    expect(cpuName("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics")).toBe("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics");
    expect(cpuName("Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU")).toBe("Snapdragon® X Elite - X1E78100 - Qualcomm® Oryon™");
    expect(cpuName("")).toBe("");
  });
});
