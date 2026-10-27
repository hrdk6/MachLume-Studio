/**
 * Which artwork stands for which hardware: the makers' own logo files, bundled with the app
 * (src/ui/icons/vendor, unchanged copies; where each came from, its licence and its SHA-256 in
 * vendor/SOURCES.json, each maker's terms in docs/VENDOR_LOGOS.md). Nothing is fetched at run time.
 *
 * A part gets its product family's artwork when discovery's name for it says the family and the
 * family has artwork of its own (Intel Arc, GeForce), else its maker's logo, else nothing, and the
 * UI shows the generic glyph. Where there is room, a processor shows its badge instead, the sticker
 * on the PC, when its name gives the badge's family, tier and generation (BADGES). Adding a maker or
 * a family is one entry in FILES, LOGOS and one of the two maps below, a badge one row in BADGES,
 * plus the file and its line in SOURCES.json; no component changes.
 */
import type { Family, Identity, Vendor } from "../../desktop/vendors";
import amd from "./vendor/amd.svg";
import geforce from "./vendor/geforce.svg";
import intelArc from "./vendor/intel-arc.svg";
import intelOnDark from "./vendor/intel-on-dark.svg";
import intelOnLight from "./vendor/intel-on-light.svg";
import nvidiaOnDark from "./vendor/nvidia-on-dark.svg";
import nvidiaOnLight from "./vendor/nvidia-on-light.svg";
import qualcomm from "./vendor/qualcomm.svg";

/** One bundled file: its view box, and where the drawing sits inside it (measured with getBBox), so padding is cropped away. */
export interface Drawing {
  file: string;
  src: string;
  view: [width: number, height: number];
  box: [x: number, y: number, width: number, height: number];
}

/**
 * How a logo appears on one kind of surface. `tone` shows a one-colour logo in its owner's black or
 * white version (the same drawing, every colour replaced): makers publish their logos in both.
 */
export interface Face {
  drawing: Drawing;
  tone?: "black" | "white";
}

export interface Logo {
  /** The mark as its owner names it, announced to screen readers. */
  name: string;
  vendor: Vendor;
  /** On white surfaces, and on black ones: the owner's own versions for each. */
  light: Face;
  dark: Face;
  /**
   * Height as a share of the mark size. Set by eye so a wide wordmark and a two-line lockup carry
   * about the same weight next to a 20-unit glyph: wordmarks sit near cap height, lockups taller.
   */
  height: number;
}

const FILES = {
  intelOnLight: { file: "intel-on-light.svg", src: intelOnLight, view: [388.2, 150.6], box: [0, 0, 388.2, 150.6] },
  intelOnDark: { file: "intel-on-dark.svg", src: intelOnDark, view: [395.4, 155.9], box: [4.7, 3.1, 388.2, 150.6] },
  nvidiaOnLight: { file: "nvidia-on-light.svg", src: nvidiaOnLight, view: [164, 30], box: [0, 0.047, 162.45, 29.953] },
  nvidiaOnDark: { file: "nvidia-on-dark.svg", src: nvidiaOnDark, view: [164, 30], box: [0, 0.047, 162.45, 29.953] },
  amd: { file: "amd.svg", src: amd, view: [139.72, 33.32], box: [0, 0, 139.72, 33.32] },
  qualcomm: { file: "qualcomm.svg", src: qualcomm, view: [783.6, 144], box: [0, 0, 783.6, 143.9] },
  intelArc: { file: "intel-arc.svg", src: intelArc, view: [2200, 1250], box: [6, 23.38, 2167, 1210.62] },
  geforce: { file: "geforce.svg", src: geforce, view: [570, 179], box: [2.4, 3.4, 564.3, 170.2] },
} satisfies Record<string, Drawing>;

export const LOGOS = {
  intel: { name: "Intel", vendor: "intel", light: { drawing: FILES.intelOnLight }, dark: { drawing: FILES.intelOnDark }, height: 0.62 },
  amd: { name: "AMD", vendor: "amd", light: { drawing: FILES.amd, tone: "black" }, dark: { drawing: FILES.amd }, height: 0.5 },
  nvidia: { name: "NVIDIA", vendor: "nvidia", light: { drawing: FILES.nvidiaOnLight }, dark: { drawing: FILES.nvidiaOnDark }, height: 0.64 },
  qualcomm: { name: "Qualcomm", vendor: "qualcomm", light: { drawing: FILES.qualcomm }, dark: { drawing: FILES.qualcomm, tone: "white" }, height: 0.62 },
  "intel-arc": { name: "Intel Arc", vendor: "intel", light: { drawing: FILES.intelArc }, dark: { drawing: FILES.intelArc, tone: "white" }, height: 0.96 },
  geforce: { name: "NVIDIA GeForce", vendor: "nvidia", light: { drawing: FILES.geforce }, dark: { drawing: FILES.geforce }, height: 0.84 },
} satisfies Record<string, Logo>;

export type LogoKey = keyof typeof LOGOS;

/** Each maker's logo. Deleting an entry (and its files) gives that maker's parts the generic glyph. */
export const VENDOR_LOGO: Partial<Record<Vendor, LogoKey>> = { intel: "intel", amd: "amd", nvidia: "nvidia", qualcomm: "qualcomm" };

/** Product families with artwork of their own; every other family shows its maker's logo, with the family named in text. */
export const FAMILY_LOGO: Partial<Record<Family, LogoKey>> = { arc: "intel-arc", "geforce-rtx": "geforce", "geforce-gtx": "geforce", geforce: "geforce" };

export interface Found {
  key: string;
  logo: Logo;
  /**
   * "badge" for the product's own badge (its tier and generation), "family" for the product family's
   * artwork, "vendor" for the maker's logo.
   */
  level: "badge" | "family" | "vendor";
}

/**
 * Processor badges: the stickers on PCs, as Intel's own specification pages show them for each
 * family, tier and generation (each file's page is in SOURCES.json). They are Intel's images, as
 * Intel's image service serves them, 512 px square; a badge is the same on white and on black.
 * AMD and Qualcomm publish no badges that could be sourced, so their processors keep their makers'
 * logos. A badge appears only when the processor's name gives its family, tier and generation.
 */
const BADGE_FILES = import.meta.glob<string>("./vendor/intel-badge-*.png", { eager: true, import: "default" });

interface BadgeSpec {
  file: string;
  name: string;
  vendor: Vendor;
  family: Family;
  /** The tier the name must give ("5", "X9", "i7"); null for a badge that covers its whole family. */
  tier: string | null;
  /** The generations or series it is shown for; null for every one. */
  generations: number[] | null;
  /** Pixel size of the file. */
  px: [number, number];
}

const intelBadge = (file: string, name: string, family: Family, tier: string | null, generations: number[] | null, px: [number, number] = [512, 512]): BadgeSpec => ({ file, name, vendor: "intel", family, tier, generations, px });

export const BADGES: BadgeSpec[] = [
  intelBadge("intel-badge-core-ultra-5.png", "Intel Core Ultra 5", "core-ultra", "5", [1, 2]),
  intelBadge("intel-badge-core-ultra-7.png", "Intel Core Ultra 7", "core-ultra", "7", [1, 2]),
  intelBadge("intel-badge-core-ultra-9.png", "Intel Core Ultra 9", "core-ultra", "9", [1, 2]),
  intelBadge("intel-badge-core-ultra-5-series-3.png", "Intel Core Ultra 5 (Series 3)", "core-ultra", "5", [3]),
  intelBadge("intel-badge-core-ultra-7-series-3.png", "Intel Core Ultra 7 (Series 3)", "core-ultra", "7", [3]),
  intelBadge("intel-badge-core-ultra-9-series-3.png", "Intel Core Ultra 9 (Series 3)", "core-ultra", "9", [3]),
  intelBadge("intel-badge-core-ultra-x7-series-3.png", "Intel Core Ultra X7 (Series 3)", "core-ultra", "X7", [3]),
  intelBadge("intel-badge-core-ultra-x9-series-3.png", "Intel Core Ultra X9 (Series 3)", "core-ultra", "X9", [3]),
  // Intel's pages show these from the 11th generation on; earlier Core processors have no badge there.
  intelBadge("intel-badge-core-i3.png", "Intel Core i3", "core", "i3", [11, 12, 13, 14]),
  intelBadge("intel-badge-core-i5.png", "Intel Core i5", "core", "i5", [11, 12, 13, 14]),
  intelBadge("intel-badge-core-i7.png", "Intel Core i7", "core", "i7", [11, 12, 13, 14]),
  intelBadge("intel-badge-core-i9.png", "Intel Core i9", "core", "i9", [11, 12, 13, 14], [512, 511]),
  intelBadge("intel-badge-core-3-series-1.png", "Intel Core 3", "core", "3", [1]),
  intelBadge("intel-badge-core-5-series-1.png", "Intel Core 5", "core", "5", [1]),
  intelBadge("intel-badge-core-7-series-1.png", "Intel Core 7", "core", "7", [1]),
  intelBadge("intel-badge-processor.png", "Intel Processor", "intel-processor", null, null),
];

/** A badge as a logo: one image for both surfaces, `height` 1 so the mark size is its height in pixels. */
function badgeLogo(b: BadgeSpec): Logo {
  const src = BADGE_FILES[`./vendor/${b.file}`] ?? "";
  const drawing: Drawing = { file: b.file, src, view: b.px, box: [0, 0, b.px[0], b.px[1]] };
  return { name: b.name, vendor: b.vendor, light: { drawing }, dark: { drawing }, height: 1 };
}

/** The badge for exactly this processor: its maker, family, tier and generation all as the badge says. */
export function badgeFor(id: Identity | null | undefined, badges: BadgeSpec[] = BADGES): Found | null {
  if (!id?.vendor || !id.family) return null;
  const b = badges.find(
    (x) =>
      x.vendor === id.vendor &&
      x.family === id.family &&
      (x.tier === null || x.tier === id.tier) &&
      (x.generations === null || (id.generation != null && x.generations.includes(id.generation))),
  );
  if (!b) return null;
  const logo = badgeLogo(b);
  return logo.light.drawing.src ? { key: b.file.replace(/\.png$/, ""), logo, level: "badge" } : null;
}

/** The most specific artwork that discovery's findings support, or null for the generic glyph. */
export function logoFor(id: Identity | null | undefined, logos: Partial<Record<LogoKey, Logo>> = LOGOS): Found | null {
  const vendor = id?.vendor;
  if (!vendor) return null;
  const pick = (key: LogoKey | undefined, level: Found["level"]): Found | null => {
    const logo = key ? logos[key] : undefined;
    // A family's artwork is only ever its own maker's: a wrong family can never borrow another maker's logo.
    return key && logo && logo.vendor === vendor ? { key, logo, level } : null;
  };
  return (id.family ? pick(FAMILY_LOGO[id.family], "family") : null) ?? pick(VENDOR_LOGO[vendor], "vendor");
}

/** Width and height of a logo's drawing for a mark of the given size, in CSS pixels. */
export function logoSize(logo: Logo, size: number): { width: number; height: number } {
  const height = size * logo.height;
  const [, , w, h] = logo.light.drawing.box;
  return { width: (height * w) / h, height };
}

/** Every bundled drawing, logos and badges, for the tests that check the files against SOURCES.json. */
export const DRAWINGS: Drawing[] = [...Object.values(FILES), ...BADGES.map((b) => badgeLogo(b).light.drawing)];
