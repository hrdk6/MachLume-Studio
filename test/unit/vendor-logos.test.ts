import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cpuIdentity } from "../../src/desktop/vendors";
import { BADGES, badgeFor, DRAWINGS, FAMILY_LOGO, LOGOS, logoFor, logoSize, VENDOR_LOGO, type Logo } from "../../src/ui/icons/logos";

const DIR = new URL("../../src/ui/icons/vendor/", import.meta.url);
const SOURCES = JSON.parse(readFileSync(new URL("SOURCES.json", DIR), "utf8")) as { files: Record<string, { owner: string; origin: string; copy: string; copyright: string; sha256: string }> };
const files = readdirSync(DIR).filter((f) => /\.(svg|png)$/.test(f));
const svgs = files.filter((f) => f.endsWith(".svg"));
const read = (file: string) => readFileSync(new URL(file, DIR));
const logos = Object.entries(LOGOS) as [string, Logo][];
/** Width and height from a PNG's header. */
const pngSize = (b: Buffer): [number, number] => [b.readUInt32BE(16), b.readUInt32BE(20)];

describe("bundled vendor logos", () => {
  it("bundles exactly the files SOURCES.json records, each unchanged (SHA-256), with its origin and copyright status", () => {
    expect(new Set(files)).toEqual(new Set(Object.keys(SOURCES.files)));
    for (const [file, src] of Object.entries(SOURCES.files)) {
      expect(createHash("sha256").update(read(file)).digest("hex"), file).toBe(src.sha256);
      for (const field of [src.owner, src.origin, src.copy, src.copyright]) expect(field, file).toBeTruthy();
    }
    // every file is used, and every drawing has a file
    expect(new Set(DRAWINGS.map((d) => d.file))).toEqual(new Set(files));
  });

  it("holds only drawings: no scripts, event handlers, embedded documents, raster images or anything fetched from elsewhere", () => {
    for (const file of svgs) {
      const text = read(file).toString("utf8");
      expect(text, file).toMatch(/<svg[\s>]/);
      expect(text, file).not.toMatch(/<script|<foreignObject|<image|<iframe|\son[a-z]+\s*=|javascript:|@import|url\(\s*["']?https?:/i);
      expect(text, file).not.toMatch(/(?:xlink:)?href\s*=\s*["']\s*(https?:|\/\/|data:)/i);
    }
  });

  it("records each file's own size, and a drawing box inside it", () => {
    for (const d of DRAWINGS) {
      const bytes = read(d.file);
      const size = d.file.endsWith(".png") ? pngSize(bytes) : (/viewBox="([^"]+)"/.exec(bytes.toString("utf8"))?.[1]?.trim().split(/[\s,]+/).map(Number).slice(2) as [number, number] | undefined);
      expect(size, d.file).toBeDefined();
      expect(size![0], d.file).toBeCloseTo(d.view[0], 1);
      expect(size![1], d.file).toBeCloseTo(d.view[1], 1);
      const [x, y, w, h] = d.box;
      expect(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= d.view[0] + 0.01 && y + h <= d.view[1] + 0.01, d.file).toBe(true);
    }
  });

  it("gives each logo the same proportions on white and on black surfaces: nothing is stretched", () => {
    for (const [key, l] of logos) {
      const ratio = (b: number[]) => b[2]! / b[3]!;
      expect(ratio(l.light.drawing.box) / ratio(l.dark.drawing.box), key).toBeCloseTo(1, 2);
    }
  });

  it("sizes logos by eye: never taller than the mark, legible, and none much wider than a short name", () => {
    for (const [key, l] of logos) {
      const s = logoSize(l, 20);
      expect(s.height, key).toBeLessThanOrEqual(20);
      expect(s.height, key).toBeGreaterThanOrEqual(9);
      expect(s.width, key).toBeLessThan(80);
      // at the chart caption size, still at least 7 px tall
      expect(logoSize(l, 16).height, key).toBeGreaterThanOrEqual(7);
    }
    // a two-line lockup stands taller than a wordmark
    expect(logoSize(LOGOS["intel-arc"], 20).height).toBeGreaterThan(logoSize(LOGOS.intel, 20).height);
  });

  it("maps every maker and family to a logo of that same maker", () => {
    for (const [vendor, key] of Object.entries(VENDOR_LOGO)) expect(LOGOS[key!].vendor).toBe(vendor);
    const familyMaker: Record<string, string> = { arc: "intel", "geforce-rtx": "nvidia", "geforce-gtx": "nvidia", geforce: "nvidia" };
    for (const [family, key] of Object.entries(FAMILY_LOGO)) expect(LOGOS[key!].vendor, family).toBe(familyMaker[family]);
  });

  it("prefers a family's own artwork, then the maker's, and never another maker's", () => {
    expect(logoFor({ vendor: "intel", family: "arc", line: "Arc™" })).toMatchObject({ key: "intel-arc", level: "family" });
    expect(logoFor({ vendor: "intel", family: "core-ultra", line: "Core™ Ultra" })).toMatchObject({ key: "intel", level: "vendor" });
    expect(logoFor({ vendor: "nvidia", family: "geforce-rtx", line: "GeForce RTX™" })).toMatchObject({ key: "geforce", level: "family" });
    expect(logoFor({ vendor: "amd", family: "radeon", line: "Radeon™" })).toMatchObject({ key: "amd", level: "vendor" });
    expect(logoFor({ vendor: "qualcomm", family: "hexagon", line: "Hexagon™ NPU" })).toMatchObject({ key: "qualcomm", level: "vendor" });
    // a family attached to the wrong maker cannot pull in the other maker's artwork
    expect(logoFor({ vendor: "amd", family: "arc", line: null })).toMatchObject({ key: "amd", level: "vendor" });
    expect(logoFor({ vendor: "intel", family: "geforce", line: null })).toMatchObject({ key: "intel", level: "vendor" });
    expect(logoFor({ vendor: null, family: null, line: null })).toBeNull();
  });
});

describe("processor badges", () => {
  const badge = (brand: string, vendor = "GenuineIntel") => badgeFor(cpuIdentity({ vendor, brand }))?.key ?? null;

  it("are Intel's square badges, high resolution: 512 px, every one with its file", () => {
    for (const b of BADGES) {
      const [w, h] = pngSize(read(b.file));
      expect([w, h], b.file).toEqual(b.px);
      expect(Math.min(w, h), b.file).toBeGreaterThanOrEqual(511);
      expect(Math.abs(w - h), b.file).toBeLessThanOrEqual(1);
    }
  });

  it("shows the badge for the processor's exact family, tier and series", () => {
    expect(badge("Intel(R) Core(TM) Ultra 5 225H")).toBe("intel-badge-core-ultra-5");
    expect(badge("Intel(R) Core(TM) Ultra 5 135U")).toBe("intel-badge-core-ultra-5");
    expect(badge("Intel(R) Core(TM) Ultra 7 155H")).toBe("intel-badge-core-ultra-7");
    expect(badge("Intel(R) Core(TM) Ultra 9 285K")).toBe("intel-badge-core-ultra-9");
    expect(badge("Intel(R) Core(TM) Ultra 5 338H")).toBe("intel-badge-core-ultra-5-series-3");
    expect(badge("Intel(R) Core(TM) Ultra X9 388H")).toBe("intel-badge-core-ultra-x9-series-3");
    expect(badge("Intel(R) Core(TM) Ultra X7 358H")).toBe("intel-badge-core-ultra-x7-series-3");
    expect(badge("11th Gen Intel(R) Core(TM) i7-1165G7 @ 2.80GHz")).toBe("intel-badge-core-i7");
    expect(badge("12th Gen Intel(R) Core(TM) i3-1215U")).toBe("intel-badge-core-i3");
    expect(badge("13th Gen Intel(R) Core(TM) i9-13900K")).toBe("intel-badge-core-i9");
    expect(badge("12th Gen Intel(R) Core(TM) i9-12900K")).toBe("intel-badge-core-i9");
    expect(badge("11th Gen Intel(R) Core(TM) i3-1115G4 @ 3.00GHz")).toBe("intel-badge-core-i3");
    expect(badge("Intel(R) Core(TM) i7-14700K")).toBe("intel-badge-core-i7");
    expect(badge("Intel(R) Core(TM) 5 120U")).toBe("intel-badge-core-5-series-1");
    expect(badge("Intel(R) N100")).toBe("intel-badge-processor");
  });

  it("shows none where Intel's pages show none, or the name does not say the tier and series", () => {
    // Intel shows no badge for 10th-generation and earlier Core processors
    expect(badge("Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz")).toBeNull();
    expect(badge("Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz")).toBeNull();
    // a badge not yet seen on Intel's pages: the Core 3/5/7 of Series 2
    expect(badge("Intel(R) Core(TM) 5 210H")).toBeNull();
    // a tier without a processor number, a family Intel's pages give no badge here
    expect(badge("Intel(R) Core(TM) Ultra 5")).toBeNull();
    expect(badge("Intel(R) Xeon(R) w5-2455X")).toBeNull();
    // other makers have no badges bundled; a Core Ultra name under AMD's CPUID is not trusted at all
    expect(badge("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics", "AuthenticAMD")).toBeNull();
    expect(badge("Intel(R) Core(TM) Ultra 5 225H", "AuthenticAMD")).toBeNull();
    expect(badgeFor(null)).toBeNull();
  });

  it("never shows a badge whose file is missing: the mark falls back to the logo", () => {
    const id = cpuIdentity({ vendor: "GenuineIntel", brand: "Intel(R) Core(TM) Ultra 5 225H" });
    expect(badgeFor(id, BADGES.map((b) => ({ ...b, file: `missing-${b.file}` })))).toBeNull();
    expect(logoFor(id)).toMatchObject({ key: "intel", level: "vendor" });
  });
});
