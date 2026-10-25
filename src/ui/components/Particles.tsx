import { useEffect, useRef } from "preact/hooks";
import { useAppState } from "../../state/store";
import { Field } from "../particles/engine";

/**
 * The tile's text, line by line (x0, y0, x1, y1 in CSS pixels from the canvas), with a little
 * room: particles pass behind it faintly, so the readings stay sharp however busy the field.
 * Measured with each new reading, when the text may have changed.
 */
function textBoxes(c: HTMLCanvasElement): number[] {
  const tile = c.closest(".tile");
  if (!tile) return [];
  const base = c.getBoundingClientRect();
  const out: number[] = [];
  const range = document.createRange();
  for (const el of tile.querySelectorAll(".tile-label, .tile-value, .tile-sub")) {
    range.selectNodeContents(el);
    for (const r of range.getClientRects()) out.push(r.left - base.left - 4, r.top - base.top - 2, r.right - base.left + 4, r.bottom - base.top + 2);
  }
  return out;
}

/**
 * A part's activity as 3D particles behind its tile, coming in from the tile's left edge
 * (ui/particles/engine.ts). Decorative: the reading it follows is the number on the tile. Off when
 * the user turns the particles off from the command palette.
 */
export function Particles(props: {
  /** 0 to 1; null while there is no reading. */
  load: number | null;
  /** The part's meaning colour, as a theme token ("var(--comp)"). */
  color: string;
  /** Keeps the field's pattern stable across renders, and distinct from its neighbours'. */
  seed: string;
}) {
  const on = useAppState().settings.particles;
  const canvas = useRef<HTMLCanvasElement>(null);
  const field = useRef<Field | null>(null);
  useEffect(() => {
    if (!on || !canvas.current) return;
    const f = new Field(canvas.current, props.seed);
    field.current = f;
    return () => {
      f.dispose();
      field.current = null;
    };
  }, [on, props.seed]);
  useEffect(() => {
    field.current?.set(props.load ?? 0, props.color, canvas.current ? textBoxes(canvas.current) : []);
  }, [on, props.load, props.color, props.seed]);
  if (!on) return null;
  return (
    <div class="particles" aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}
