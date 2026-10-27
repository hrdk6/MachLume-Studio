/**
 * Who made each part of this PC, and which of the maker's product families it belongs to, from what
 * hardware discovery reported: the CPUID vendor and brand string for the processor, the PCI vendor
 * ID for every graphics adapter and NPU, and each device's own name. Each part is identified on its
 * own, so an AMD processor next to an NVIDIA GPU gets one of each, and a GPU's maker is never taken
 * from the processor's. The maker and the family are separate findings: a family is read from the
 * device's name only once its maker is known, and only from that maker's own families. Nothing is
 * inferred from a model number: a vendor discovery does not name, or sources that disagree, leave
 * the part unidentified, and the UI shows a generic icon. Pure functions, unit-tested in
 * test/unit/desktop-vendors.test.ts.
 */
import type { GpuAdapter, HardwareInfo, NpuInfo } from "./native";
import { npuBrand } from "./npu";

export type Vendor = "intel" | "amd" | "nvidia" | "qualcomm";

/** Product families as stable keys; the UI gives a family its own artwork by key (ui/icons/logos.ts). */
export type Family =
  // processors
  | "core-ultra"
  | "core"
  | "xeon"
  | "pentium"
  | "celeron"
  | "atom"
  | "ryzen-threadripper"
  | "ryzen-ai"
  | "ryzen"
  | "epyc"
  | "athlon"
  | "intel-processor"
  | "snapdragon"
  // graphics
  | "arc"
  | "iris-xe"
  | "iris"
  | "uhd-graphics"
  | "geforce-rtx"
  | "geforce-gtx"
  | "geforce"
  | "quadro"
  | "nvidia-rtx"
  | "radeon"
  | "adreno"
  // NPUs
  | "ai-boost"
  | "hexagon";

export interface Identity {
  /** The maker, when discovery names it; null when it does not. */
  vendor: Vendor | null;
  /** The product family, only when the maker is known and the device's own name says it. */
  family: Family | null;
  /** The family as its maker writes it, with the maker's marks ("Core™ Ultra", "GeForce RTX™"). */
  line: string | null;
  /** A processor's tier within its family, as its name says it: "5" in Core Ultra 5, "X9", "i7". */
  tier?: string | null;
  /**
   * The family's generation or series, as Intel's naming encodes it: Series 2 for a Core Ultra 5 225H
   * (the processor number's first digit), 13 for a "13th Gen" Core i7.
   */
  generation?: number | null;
}

/** The makers' names as they write them. */
export const MAKER: Record<Vendor, string> = { intel: "Intel", amd: "AMD", nvidia: "NVIDIA", qualcomm: "Qualcomm" };

/** Each maker's own wording for the notice that goes with its names and logos. */
export const TRADEMARKS: Record<Vendor, string> = {
  intel: "Intel, the Intel logo, Intel Arc and other Intel marks are trademarks of Intel Corporation or its subsidiaries.",
  amd: "AMD, the AMD Arrow logo, Radeon, Ryzen and combinations thereof are trademarks of Advanced Micro Devices, Inc.",
  nvidia: "NVIDIA, the NVIDIA logo and GeForce are trademarks and/or registered trademarks of NVIDIA Corporation in the U.S. and other countries.",
  qualcomm: "Qualcomm, Snapdragon, Hexagon and Adreno are trademarks or registered trademarks of Qualcomm Incorporated.",
};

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

/** A device's name with its maker's marks as symbols: "Intel(R) Core(TM) Ultra 5 225H" reads "Intel® Core™ Ultra 5 225H". */
export function prettyName(name: string | null | undefined): string {
  return (name ?? "")
    .replace(/\(R\)/gi, "®")
    .replace(/\(TM\)/gi, "™")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A processor's name for labels: its brand string with the maker's marks as symbols, without the
 * clock ("@ 2.80GHz") or a closing "CPU", "Processor" or "16-Core Processor". The Hardware screen
 * keeps the whole string.
 */
export function cpuName(brand: string | null | undefined): string {
  return prettyName(brand)
    .replace(/\s*@\s*[\d.]+\s*GHz$/i, "")
    .replace(/\s+(\d+-Core Processor|CPU|Processor)$/i, "")
    .trim();
}

/** The vendor a brand string names outright, or null when it names none or more than one. */
function brandVendor(brand: string): Vendor | null {
  const named = [/\bintel\b/i.test(brand) && "intel", /\bamd\b/i.test(brand) && "amd", /\b(snapdragon|qualcomm)\b/i.test(brand) && "qualcomm"].filter(Boolean) as Vendor[];
  return named.length === 1 ? named[0]! : null;
}

type Line = [pattern: RegExp, family: Family, line: string];

/** The first family whose pattern the name matches; families are checked most specific first. */
function familyOf(name: string, lines: Line[]): Pick<Identity, "family" | "line"> {
  const hit = lines.find(([re]) => re.test(name));
  return hit ? { family: hit[1], line: hit[2] } : { family: null, line: null };
}

const CPU_LINES: Record<Vendor, Line[]> = {
  intel: [
    [/\bcore\b\W*(\(tm\)|™)?\s*ultra\b/i, "core-ultra", "Core™ Ultra"],
    [/\bcore\b/i, "core", "Core™"],
    [/\bxeon\b/i, "xeon", "Xeon®"],
    [/\bpentium\b/i, "pentium", "Pentium®"],
    [/\bceleron\b/i, "celeron", "Celeron®"],
    [/\batom\b/i, "atom", "Atom®"],
    // "Intel(R) N100", which Intel sells as the Intel® Processor N100
    [/\bintel\b\W*(\(r\)|®)?\s*(processor\s+)?n\d{2,3}\b/i, "intel-processor", "Processor N-series"],
  ],
  amd: [
    [/\bthreadripper\b/i, "ryzen-threadripper", "Ryzen™ Threadripper™"],
    [/\bryzen\b\W*(\(tm\)|™)?\s*ai\b/i, "ryzen-ai", "Ryzen™ AI"],
    [/\bryzen\b/i, "ryzen", "Ryzen™"],
    [/\bepyc\b/i, "epyc", "EPYC™"],
    [/\bathlon\b/i, "athlon", "Athlon™"],
  ],
  qualcomm: [[/\bsnapdragon\b/i, "snapdragon", "Snapdragon®"]],
  nvidia: [],
};

const GPU_LINES: Record<Vendor, Line[]> = {
  intel: [
    [/\barc\b/i, "arc", "Arc™"],
    [/\biris\b\W*(\(r\)|®)?\s*xe\b/i, "iris-xe", "Iris® Xe"],
    [/\biris\b/i, "iris", "Iris®"],
    [/\buhd graphics\b/i, "uhd-graphics", "UHD Graphics"],
  ],
  nvidia: [
    [/\bgeforce rtx\b/i, "geforce-rtx", "GeForce RTX™"],
    [/\bgeforce gtx\b/i, "geforce-gtx", "GeForce® GTX"],
    [/\bgeforce\b/i, "geforce", "GeForce®"],
    [/\bquadro\b/i, "quadro", "Quadro®"],
    [/\brtx\b/i, "nvidia-rtx", "RTX™"],
  ],
  amd: [[/\bradeon\b/i, "radeon", "Radeon™"]],
  qualcomm: [[/\badreno\b/i, "adreno", "Adreno™"]],
};

/**
 * Tier and generation from an Intel processor's name, by Intel's own naming: "Core Ultra 5 225H" is
 * tier 5 of Series 2 (the processor number's first digit), "Core 7 150U" tier 7 of Series 1, and
 * "13th Gen ... Core i7-13700K" a 13th-generation i7. Names without the "Gen" prefix (14th-generation
 * desktop parts among them) give it in the processor number: the first two digits of five, the first
 * of four or three. Nothing when the name does not say.
 */
function intelTier(brand: string, family: Family | null): Pick<Identity, "tier" | "generation"> {
  let m: RegExpExecArray | null;
  if (family === "core-ultra" && (m = /\bultra\s+(x?[3579])\s+(?:processor\s+)?([1-9])\d{2}[a-z]{0,2}\b/i.exec(brand))) return { tier: m[1]!.toUpperCase(), generation: Number(m[2]) };
  if (family !== "core") return { tier: null, generation: null };
  if ((m = /\bcore\b\W*(?:\(tm\)|™)?\s*(i[3579])\s*-\s*(\d{3,5})/i.exec(brand))) {
    const gen = /\b(\d{1,2})th gen\b/i.exec(brand);
    const num = m[2]!;
    return { tier: m[1]!.toLowerCase(), generation: gen ? Number(gen[1]) : Number(num.length === 5 ? num.slice(0, 2) : num[0]) };
  }
  if ((m = /\bcore\b\W*(?:\(tm\)|™)?\s*([357])\s+(?:processor\s+)?([1-9])\d{2}[a-z]{0,2}\b/i.exec(brand))) return { tier: m[1]!, generation: Number(m[2]) };
  return { tier: null, generation: null };
}

/**
 * The processor's maker from CPUID's vendor string ("GenuineIntel", "AuthenticAMD"), or from the
 * brand string when CPUID has none (an Arm PC running this x64 build reports Windows' own name).
 * When the two disagree, neither is trusted. `from` says which source identified it.
 */
export function cpuIdentity(cpu: Pick<HardwareInfo["cpu"], "vendor" | "brand">): Identity & { from: "CPUID" | "brand" | null } {
  const fromCpuid: Vendor | null = cpu.vendor === "GenuineIntel" ? "intel" : cpu.vendor === "AuthenticAMD" ? "amd" : null;
  const fromBrand = brandVendor(cpu.brand ?? "");
  if (fromCpuid && fromBrand && fromCpuid !== fromBrand) return { vendor: null, family: null, line: null, from: null };
  const vendor = fromCpuid ?? fromBrand;
  if (!vendor) return { vendor: null, family: null, line: null, from: null };
  const brand = cpu.brand ?? "";
  const fam = familyOf(brand, CPU_LINES[vendor]);
  const tier = vendor === "intel" ? intelTier(brand, fam.family) : { tier: null, generation: null };
  return { vendor, ...fam, ...tier, from: fromCpuid ? "CPUID" : "brand" };
}

/** A graphics adapter's maker from its PCI vendor ID; the software rasterizer has none. */
export function gpuIdentity(g: Pick<GpuAdapter, "vendor" | "name" | "software">): Identity {
  const vendor = g.software ? null : vendorOf(g.vendor);
  return vendor ? { vendor, ...familyOf(g.name ?? "", GPU_LINES[vendor]) } : { vendor: null, family: null, line: null };
}

/**
 * An NPU's maker from its PCI or ACPI vendor ID. The product line is the vendor's name for its NPU
 * (npuBrand), given only for a device identified as an NPU, not for another compute accelerator.
 * Each of these makers sells one NPU line, so a device the vendor's own driver IDs or DXCore call an
 * NPU belongs to it; Intel's is named AI Boost only when the device's name says so.
 */
export function npuIdentity(n: Pick<NpuInfo, "vendor" | "name" | "kind">): Identity {
  const vendor = vendorOf(n.vendor);
  if (!vendor || n.kind !== "npu") return { vendor, family: null, line: null };
  // npuBrand writes the maker first ("Intel® AI Boost"); the logo stands for it here.
  const line = npuBrand(n).line.replace(/^(Intel®|AMD|Qualcomm®)\s+/, "");
  const family: Family | null = vendor === "amd" ? "ryzen-ai" : vendor === "qualcomm" ? "hexagon" : /ai boost/i.test(n.name ?? "") ? "ai-boost" : null;
  return { vendor, family, line };
}

/** The graphics adapter whose LUID a metric id carries (gpu.<luid>.util). */
export function gpuByLuid(hw: Pick<HardwareInfo, "gpus"> | null, luid: string | undefined): GpuAdapter | undefined {
  return luid ? hw?.gpus.find((g) => g.luid === luid) : undefined;
}

/** The NPU whose LUID a metric id carries (npu.<luid>.util). */
export function npuByLuid(hw: Pick<HardwareInfo, "npus"> | null, luid: string | undefined): NpuInfo | undefined {
  return luid ? hw?.npus.find((n) => n.luid === luid) : undefined;
}

/** Every maker this PC's identified parts come from, processor first, for the trademark notice. */
export function makersOf(hw: Pick<HardwareInfo, "cpu" | "gpus" | "npus">): Vendor[] {
  const all = [cpuIdentity(hw.cpu).vendor, ...hw.gpus.map((g) => gpuIdentity(g).vendor), ...hw.npus.map((n) => npuIdentity(n).vendor)];
  return [...new Set(all.filter((v): v is Vendor => v !== null))];
}
