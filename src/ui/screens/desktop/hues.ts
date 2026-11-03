/** Which colour each trace gets. Pure functions, unit-tested in test/unit/chart-axis.test.ts. */

/** Phosphor trace colours for series that have no part of their own, in a fixed order. */
export const TRACE = ["var(--trace-mem)", "var(--trace-comp)", "var(--trace-meas)", "var(--trace-bad)", "var(--scr-ink-2)", "var(--trace-dim)"];

/** A metric's trace colour follows its part, so the CPU is the same colour on every chart. Null when it has no part. */
export function hueOf(id: string): string | null {
  if (id === "power.package" || id === "disk.read" || id === "net.rx") return "var(--scr-ink)";
  if (id === "disk.write" || id === "net.tx") return "var(--trace-dim)";
  if (id === "power.cores" || id.startsWith("cpu.") || id.endsWith(".compute")) return "var(--trace-comp)";
  if (id.startsWith("mem.") || id.endsWith(".copy")) return "var(--trace-mem)";
  if (id.startsWith("thermal.")) return "var(--trace-bad)";
  if (id === "power.igpu" || /^(gpu|npu)\./.test(id)) return "var(--trace-meas)";
  return null;
}

/** One chart's trace colours: each metric its part's, and the next free colour where two would match. */
export function huesOf(ids: string[]): string[] {
  const used = new Set<string>();
  return ids.map((id, k) => {
    const hue = [hueOf(id), ...TRACE].find((c): c is string => Boolean(c) && !used.has(c!)) ?? TRACE[k % TRACE.length]!;
    used.add(hue);
    return hue;
  });
}
