/**
 * Who made each part of this PC, from what hardware discovery reported: the CPUID vendor and brand
 * string for the processor, the PCI vendor ID for every graphics adapter and NPU. Each part is
 * identified on its own, so an AMD processor next to an NVIDIA GPU gets one of each. Nothing is
 * inferred from a model number: a vendor discovery does not name, or sources that disagree, leave
 * the part unidentified, and the UI shows a generic icon. Pure functions, unit-tested in
 * test/unit/desktop-vendors.test.ts.
 */
import type { GpuAdapter, HardwareInfo, NpuInfo } from "./native";
import { npuBrand } from "./npu";

export type Vendor = "intel" | "amd" | "nvidia" | "qualcomm";

export interface Identity {
  /** The maker, when discovery names it; null when it does not. */
  vendor: Vendor | null;
  /** The product line with the maker's own marks ("Core™ Ultra", "GeForce RTX™"), only when the device's name says it. */
  line: string | null;
}

/** The makers' names as they write them. */
export const MAKER: Record<Vendor, string> = { intel: "Intel", amd: "AMD", nvidia: "NVIDIA", qualcomm: "Qualcomm" };

/** The vendor names hardware discovery reports (hardware.rs `vendor_name`, from PCI and ACPI IDs). */
export function vendorOf(name: string | null | undefined): Vendor | null {
  switch (name) {
    case "Intel":
      return "intel";
    case "AMD":
      return "amd";
    case "NVIDIA":
      return "nvidia";
    case "Qualcomm":
      return "qualcomm";
    default:
      return null;
  }
}

/** The vendor a brand string names outright, or null when it names none or more than one. */
function brandVendor(brand: string): Vendor | null {
  const named = [/\bintel\b/i.test(brand) && "intel", /\bamd\b/i.test(brand) && "amd", /\b(snapdragon|qualcomm)\b/i.test(brand) && "qualcomm"].filter(Boolean) as Vendor[];
  return named.length === 1 ? named[0]! : null;
}

/** The first product line whose pattern the name matches; lines are checked most specific first. */
function lineOf(name: string, lines: [RegExp, string][]): string | null {
  return lines.find(([re]) => re.test(name))?.[1] ?? null;
}

const CPU_LINES: Record<Vendor, [RegExp, string][]> = {
  intel: [
    [/\bcore\b\W*(\(tm\)|™)?\s*ultra\b/i, "Core™ Ultra"],
    [/\bcore\b/i, "Core™"],
    [/\bxeon\b/i, "Xeon®"],
    [/\bpentium\b/i, "Pentium®"],
    [/\bceleron\b/i, "Celeron®"],
    [/\batom\b/i, "Atom®"],
  ],
  amd: [
    [/\bthreadripper\b/i, "Ryzen™ Threadripper™"],
    [/\bryzen\b\W*(\(tm\)|™)?\s*ai\b/i, "Ryzen™ AI"],
    [/\bryzen\b/i, "Ryzen™"],
    [/\bepyc\b/i, "EPYC™"],
    [/\bathlon\b/i, "Athlon™"],
  ],
  qualcomm: [[/\bsnapdragon\b/i, "Snapdragon®"]],
  nvidia: [],
};

const GPU_LINES: Record<Vendor, [RegExp, string][]> = {
  intel: [
    [/\barc\b/i, "Arc™"],
    [/\biris\b\W*(\(r\)|®)?\s*xe\b/i, "Iris® Xe"],
    [/\biris\b/i, "Iris®"],
    [/\buhd graphics\b/i, "UHD Graphics"],
  ],
  nvidia: [
    [/\bgeforce rtx\b/i, "GeForce RTX™"],
    [/\bgeforce gtx\b/i, "GeForce® GTX"],
    [/\bgeforce\b/i, "GeForce®"],
    [/\bquadro\b/i, "Quadro®"],
    [/\brtx\b/i, "RTX™"],
  ],
  amd: [[/\bradeon\b/i, "Radeon™"]],
  qualcomm: [[/\badreno\b/i, "Adreno™"]],
};

/**
 * The processor's maker from CPUID's vendor string ("GenuineIntel", "AuthenticAMD"), or from the
 * brand string when CPUID has none (an Arm PC running this x64 build reports Windows' own name).
 * When the two disagree, neither is trusted. `from` says which source identified it.
 */
export function cpuIdentity(cpu: Pick<HardwareInfo["cpu"], "vendor" | "brand">): Identity & { from: "CPUID" | "brand" | null } {
  const fromCpuid: Vendor | null = cpu.vendor === "GenuineIntel" ? "intel" : cpu.vendor === "AuthenticAMD" ? "amd" : null;
  const fromBrand = brandVendor(cpu.brand ?? "");
  if (fromCpuid && fromBrand && fromCpuid !== fromBrand) return { vendor: null, line: null, from: null };
  const vendor = fromCpuid ?? fromBrand;
  return { vendor, line: vendor ? lineOf(cpu.brand ?? "", CPU_LINES[vendor]) : null, from: fromCpuid ? "CPUID" : fromBrand ? "brand" : null };
}

/** A graphics adapter's maker from its PCI vendor ID; the software rasterizer has none. */
export function gpuIdentity(g: Pick<GpuAdapter, "vendor" | "name" | "software">): Identity {
  const vendor = g.software ? null : vendorOf(g.vendor);
  return { vendor, line: vendor ? lineOf(g.name, GPU_LINES[vendor]) : null };
}

/**
 * An NPU's maker from its PCI or ACPI vendor ID. The product line is the vendor's name for its NPU
 * (npuBrand), given only for a device identified as an NPU, not for another compute accelerator.
 */
export function npuIdentity(n: Pick<NpuInfo, "vendor" | "name" | "kind">): Identity {
  const vendor = vendorOf(n.vendor);
  if (!vendor || n.kind !== "npu") return { vendor, line: null };
  // npuBrand writes the maker first ("Intel® AI Boost"); the logo stands for it here.
  const line = npuBrand(n).line.replace(/^(Intel®|AMD|Qualcomm®)\s+/, "");
  return { vendor, line };
}

/** The graphics adapter whose LUID a metric id carries (gpu.<luid>.util). */
export function gpuByLuid(hw: Pick<HardwareInfo, "gpus"> | null, luid: string | undefined): GpuAdapter | undefined {
  return luid ? hw?.gpus.find((g) => g.luid === luid) : undefined;
}

/** The NPU whose LUID a metric id carries (npu.<luid>.util). */
export function npuByLuid(hw: Pick<HardwareInfo, "npus"> | null, luid: string | undefined): NpuInfo | undefined {
  return luid ? hw?.npus.find((n) => n.luid === luid) : undefined;
}
