import type { BenchResult, Ceilings, DeviceProfile } from "../bench/types";
import type { Roof } from "./components/RooflineChart";

/**
 * Roofs for a device: the active pair is the achievable GEMM throughput and the streaming read
 * bandwidth; FMA peaks and GEMV bandwidth are drawn as dashed references.
 */
export function ceilingRoofs(c: Ceilings, precision: "f16" | "f32" = c.gemmF16 ? "f16" : "f32"): Roof[] {
  const roofs: Roof[] = [];
  const gemm = precision === "f16" && c.gemmF16 ? c.gemmF16 : c.gemmF32;
  roofs.push({ id: "gemm", label: `GEMM ${precision === "f16" && c.gemmF16 ? "f16" : "f32"}`, kind: "compute", value: gemm });
  const peak = precision === "f16" && c.peakF16 ? c.peakF16 : c.peakF32;
  if (peak) roofs.push({ id: "peak", label: `FMA peak ${precision === "f16" && c.peakF16 ? "f16" : "f32"}`, kind: "compute", value: peak, ghost: true });
  roofs.push({ id: "read", label: "Stream read", kind: "memory", value: c.bwRead });
  const gemv = precision === "f16" && c.bwGemvF16 ? c.bwGemvF16 : c.bwGemvF32;
  if (gemv) roofs.push({ id: "gemv", label: `GEMV ${precision === "f16" && c.bwGemvF16 ? "f16" : "f32"}`, kind: "memory", value: gemv, ghost: true });
  return roofs;
}

export function profileRoofs(p: DeviceProfile): Roof[] {
  return ceilingRoofs(p.ceilings);
}

/**
 * Roofs from the results measured so far, so the roofline builds itself during a run: the FMA
 * peak appears first, the matmul roof rises as larger GEMMs finish, the slope appears with the
 * bandwidth tests.
 */
export function liveRoofs(results: BenchResult[]): Roof[] {
  const ok = results.filter((r) => r.status === "ok" && r.stat);
  const val = (id: string) => ok.find((r) => r.id === id)?.stat!.median;
  const best = (prefix: string) => {
    const v = ok.filter((r) => r.id.startsWith(prefix)).map((r) => r.stat!.median);
    return v.length ? Math.max(...v) : undefined;
  };
  const roofs: Roof[] = [];
  const gemm = best("gemm-f16-") ?? best("gemm-f32-");
  const peak = val("fma-f16") ?? val("fma-f32");
  if (gemm) roofs.push({ id: "gemm", label: "GEMM", kind: "compute", value: gemm });
  if (peak) roofs.push({ id: "peak", label: "FMA peak", kind: "compute", value: peak, ghost: Boolean(gemm) });
  const read = val("read");
  const gemv = val("gemv-f16") ?? val("gemv-f32");
  if (read) roofs.push({ id: "read", label: "Stream read", kind: "memory", value: read });
  if (gemv) roofs.push({ id: "gemv", label: "GEMV", kind: "memory", value: gemv, ghost: Boolean(read) });
  return roofs;
}
