import { describe, expect, it } from "vitest";
import type { GpuAdapter, HardwareInfo, NpuInfo } from "../../src/desktop/native";
import { cpuIdentity, cpuName, gpuByLuid, gpuIdentity, makersOf, npuByLuid, npuIdentity, prettyName, vendorOf } from "../../src/desktop/vendors";
import { LOGOS, logoFor } from "../../src/ui/icons/logos";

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

const SOFTWARE = gpu({ name: "Microsoft Basic Render Driver", vendorId: 0x1414, deviceId: 0x8c, vendor: "Microsoft", software: true, luid: "luid_0x00000000_0x0000a1b2" });

/** A PC as discovery reports it, for the scenarios below. */
function pc(cpu: { vendor: string; brand: string }, gpus: GpuAdapter[], npus: Pick<NpuInfo, "vendor" | "name" | "kind" | "luid">[] = []): Pick<HardwareInfo, "cpu" | "gpus" | "npus"> {
  return { cpu: cpu as HardwareInfo["cpu"], gpus, npus: npus as NpuInfo[] };
}

/** What each part of a PC shows: the logo key, or "glyph" for the generic icon. */
function shown(hw: Pick<HardwareInfo, "cpu" | "gpus" | "npus">) {
  const key = (id: Parameters<typeof logoFor>[0]) => logoFor(id)?.key ?? "glyph";
  return { cpu: key(cpuIdentity(hw.cpu)), gpus: hw.gpus.map((g) => key(gpuIdentity(g))), npus: hw.npus.map((n) => key(npuIdentity(n))) };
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
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" })).toMatchObject({ vendor: "intel", family: "core-ultra", line: "Core™ Ultra" });
    expect(gpuIdentity(gpu({}))).toEqual({ vendor: "intel", family: "arc", line: "Arc™" });
    expect(npuIdentity(npu({}))).toEqual({ vendor: "intel", family: "ai-boost", line: "AI Boost" });
  });

  it("identifies each part on its own: an AMD processor with an NVIDIA GPU", () => {
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen 7 7840HS w/ Radeon 780M Graphics" })).toMatchObject({ vendor: "amd", family: "ryzen", line: "Ryzen™" });
    expect(gpuIdentity(gpu({ name: "NVIDIA GeForce RTX 4060 Laptop GPU", vendorId: 0x10de, vendor: "NVIDIA", integrated: false }))).toEqual({ vendor: "nvidia", family: "geforce-rtx", line: "GeForce RTX™" });
    expect(gpuIdentity(gpu({ name: "AMD Radeon 780M Graphics", vendorId: 0x1002, vendor: "AMD" }))).toEqual({ vendor: "amd", family: "radeon", line: "Radeon™" });
    // and the other way round: an Intel processor with an AMD graphics card
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "13th Gen Intel(R) Core(TM) i7-13700K" })).toMatchObject({ vendor: "intel", family: "core", line: "Core™" });
    expect(gpuIdentity(gpu({ name: "AMD Radeon RX 7800 XT", vendorId: 0x1002, vendor: "AMD", integrated: false })).vendor).toBe("amd");
  });

  it("names product families only when the device's own name says them", () => {
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen AI 9 HX 370 w/ Radeon 890M" })).toMatchObject({ family: "ryzen-ai", line: "Ryzen™ AI" });
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen Threadripper PRO 5995WX 64-Cores" })).toMatchObject({ family: "ryzen-threadripper", line: "Ryzen™ Threadripper™" });
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Xeon(R) w5-2455X" })).toMatchObject({ family: "xeon", line: "Xeon®" });
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) N100" })).toMatchObject({ vendor: "intel", family: "intel-processor", line: "Processor N-series" });
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Pentium(R) Silver N5030 CPU @ 1.10GHz" })).toMatchObject({ family: "pentium" });
    expect(gpuIdentity(gpu({ name: "Intel(R) Iris(R) Xe Graphics" }))).toEqual({ vendor: "intel", family: "iris-xe", line: "Iris® Xe" });
    expect(gpuIdentity(gpu({ name: "Intel(R) UHD Graphics 770" }))).toEqual({ vendor: "intel", family: "uhd-graphics", line: "UHD Graphics" });
    expect(gpuIdentity(gpu({ name: "Intel(R) Graphics" }))).toEqual({ vendor: "intel", family: null, line: null });
    expect(gpuIdentity(gpu({ name: "NVIDIA RTX A2000 8GB Laptop GPU", vendorId: 0x10de, vendor: "NVIDIA" }))).toEqual({ vendor: "nvidia", family: "nvidia-rtx", line: "RTX™" });
    expect(gpuIdentity(gpu({ name: "NVIDIA GeForce GTX 1650", vendorId: 0x10de, vendor: "NVIDIA" })).family).toBe("geforce-gtx");
  });

  it("says which source identified the processor's maker", () => {
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" }).from).toBe("CPUID");
    expect(cpuIdentity({ vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" }).from).toBe("brand");
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "AMD Ryzen 5 5600X" }).from).toBeNull();
    expect(cpuIdentity({ vendor: "HygonGenuine", brand: "Hygon C86 3185 8-core Processor" }).from).toBeNull();
  });

  it("reads a Snapdragon from its brand string when CPUID has no vendor (x64 emulation on Arm)", () => {
    expect(cpuIdentity({ vendor: "", brand: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Oryon(TM) CPU" })).toMatchObject({ vendor: "qualcomm", family: "snapdragon", line: "Snapdragon®" });
    expect(gpuIdentity(gpu({ name: "Qualcomm(R) Adreno(TM) X1-85 GPU", vendorId: 0x4d4f4351, vendor: "Qualcomm" }))).toEqual({ vendor: "qualcomm", family: "adreno", line: "Adreno™" });
    expect(npuIdentity(npu({ vendor: "Qualcomm", name: "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Hexagon(TM) NPU" }))).toEqual({ vendor: "qualcomm", family: "hexagon", line: "Hexagon™ NPU" });
  });

  it("never guesses: unknown, missing or conflicting sources leave the part unidentified", () => {
    expect(cpuIdentity({ vendor: "HygonGenuine", brand: "Hygon C86 3185 8-core Processor" })).toMatchObject({ vendor: null, family: null, line: null });
    expect(cpuIdentity({ vendor: "", brand: "" })).toMatchObject({ vendor: null, family: null, line: null });
    // CPUID and the brand string disagree: neither is trusted
    expect(cpuIdentity({ vendor: "GenuineIntel", brand: "AMD Ryzen 5 5600X" })).toMatchObject({ vendor: null, family: null });
    // a brand naming two makers is not evidence for either
    expect(cpuIdentity({ vendor: "", brand: "Intel and AMD" }).vendor).toBeNull();
    expect(gpuIdentity(SOFTWARE)).toEqual({ vendor: null, family: null, line: null });
    expect(gpuIdentity(gpu({ name: "Virtual Display Adapter", vendorId: 0x1234, vendor: "Unknown" }))).toEqual({ vendor: null, family: null, line: null });
    // the PCI vendor ID decides, not the name: an unrecognised ID with a familiar name stays unknown, family and all
    expect(gpuIdentity(gpu({ name: "NVIDIA GeForce RTX 4090", vendorId: 0x1234, vendor: "Unknown" }))).toEqual({ vendor: null, family: null, line: null });
    // a family is read only from its own maker's families: an Intel adapter called "Radeon" has no family
    expect(gpuIdentity(gpu({ name: "Radeon-compatible display", vendor: "Intel" }))).toEqual({ vendor: "intel", family: null, line: null });
  });

  it("gives an NPU's product line only for a device identified as an NPU", () => {
    expect(npuIdentity(npu({ vendor: "AMD", name: "NPU Compute Accelerator Device" }))).toEqual({ vendor: "amd", family: "ryzen-ai", line: "Ryzen™ AI NPU" });
    expect(npuIdentity(npu({ vendor: "Intel", name: "Intel(R) NPU", kind: "accelerator" }))).toEqual({ vendor: "intel", family: null, line: null });
    expect(npuIdentity(npu({ vendor: "Unknown", name: "Some accelerator" }))).toEqual({ vendor: null, family: null, line: null });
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

/** The eight hardware combinations the branding must handle, end to end from discovery's data to the artwork shown. */
describe("processor tiers and generations, as Intel's naming gives them", () => {
  const tier = (brand: string) => {
    const { tier: t, generation: g } = cpuIdentity({ vendor: "GenuineIntel", brand });
    return [t, g];
  };

  it("reads Core Ultra tiers and the series from the processor number", () => {
    expect(tier("Intel(R) Core(TM) Ultra 5 225H")).toEqual(["5", 2]);
    expect(tier("Intel(R) Core(TM) Ultra 7 155H")).toEqual(["7", 1]);
    expect(tier("Intel(R) Core(TM) Ultra 7 258V")).toEqual(["7", 2]);
    expect(tier("Intel(R) Core(TM) Ultra 9 285K")).toEqual(["9", 2]);
    expect(tier("Intel(R) Core(TM) Ultra 7 165UL")).toEqual(["7", 1]);
    expect(tier("Intel(R) Core(TM) Ultra X9 388H")).toEqual(["X9", 3]);
    expect(tier("Intel(R) Core(TM) Ultra 5 338H")).toEqual(["5", 3]);
  });

  it("reads Core i generations from the name's prefix, or from a five-digit processor number", () => {
    expect(tier("11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz")).toEqual(["i7", 11]);
    expect(tier("12th Gen Intel(R) Core(TM) i5-1235U")).toEqual(["i5", 12]);
    expect(tier("13th Gen Intel(R) Core(TM) i9-13900K")).toEqual(["i9", 13]);
    expect(tier("Intel(R) Core(TM) i7-14700K")).toEqual(["i7", 14]);
    expect(tier("Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz")).toEqual(["i7", 10]);
    expect(tier("Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz")).toEqual(["i7", 8]);
  });

  it("reads the 2023 Core tiers and their series", () => {
    expect(tier("Intel(R) Core(TM) 5 120U")).toEqual(["5", 1]);
    expect(tier("Intel(R) Core(TM) 7 150U")).toEqual(["7", 1]);
    expect(tier("Intel(R) Core(TM) 5 210H")).toEqual(["5", 2]);
  });

  it("gives nothing it cannot read: no tier, no generation", () => {
    expect(tier("Intel(R) Core(TM) Ultra 5")).toEqual([null, null]);
    expect(tier("Intel(R) Xeon(R) w5-2455X")).toEqual([null, null]);
    expect(tier("Intel(R) N100")).toEqual([null, null]);
    expect(cpuIdentity({ vendor: "AuthenticAMD", brand: "AMD Ryzen 7 7840HS w/ Radeon 780M Graphics" })).toMatchObject({ tier: null, generation: null });
  });
});

describe("branding scenarios", () => {
  it("1. Intel CPU with Intel integrated graphics: the Intel logo for both, Iris Xe named in text", () => {
    const hw = pc({ vendor: "GenuineIntel", brand: "11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz" }, [gpu({ name: "Intel(R) Iris(R) Xe Graphics" })]);
    expect(shown(hw)).toEqual({ cpu: "intel", gpus: ["intel"], npus: [] });
    expect(gpuIdentity(hw.gpus[0]!).line).toBe("Iris® Xe");
  });

  it("2. Intel CPU with Intel Arc graphics: the Arc logo for the GPU, not the processor's Intel logo", () => {
    const hw = pc({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" }, [gpu({})], [npu({})]);
    expect(shown(hw)).toEqual({ cpu: "intel", gpus: ["intel-arc"], npus: ["intel"] });
    expect(logoFor(gpuIdentity(hw.gpus[0]!))?.level).toBe("family");
    expect(logoFor(cpuIdentity(hw.cpu))?.level).toBe("vendor");
    // a discrete Arc card, too
    expect(shown(pc({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) i5-12400" }, [gpu({ name: "Intel(R) Arc(TM) A770 Graphics", integrated: false })])).gpus).toEqual(["intel-arc"]);
  });

  it("3. AMD Ryzen CPU with NVIDIA graphics: AMD for the processor, GeForce for the GPU", () => {
    const hw = pc({ vendor: "AuthenticAMD", brand: "AMD Ryzen 9 7950X 16-Core Processor" }, [gpu({ name: "NVIDIA GeForce RTX 4080", vendorId: 0x10de, deviceId: 0x2704, vendor: "NVIDIA", integrated: false })]);
    expect(shown(hw)).toEqual({ cpu: "amd", gpus: ["geforce"], npus: [] });
    // an NVIDIA workstation card is not a GeForce: NVIDIA's own logo
    expect(shown(pc(hw.cpu, [gpu({ name: "NVIDIA RTX A2000 8GB Laptop GPU", vendorId: 0x10de, vendor: "NVIDIA" })])).gpus).toEqual(["nvidia"]);
  });

  it("4. Intel CPU with AMD Radeon graphics: Intel for the processor, AMD for the GPU", () => {
    const hw = pc({ vendor: "GenuineIntel", brand: "13th Gen Intel(R) Core(TM) i7-13700K" }, [gpu({ name: "AMD Radeon RX 7800 XT", vendorId: 0x1002, deviceId: 0x747e, vendor: "AMD", integrated: false })]);
    expect(shown(hw)).toEqual({ cpu: "intel", gpus: ["amd"], npus: [] });
    expect(gpuIdentity(hw.gpus[0]!).line).toBe("Radeon™");
  });

  it("5. a known CPU maker with an unidentified GPU maker: the GPU gets the glyph, never the CPU's logo", () => {
    const hw = pc({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) i5-12400" }, [gpu({ name: "Virtual Display Adapter", vendorId: 0x1234, vendor: "Unknown", integrated: false })]);
    expect(shown(hw)).toEqual({ cpu: "intel", gpus: ["glyph"], npus: [] });
  });

  it("6. an identified NPU with incomplete model information: its maker's logo, no product line", () => {
    for (const n of [npu({ name: "Intel(R) NPU" }), npu({ name: "" }), npu({ name: "NPU Compute Accelerator Device" })]) {
      const id = npuIdentity(n);
      expect(id).toMatchObject({ vendor: "intel", family: null });
      expect(logoFor(id)?.key).toBe("intel");
    }
    // an AMD NPU found by its PCI ID, with only a generic name
    expect(logoFor(npuIdentity(npu({ vendor: "AMD", name: "NPU Compute Accelerator Device" })))?.key).toBe("amd");
  });

  it("7. unknown hardware, incomplete identifiers and missing artwork: the generic glyph, never an error", () => {
    const unknown = pc({ vendor: "", brand: "" }, [gpu({ name: "", vendorId: 0, vendor: "", luid: "" }), SOFTWARE], [npu({ vendor: "Unknown", name: "" })]);
    expect(shown(unknown)).toEqual({ cpu: "glyph", gpus: ["glyph", "glyph"], npus: ["glyph"] });
    expect(logoFor(null)).toBeNull();
    expect(logoFor(undefined)).toBeNull();
    expect(logoFor({ vendor: null, family: "arc", line: "Arc™" })).toBeNull();
    // fields missing altogether, as from an older or partial discovery result
    expect(gpuIdentity({ vendor: "Intel" } as GpuAdapter)).toEqual({ vendor: "intel", family: null, line: null });
    expect(cpuIdentity({ vendor: "GenuineIntel" } as HardwareInfo["cpu"])).toMatchObject({ vendor: "intel", family: null });
    // a family whose artwork is missing falls back to its maker's logo; a maker without one to the glyph
    const arc = gpuIdentity(gpu({}));
    const { "intel-arc": _arc, ...noArc } = LOGOS;
    expect(logoFor(arc, noArc)).toMatchObject({ key: "intel", level: "vendor" });
    const { intel: _intel, ...noIntel } = noArc;
    expect(logoFor(arc, noIntel)).toBeNull();
  });

  it("8. several GPUs: each is branded on its own, the software renderer gets the glyph", () => {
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
    expect(shown(hw)).toEqual({ cpu: "intel", gpus: ["intel-arc", "geforce", "amd", "glyph"], npus: ["intel"] });
    expect(makersOf(hw)).toEqual(["intel", "nvidia", "amd"]);
  });
});
