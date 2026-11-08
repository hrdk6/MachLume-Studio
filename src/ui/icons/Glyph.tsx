/**
 * MachLume Studio's one icon set. Every glyph is drawn on the same 20-unit grid with a 1.6 stroke,
 * round caps and joins, and bodies with rounded corners, in the text colour, so icons share one weight
 * wherever they sit. Small solid shapes stand in for chips and nodes.
 */
export type GlyphName =
  // navigation and commands
  | "overview"
  | "hardware"
  | "monitor"
  | "profiler"
  | "models"
  | "step"
  | "theme"
  | "search"
  | "info"
  | "play"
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

const n = (v: number) => +v.toFixed(2);

/** A rectangle with rounded corners, as path data. */
function rr(x: number, y: number, w: number, h: number, r: number): string {
  const a = (dx: number, dy: number) => `a${r} ${r} 0 0 1 ${n(dx)} ${n(dy)}`;
  return `M${n(x + r)} ${y}h${n(w - 2 * r)}${a(r, r)}v${n(h - 2 * r)}${a(-r, r)}h${n(2 * r - w)}${a(-r, -r)}v${n(2 * r - h)}${a(r, -r)}z`;
}

/** A circle, as path data. */
const ring = (cx: number, cy: number, r: number) => `M${n(cx - r)} ${cy}a${r} ${r} 0 1 0 ${n(2 * r)} 0a${r} ${r} 0 1 0 ${n(-2 * r)} 0z`;

/** Stroked outlines, then solid parts. */
const ART: Record<GlyphName, { line?: string; solid?: string }> = {
  overview: { line: rr(3, 3, 6, 6, 1.6) + rr(11, 3, 6, 4, 1.4) + rr(11, 9, 6, 8, 1.6) + rr(3, 11, 6, 6, 1.6) },
  hardware: { line: rr(6, 6, 8, 8, 1.8) + "M8 3v3M12 3v3M8 14v3M12 14v3M3 8h3M3 12h3M14 8h3M14 12h3" },
  monitor: { line: "M2 11h3l2-5 3 9 2-6 2 2h4" },
  profiler: { line: "M11 2 5 11h5l-1 7 6-9h-5z" },
  models: { line: rr(3, 3.5, 14, 3.5, 1.4) + rr(3, 8.5, 14, 3.5, 1.4) + rr(3, 13.5, 14, 3.5, 1.4) },
  step: { line: "M4 10h12M11 5l5 5-5 5" },
  theme: { line: ring(10, 10, 7), solid: "M10 3a7 7 0 0 1 0 14z" },
  search: { line: ring(8.75, 8.75, 5.75) + "M13 13l4 4" },
  info: { line: ring(10, 10, 7.2) + "M10 9.2v4.6M10 6.4v.1" },
  play: { line: "M6 4.2v11.6l9-5.8z" },
  // die with its core, pins on four sides
  cpu: { line: rr(5, 5, 10, 10, 2) + "M8 2v3M12 2v3M8 15v3M12 15v3M2 8h3M2 12h3M15 8h3M15 12h3", solid: rr(8, 8, 4, 4, 0.9) },
  // card with a fan and its edge connector
  gpu: { line: rr(2, 4.5, 16, 10, 2) + "M5 14.5v3h8v-3M14.5 8h1.5M14.5 11h1.5" + ring(8, 9.5, 3) },
  // die holding three linked nodes
  npu: { line: rr(4, 4, 12, 12, 2.2) + "M8 1.5V4M12 1.5V4M8 16v2.5M12 16v2.5M1.5 8H4M1.5 12H4M16 8h2.5M16 12h2.5M7.5 12.5 10 7.5l2.5 5z", solid: ring(7.5, 12.5, 1.3) + ring(10, 7.5, 1.3) + ring(12.5, 12.5, 1.3) },
  // module with three chips and its contacts
  memory: { line: rr(1.5, 5, 17, 9, 1.8) + "M4.5 14v3M7.5 14v3M12.5 14v3M15.5 14v3", solid: rr(4, 7.5, 3, 4, 0.7) + rr(8.5, 7.5, 3, 4, 0.7) + rr(13, 7.5, 3, 4, 0.7) },
  // drive with its activity light
  storage: { line: rr(2, 4, 16, 12, 2.2) + "M2 11.5h16", solid: ring(14.5, 13.75, 1) },
  // plug
  power: { line: "M7 2v4M13 2v4M4.5 6h11v4l-3 4h-5l-3-4zM10 14v4" },
  // received and sent
  network: { line: "M6 17V3M2.5 6.5 6 3l3.5 3.5M14 3v14M10.5 13.5 14 17l3.5-3.5" },
  // thermometer with its column
  thermal: { line: "M8 11.3V4.2a2 2 0 0 1 4 0v7.1a4 4 0 1 1-4 0zM10 7.5v7" },
  // stopwatch: loading takes time
  timer: { line: ring(10, 11.5, 6) + "M8 2h4M10 2v3.5M10 11.5V8.5" },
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
      {art.line && <path d={art.line} fill="none" stroke="currentColor" stroke-width={1.6} stroke-linecap="round" stroke-linejoin="round" />}
      {art.solid && <path d={art.solid} fill="currentColor" />}
    </svg>
  );
}
