import type { Ceilings, DeviceProfile } from "../bench/types";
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
