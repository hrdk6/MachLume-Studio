/**
 * One time cursor for every chart on a screen: pointing at a moment in one chart marks it in all of
 * them. It holds a sample's time on the collector clock rather than a pixel, so on a live chart it
 * stays on the spike being read while the traces scroll under it. Only the cursor's own marks and the
 * legends subscribe, so moving it never re-renders a chart.
 */
import { useEffect, useState } from "preact/hooks";

let cursor: number | null = null;
const listeners = new Set<() => void>();
let pending = false;

export function getCursor(): number | null {
  return cursor;
}

export function setCursor(t: number | null): void {
  if (t === cursor) return;
  cursor = t;
  // Every chart on the screen repaints for each move, and reading a value needs no more than 30 a second:
  // the second frame halves what a fast sweep costs, at no visible loss.
  if (pending) return;
  pending = true;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      pending = false;
      for (const l of listeners) l();
    }),
  );
}

export function useCursor(): number | null {
  const [, force] = useState(0);
  useEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return cursor;
}
