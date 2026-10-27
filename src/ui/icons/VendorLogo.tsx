/**
 * The makers' logos, in their owners' colours (ui/icons/logos.ts says which artwork stands for which
 * hardware; docs/VENDOR_LOGOS.md where it came from). Colour carries meaning everywhere else in this
 * app, so logos stay small and sit only beside the name of the part they identify, never on a
 * reading. Each logo is drawn from the owner's file as an image, so its own styles cannot leak into
 * the page, in the owner's version for the surface it sits on: both versions are in the page and
 * the stylesheet shows one (charts are black in both themes, so they always get the dark one).
 */
import { useState } from "preact/hooks";
import type { Identity } from "../../desktop/vendors";
import { MAKER } from "../../desktop/vendors";
import { Glyph } from "./Glyph";
import { badgeFor, logoFor, logoSize, type Face, type Found, type Logo } from "./logos";

const px = (v: number) => `${+v.toFixed(2)}px`;

/** One version of a logo, cropped to its drawing and scaled to `height` without distortion. */
function Version(props: { face: Face; surface: "light" | "dark"; height: number; alt: string; onError: () => void }) {
  const { drawing, tone } = props.face;
  const k = props.height / drawing.box[3];
  return (
    <span class={`face on-${props.surface}`} style={{ width: px(drawing.box[2] * k), height: px(props.height) }}>
      <img
        src={drawing.src}
        alt={props.alt}
        data-tone={tone}
        style={{ width: px(drawing.view[0] * k), height: px(drawing.view[1] * k), margin: `${px(-drawing.box[1] * k)} 0 0 ${px(-drawing.box[0] * k)}` }}
        decoding="async"
        draggable={false}
        onError={props.onError}
      />
    </span>
  );
}

/** A logo for a mark of the given size. With `label` it is announced by name; otherwise it is decorative. */
export function VendorLogo(props: { logo: Logo; size?: number; label?: boolean; onError?: () => void }) {
  const { height } = logoSize(props.logo, props.size ?? 20);
  const alt = props.label ? props.logo.name : "";
  const onError = props.onError ?? (() => {});
  return (
    <span class="logo" data-vendor={props.logo.vendor}>
      <Version face={props.logo.light} surface="light" height={height} alt={alt} onError={onError} />
      <Version face={props.logo.dark} surface="dark" height={height} alt={alt} onError={onError} />
    </span>
  );
}

/**
 * The mark for a CPU, GPU or NPU: its product family's artwork when discovery's name for it says
 * the family and the family has artwork, else its maker's logo, else the generic glyph for that kind
 * of part. With `badge` (a height in pixels, for places with room for one), a processor whose name
 * gives its family, tier and generation shows its badge, the sticker on the PC, instead. Never breaks
 * on missing data: no identity, no artwork, or files that fail to load step down to the next
 * candidate, and finally to the glyph.
 */
export function HardwareMark(props: { kind: "cpu" | "gpu" | "npu"; id: Identity | null | undefined; size?: number; label?: boolean; badge?: number }) {
  const [failed, setFailed] = useState<string[]>([]);
  const candidates = [props.badge ? badgeFor(props.id) : null, logoFor(props.id)].filter((c): c is Found => c !== null && !failed.includes(c.key));
  const shown = candidates[0] ?? null;
  const size = shown?.level === "badge" ? props.badge : props.size;
  const maker = props.id?.vendor ? MAKER[props.id.vendor] : undefined;
  return (
    <span class="mark" title={shown?.logo.name ?? maker} data-level={shown?.level ?? "generic"} data-logo={shown?.key}>
      {shown ? (
        <VendorLogo key={shown.key} logo={shown.logo} size={size} label={props.label} onError={() => setFailed((f) => [...f, shown.key])} />
      ) : (
        <Glyph name={props.kind} size={props.size} title={props.label ? maker : undefined} />
      )}
    </span>
  );
}
