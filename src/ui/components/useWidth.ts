import { useLayoutEffect, useRef, useState } from "preact/hooks";

/**
 * An SVG's rendered width in CSS pixels, kept current. A chart that draws in exactly that many units
 * renders its text and lines at their true size at any width and pixel density, instead of being
 * stretched or shrunk by a fixed viewBox.
 */
export function useWidth(fallback: number) {
  const ref = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = Math.round(el.getBoundingClientRect().width);
    if (first > 0) setW(first);
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      if (next > 0) setW(next);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}
