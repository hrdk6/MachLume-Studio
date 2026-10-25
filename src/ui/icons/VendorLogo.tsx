/**
 * The makers' own logos, bundled with the app (src/ui/icons/vendor, unchanged copies from Simple
 * Icons 16.35.0; sources, licence and each maker's usage rules in docs/VENDOR_LOGOS.md). They are
 * drawn in one colour, the surrounding text colour: in this app colour carries meaning (blue is a
 * measurement), so brand colours would read as data. A logo is shown only for a vendor that
 * hardware discovery identified (desktop/vendors.ts); anything else gets the generic glyph.
 */
import type { Identity, Vendor } from "../../desktop/vendors";
import { MAKER } from "../../desktop/vendors";
import { Glyph } from "./Glyph";
import amd from "./vendor/amd.svg?raw";
import intel from "./vendor/intel.svg?raw";
import nvidia from "./vendor/nvidia.svg?raw";
import qualcomm from "./vendor/qualcomm.svg?raw";

interface LogoArt {
  d: string;
  /** The drawing's own bounds inside Simple Icons' 24 × 24 box (measured with getBBox), so no padding shrinks it. */
  box: [number, number, number, number];
  /**
   * Height as a share of the mark size. Set by eye so a wide wordmark and a compact symbol carry
   * about the same weight next to a 20-unit glyph: wordmarks sit at about cap height, symbols taller.
   */
  height: number;
}

const pathOf = (svg: string): string => /<path d="([^"]+)"/.exec(svg)?.[1] ?? "";

/** Deleting a vendor's entry (and its file) removes its logo everywhere: its parts fall back to the glyph. */
export const LOGOS: Partial<Record<Vendor, LogoArt>> = {
  intel: { d: pathOf(intel), box: [0, 7.345, 24, 9.311], height: 0.6 },
  amd: { d: pathOf(amd), box: [0, 9.137, 24, 5.726], height: 0.52 },
  nvidia: { d: pathOf(nvidia), box: [0, 4.063, 24, 15.874], height: 0.74 },
  qualcomm: { d: pathOf(qualcomm), box: [1.5761, 0, 20.8478, 24], height: 0.84 },
};

/** Width and height of a vendor's logo for a mark of the given size, in CSS pixels; null without a logo. */
export function logoSize(vendor: Vendor, size: number): { width: number; height: number } | null {
  const a = LOGOS[vendor];
  if (!a?.d) return null;
  const height = size * a.height;
  return { width: (height * a.box[2]) / a.box[3], height };
}

/** A maker's logo. With `label` it is announced as the maker's name; otherwise it is decorative. */
export function VendorLogo(props: { vendor: Vendor; size?: number; label?: boolean }) {
  const a = LOGOS[props.vendor];
  const dims = logoSize(props.vendor, props.size ?? 20);
  if (!a || !dims) return null;
  const { width, height } = dims;
  return (
    <svg
      class="logo"
      data-vendor={props.vendor}
      width={+width.toFixed(2)}
      height={+height.toFixed(2)}
      viewBox={a.box.join(" ")}
      role={props.label ? "img" : undefined}
      aria-label={props.label ? MAKER[props.vendor] : undefined}
      aria-hidden={props.label ? undefined : "true"}
    >
      <path d={a.d} fill="currentColor" />
    </svg>
  );
}

/**
 * The mark for a CPU, GPU or NPU: its maker's logo when discovery identified the maker, otherwise
 * the generic glyph for that kind of part. Never breaks on missing data: no identity is the glyph.
 */
export function HardwareMark(props: { kind: "cpu" | "gpu" | "npu"; id: Identity | null | undefined; size?: number; label?: boolean }) {
  const vendor = props.id?.vendor ?? null;
  return (
    <span class="mark" title={vendor ? MAKER[vendor] : undefined}>
      {vendor && LOGOS[vendor]?.d ? <VendorLogo vendor={vendor} size={props.size} label={props.label} /> : <Glyph name={props.kind} size={props.size} />}
    </span>
  );
}
