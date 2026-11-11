/**
 * Device names as labels show them, and who made each part of this PC, from what hardware discovery
 * reported: the CPUID vendor and brand string for the processor, the PCI or ACPI vendor ID for every
 * graphics adapter and NPU. Each part is identified on its own, so an AMD processor next to an NVIDIA
 * GPU gives one of each. Nothing is inferred from a model number: a vendor discovery does not name,
 * or sources that disagree, leave the maker unknown. Pure functions, unit-tested in
 * test/unit/desktop-vendors.test.ts.
 */
import type { GpuAdapter, HardwareInfo } from "./native";

export type Vendor = "intel" | "amd" | "nvidia" | "qualcomm";

/** The makers' names as they write them. */
export const MAKER: Record<Vendor, string> = { intel: "Intel", amd: "AMD", nvidia: "NVIDIA", qualcomm: "Qualcomm" };

/** Each maker's own wording for the notice that goes with its names. */
export const TRADEMARKS: Record<Vendor, string> = {
  intel: "Intel, Intel Arc and other Intel marks are trademarks of Intel Corporation or its subsidiaries.",
  amd: "AMD, Radeon, Ryzen and combinations thereof are trademarks of Advanced Micro Devices, Inc.",
  nvidia: "NVIDIA and GeForce are trademarks and/or registered trademarks of NVIDIA Corporation in the U.S. and other countries.",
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

/**
 * The processor's maker from CPUID's vendor string ("GenuineIntel", "AuthenticAMD"), or from the
 * brand string when CPUID has none (an Arm PC running this x64 build reports Windows' own name).
 * When the two disagree, neither is trusted. `from` says which source identified it.
 */
export function cpuMaker(cpu: Pick<HardwareInfo["cpu"], "vendor" | "brand">): { vendor: Vendor | null; from: "CPUID" | "brand" | null } {
  const fromCpuid: Vendor | null = cpu.vendor === "GenuineIntel" ? "intel" : cpu.vendor === "AuthenticAMD" ? "amd" : null;
  const fromBrand = brandVendor(cpu.brand ?? "");
  if (fromCpuid && fromBrand && fromCpuid !== fromBrand) return { vendor: null, from: null };
  const vendor = fromCpuid ?? fromBrand;
  return vendor ? { vendor, from: fromCpuid ? "CPUID" : "brand" } : { vendor: null, from: null };
}

/** Every maker this PC's identified parts come from, processor first, for the trademark notice. The software rasterizer has none. */
export function makersOf(hw: Pick<HardwareInfo, "cpu" | "gpus" | "npus">): Vendor[] {
  const all = [cpuMaker(hw.cpu).vendor, ...hw.gpus.filter((g) => !g.software).map((g) => vendorOf(g.vendor)), ...hw.npus.map((n) => vendorOf(n.vendor))];
  return [...new Set(all.filter((v): v is Vendor => v !== null))];
}

/**
 * A device's key in metric ids, as people write it. On Linux "pci_0000_00_02_0" is the PCI address
 * 0000:00:02.0, shown "PCI 0000:00:02.0"; on Windows "luid_0x00000000_0x0000f8ad" is the adapter's
 * LUID, shown "LUID 0x00000000_0x0000f8ad". Any other key shows as it is.
 */
export function adapterKeyLabel(key: string | null | undefined): string {
  if (!key) return "";
  const pci = /^pci_([0-9a-f]{4,})_([0-9a-f]{2})_([0-9a-f]{2})_([0-7])$/i.exec(key);
  if (pci) return `PCI ${pci[1]}:${pci[2]}:${pci[3]}.${pci[4]}`;
  if (key.startsWith("luid_")) return `LUID ${key.slice(5)}`;
  return key;
}

/**
 * What kind of graphics adapter it is. Of the software adapters, only Windows' Basic Render Driver
 * renders (in software, on the CPU); any other, such as a server's management controller on Linux,
 * only drives a display.
 */
export function adapterKind(g: Pick<GpuAdapter, "name" | "vendorId" | "deviceId" | "software" | "integrated">): "software renderer" | "display only" | "integrated" | "discrete" {
  if (g.software) return /Basic Render Driver/i.test(g.name) || (g.vendorId === 0x1414 && g.deviceId === 0x8c) ? "software renderer" : "display only";
  return g.integrated ? "integrated" : "discrete";
}
