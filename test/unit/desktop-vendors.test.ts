import { describe, expect, it } from "vitest";
import type { GpuAdapter, NpuInfo } from "../../src/desktop/native";
import { cpuIdentity, gpuByLuid, gpuIdentity, npuByLuid, npuIdentity, vendorOf } from "../../src/desktop/vendors";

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

function npu(over: Partial<NpuInfo>): Pick<NpuInfo, "vendor" | "name" | "kind" | "luid"> {
  return { vendor: "Intel", name: "Intel(R) AI Boost", kind: "npu", luid: "luid_0x00000000_0x0000fd7a", ...over };
}

describe("hardware vendors", () => {
  it("maps the vendor names discovery reports, and nothing else", () => {
    expect(vendorOf("Intel")).toBe("intel");
    expect(vendorOf("AMD")).toBe("amd");
    expect(vendorOf("NVIDIA")).toBe("nvidia");
    expect(vendorOf("Qualcomm")).toBe("qualcomm");
    expect(vendorOf("Microsoft")).toBeNull();
    expect(vendorOf("Unknown")).toBeNull();
    expect(vendorOf(undefined)).toBeNull();
  });

  it("identifies the development PC: Intel processor, Intel GPU, Intel NPU", () => {
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" })).toMatchObject({ vendor: "intel", line: "Core™ Ultra" });
    expect(gpuIdentity(gpu({}))).toEqual({ vendor: "intel", line: "Arc™" });
    expect(npuIdentity(npu({}))).toEqual({ vendor: "intel", line: "AI Boost" });
  });

  it("identifies each part on its own: an AMD processor with an NVIDIA GPU", () => {
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen 7 7840HS w/ Radeon 780M Graphics" })).toMatchObject({ vendor: "amd", line: "Ryzen™" });
    expect(gpuIdentity(gpu({ name: "NVIDIA GeForce RTX 4060 Laptop GPU", vendorId: 0x10de, vendor: "NVIDIA", integrated: false }))).toEqual({ vendor: "nvidia", line: "GeForce RTX™" });
    expect(gpuIdentity(gpu({ name: "AMD Radeon 780M Graphics", vendorId: 0x1002, vendor: "AMD" }))).toEqual({ vendor: "amd", line: "Radeon™" });
    // and the other way round: an Intel processor with an AMD graphics card
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "13th Gen Intel(R) Core(TM) i7-13700K" })).toMatchObject({ vendor: "intel", line: "Core™" });
    expect(gpuIdentity(gpu({ name: "AMD Radeon RX 7800 XT", vendorId: 0x1002, vendor: "AMD", integrated: false })).vendor).toBe("amd");
  });

  it("names product lines only when the device's own name says them", () => {
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen AI 9 HX 370 w/ Radeon 890M" }).line).toBe("Ryzen™ AI");
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen Threadripper PRO 5995WX 64-Cores" }).line).toBe("Ryzen™ Threadripper™");
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Xeon(R) w5-2455X" }).line).toBe("Xeon®");
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) N100" })).toMatchObject({ vendor: "intel", line: null });
    expect(gpuIdentity(gpu({ name: "Intel(R) Iris(R) Xe Graphics" })).line).toBe("Iris® Xe");
    expect(gpuIdentity(gpu({ name: "Intel(R) Graphics" }))).toEqual({ vendor: "intel", line: null });
    expect(gpuIdentity(gpu({ name: "NVIDIA RTX A2000 8GB Laptop GPU", vendorId: 0x10de, vendor: "NVIDIA" })).line).toBe("RTX™");
  });

  it("says which source identified the processor's maker", () => {
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" }).from).toBe("CPUID");
    expect(cpuIdentity({ vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" }).from).toBe("brand");
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "AMD Ryzen 5 5600X" }).from).toBeNull();
    expect(cpuIdentity({ vendor: "HygonGenuine", brand: "Hygon C86 3185 8-core Processor" }).from).toBeNull();
  });

  it("reads a Snapdragon from its brand string when CPUID has no vendor (x64 emulation on Arm)", () => {
    expect(cpuIdentity({ vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" })).toMatchObject({ vendor: "qualcomm", line: "Snapdragon®" });
    expect(gpuIdentity(gpu({ name: "Qualcomm(R) Adreno(TM) X1-85 GPU", vendorId: 0x4d4f4351, vendor: "Qualcomm" }))).toEqual({ vendor: "qualcomm", line: "Adreno™" });
    expect(npuIdentity(npu({ vendor: "Qualcomm", name: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Hexagon(TM) NPU" }))).toEqual({ vendor: "qualcomm", line: "Hexagon™ NPU" });
  });

  it("never guesses: unknown, missing or conflicting sources leave the part unidentified", () => {
    expect(cpuIdentity({ vendor: "HygonGenuine", brand: "Hygon C86 3185 8-core Processor" })).toMatchObject({ vendor: null, line: null });
    expect(cpuIdentity({ vendor: "", brand: "" })).toMatchObject({ vendor: null, line: null });
    // CPUID and the brand string disagree: neither is trusted
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "AMD Ryzen 5 5600X" }).vendor).toBeNull();
    // a brand naming two makers is not evidence for either
    expect(cpuIdentity({ vendor: "", brand: "Intel and AMD" }).vendor).toBeNull();
    expect(gpuIdentity(gpu({ name: "Microsoft Basic Render Driver", vendorId: 0x1414, vendor: "Microsoft", software: true }))).toEqual({ vendor: null, line: null });
    expect(gpuIdentity(gpu({ name: "Virtual Display Adapter", vendorId: 0x1234, vendor: "Unknown" }))).toEqual({ vendor: null, line: null });
    // the PCI vendor ID decides, not the name: an unrecognised ID with a familiar name stays unknown
    expect(gpuIdentity(gpu({ name: "NVIDIA GeForce RTX 4090", vendorId: 0x1234, vendor: "Unknown" })).vendor).toBeNull();
  });

  it("gives an NPU's product line only for a device identified as an NPU", () => {
    expect(npuIdentity(npu({ vendor: "AMD", name: "NPU Compute Accelerator Device" }))).toEqual({ vendor: "amd", line: "Ryzen™ AI NPU" });
    expect(npuIdentity(npu({ vendor: "Intel", name: "Intel(R) NPU", kind: "accelerator" }))).toEqual({ vendor: "intel", line: null });
    expect(npuIdentity(npu({ vendor: "Unknown", name: "Some accelerator" }))).toEqual({ vendor: null, line: null });
  });

  it("finds devices by the LUID in their metric ids, and copes with missing data", () => {
    const hw = { gpus: [gpu({}), gpu({ name: "NVIDIA GeForce RTX 4060", vendor: "NVIDIA", luid: "luid_0x00000000_0x0001a2b3" })], npus: [npu({}) as NpuInfo] };
    expect(gpuByLuid(hw, "luid_0x00000000_0x0001a2b3")?.vendor).toBe("NVIDIA");
    expect(gpuByLuid(hw, "luid_0x00000000_0x00000000")).toBeUndefined();
    expect(gpuByLuid(null, "luid_0x00000000_0x0000f8ad")).toBeUndefined();
    expect(gpuByLuid(hw, undefined)).toBeUndefined();
    expect(npuByLuid(hw, "luid_0x00000000_0x0000fd7a")?.name).toBe("Intel(R) AI Boost");
    expect(npuByLuid({ npus: [] }, "luid_0x00000000_0x0000fd7a")).toBeUndefined();
  });
});
