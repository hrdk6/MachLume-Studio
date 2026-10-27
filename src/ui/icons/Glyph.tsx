/**
 * MachLume Studio's one icon set. Every glyph is drawn on the same 20-unit grid with a 1.6 stroke,
 * square caps and mitred corners, in the text colour, so icons share one weight wherever they sit.
 * Small solid squares stand in for chips and nodes. Hardware that discovery identifies shows its
 * maker's logo instead (VendorLogo); these glyphs are the fallback and everything else.
 */
export type GlyphName =
  // navigation and commands
  | "overview"
  | "hardware"
  | "monitor"
  | "profiler"
  | "models"
  | "fleet"
  | "step"
  | "theme"
  | "search"
  | "info"
  | "particles"
  // components
  | "cpu"
  | "gpu"
  | "npu"
  | "memory"
  | "storage"
  | "power"
  | "network"
  | "thermal"
  // a model run
  | "timer"
  | "prefill"
  | "decode"
  | "layers";

/** Stroked outlines, then solid parts. */
const ART: Record<GlyphName, { line?: string; solid?: string }> = {
  overview: { line: "M3 3h6v6H3zM11 3h6v4h-6zM11 9h6v8h-6zM3 11h6v6H3z" },
  hardware: { line: "M6 6h8v8H6zM8 3v3M12 3v3M8 14v3M12 14v3M3 8h3M3 12h3M14 8h3M14 12h3" },
  monitor: { line: "M2 11h3l2-5 3 9 2-6 2 2h4" },
  profiler: { line: "M11 2 5 11h5l-1 7 6-9h-5z" },
  models: { line: "M3 4h14v3H3zM3 9h14v3H3zM3 14h14v3H3z" },
  fleet: { solid: "M2.5 11.5h3v3h-3zM8.5 5.5h3v3h-3zM14.5 9.5h3v3h-3z" },
  step: { line: "M4 10h12M11 5l5 5-5 5" },
  theme: { line: "M3 3h14v14H3z", solid: "M10 3h7v14h-7z" },
  search: { line: "M3 3h10v10H3zM13 13l4 4" },
  info: { line: "M3 3h14v14H3zM10 9v5M10 6v.5" },
  // three points receding in depth
  particles: { solid: "M2.5 12.5h4v4h-4zM9 7.5h3v3H9zM14.5 3.5h2v2h-2z" },
  // die with its core, pins on four sides
  cpu: { line: "M5 5h10v10H5zM8 2v3M12 2v3M8 15v3M12 15v3M2 8h3M2 12h3M15 8h3M15 12h3", solid: "M8 8h4v4H8z" },
  // card with a fan and its edge connector
  gpu: { line: "M2 4.5h16v10H2zM5 14.5v3h8v-3M14.5 8h1.5M14.5 11h1.5M11 9.5a3 3 0 1 1-6 0 3 3 0 1 1 6 0z" },
  // die holding three linked nodes
  npu: { line: "M4 4h12v12H4zM8 1.5V4M12 1.5V4M8 16v2.5M12 16v2.5M1.5 8H4M1.5 12H4M16 8h2.5M16 12h2.5M7.5 12.5 10 7.5l2.5 5z", solid: "M6.5 11.5h2v2h-2zM9 6.5h2v2H9zM11.5 11.5h2v2h-2z" },
  // module with three chips and its contacts
  memory: { line: "M1.5 5h17v9h-17zM4.5 14v3M7.5 14v3M12.5 14v3M15.5 14v3", solid: "M4 7.5h3v4H4zM8.5 7.5h3v4h-3zM13 7.5h3v4h-3z" },
  // drive with its activity light
  storage: { line: "M2 4h16v12H2zM2 11.5h16", solid: "M13.5 13h2v1.5h-2z" },
  // plug
  power: { line: "M7 2v4M13 2v4M4.5 6h11v4l-3 4h-5l-3-4zM10 14v4" },
  // received and sent
  network: { line: "M6 17V3M2.5 6.5 6 3l3.5 3.5M14 3v14M10.5 13.5 14 17l3.5-3.5" },
  // thermometer with its column
  thermal: { line: "M8 2h4v9.5h2V18H6v-6.5h2zM10 6.5v8" },
  // stopwatch: loading takes time
  timer: { line: "M16 11.5a6 6 0 1 1-12 0 6 6 0 1 1 12 0zM8 2h4M10 2v3.5M10 11.5V8.5" },
  // the whole prompt at once: fast forward
  prefill: { line: "M3 4l6 6-6 6M10 4l6 6-6 6" },
  // one token after another
  decode: { line: "M2 10h2M6.5 10h2M11 10h2M15 6l4 4-4 4" },
  // a model's layers, placed on a device
  layers: { line: "M10 3l8 4.5-8 4.5-8-4.5zM2 12l8 4.5 8-4.5" },
};

export function Glyph(props: { name: GlyphName; size?: number; class?: string; title?: string }) {
  const art = ART[props.name];
  const size = props.size ?? 20;
  return (
    <svg
      class={`glyph${props.class ? ` ${props.class}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      role={props.title ? "img" : undefined}
      aria-label={props.title}
      aria-hidden={props.title ? undefined : "true"}
    >
      {art.line && <path d={art.line} fill="none" stroke="currentColor" stroke-width={1.6} stroke-linecap="square" stroke-linejoin="miter" />}
      {art.solid && <path d={art.solid} fill="currentColor" />}
    </svg>
  );
}
