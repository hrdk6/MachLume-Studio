import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DRAWINGS, FAMILY_LOGO, LOGOS, logoFor, logoSize, VENDOR_LOGO, type Logo } from "../../src/ui/icons/logos";

const DIR = new URL("../../src/ui/icons/vendor/", import.meta.url);
const SOURCES = JSON.parse(readFileSync(new URL("SOURCES.json", DIR), "utf8")) as { files: Record<string, { owner: string; origin: string; copy: string; copyright: string; sha256: string }> };
const svgs = readdirSync(DIR).filter((f) => f.endsWith(".svg"));
const read = (file: string) => readFileSync(new URL(file, DIR));
const logos = Object.entries(LOGOS) as [string, Logo][];

describe("bundled vendor logos", () => {
  it("bundles exactly the files SOURCES.json records, each unchanged (SHA-256), with its origin and copyright status", () => {
    expect(new Set(svgs)).toEqual(new Set(Object.keys(SOURCES.files)));
    for (const [file, src] of Object.entries(SOURCES.files)) {
      expect(createHash("sha256").update(read(file)).digest("hex"), file).toBe(src.sha256);
      for (const field of [src.owner, src.origin, src.copy, src.copyright]) expect(field, file).toBeTruthy();
    }
    // every file is used, and every drawing has a file
    expect(new Set(DRAWINGS.map((d) => d.file))).toEqual(new Set(svgs));
  });

  it("holds only drawings: no scripts, event handlers, embedded documents, raster images or anything fetched from elsewhere", () => {
    for (const file of svgs) {
      const text = read(file).toString("utf8");
      expect(text, file).toMatch(/<svg[\s>]/);
      expect(text, file).not.toMatch(/<script|<foreignObject|<image|<iframe|\son[a-z]+\s*=|javascript:|@import|url\(\s*["']?https?:/i);
      expect(text, file).not.toMatch(/(?:xlink:)?href\s*=\s*["']\s*(https?:|\/\/|data:)/i);
    }
  });

  it("records each file's own view box, and a drawing box inside it", () => {
    for (const d of DRAWINGS) {
      const text = read(d.file).toString("utf8");
      const vb = /viewBox="([^"]+)"/.exec(text)?.[1]?.trim().split(/[\s,]+/).map(Number);
      expect(vb, d.file).toBeDefined();
      expect(vb![2], d.file).toBeCloseTo(d.view[0], 1);
      expect(vb![3], d.file).toBeCloseTo(d.view[1], 1);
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
