import { describe, expect, it } from "vitest";
import type { Vendor } from "../../src/desktop/vendors";
import { LOGOS, logoSize } from "../../src/ui/icons/VendorLogo";

const VENDORS: Vendor[] = ["intel", "amd", "nvidia", "qualcomm"];

describe("bundled vendor logos", () => {
  it("reads a drawing from every bundled file, cropped inside Simple Icons' 24-unit box", () => {
    for (const v of VENDORS) {
      const a = LOGOS[v]!;
      expect(a.d.length, v).toBeGreaterThan(100);
      expect(a.d, v).toMatch(/^[Mm][\d.\s,a-zA-Z-]+$/);
      const [x, y, w, h] = a.box;
      expect(x >= 0 && y >= 0 && x + w <= 24.001 && y + h <= 24.001, v).toBe(true);
    }
  });

  it("sizes each logo by eye: no logo taller than the mark, none much wider than a short word", () => {
    for (const v of VENDORS) {
      const s = logoSize(v, 20)!;
      expect(s.height, v).toBeLessThanOrEqual(20);
      expect(s.height, v).toBeGreaterThan(8);
      expect(s.width, v).toBeLessThan(48);
    }
    // the wordmarks are wide, the symbols compact
    expect(logoSize("amd", 20)!.width).toBeGreaterThan(logoSize("nvidia", 20)!.width);
    expect(logoSize("qualcomm", 20)!.width).toBeLessThan(logoSize("qualcomm", 20)!.height);
  });
});
