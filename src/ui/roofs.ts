import { profileBackend, type BenchResult, type Ceilings, type DeviceProfile } from "../bench/types";
import { QUANTS } from "../model/quant";
import type { QuantId } from "../model/types";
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

/**
 * CPU roofs: llama.cpp's matmuls are block dot products, so the compute roof is the in-cache dot
 * rate for the weight format (4-bit by default), with the SIMD FMA peak as the dashed reference.
 */
export function cpuRoofs(c: Ceilings, bits: 4 | 8 = 4): Roof[] {
  const roofs: Roof[] = [];
  // Native profiles measured llama.cpp's repacked 4-bit GEMM, the roof its 4-bit prefill runs under.
  if (bits === 4 && c.gemmQ4x8) roofs.push({ id: "gemm", label: "GEMM 4-bit (repacked)", kind: "compute", value: c.gemmQ4x8 });
  else {
    const dot = bits === 8 ? (c.dotQ8 ?? c.dotQ4) : (c.dotQ4 ?? c.dotQ8);
    roofs.push({ id: "gemm", label: dot ? `Dot ${dot === c.dotQ8 ? "8-bit" : "4-bit"}` : "Dot f32", kind: "compute", value: dot ?? c.gemmF32 });
  }
  if (c.peakF32) roofs.push({ id: "peak", label: "SIMD peak f32", kind: "compute", value: c.peakF32, ghost: true });
  roofs.push({ id: "read", label: "Stream read", kind: "memory", value: c.bwRead });
  const gemv = bits === 8 ? (c.bwGemvQ8 ?? c.bwGemvQ4) : (c.bwGemvQ4x8 ?? c.bwGemvQ4 ?? c.bwGemvQ8);
  if (gemv) roofs.push({ id: "gemv", label: `GEMV ${gemv === c.bwGemvQ8 ? "8-bit" : gemv === c.bwGemvQ4x8 ? "4-bit (repacked)" : "4-bit"}`, kind: "memory", value: gemv, ghost: true });
  return roofs;
}

export function profileRoofs(p: DeviceProfile): Roof[] {
  return profileBackend(p) === "cpu" ? cpuRoofs(p.ceilings) : ceilingRoofs(p.ceilings);
}

/** Roofs that match the weight format being predicted. */
export function roofsFor(p: DeviceProfile, quant: QuantId): Roof[] {
  const q = QUANTS[quant];
  if (profileBackend(p) === "cpu") return cpuRoofs(p.ceilings, q.weightBits === 8 ? 8 : 4);
  return ceilingRoofs(p.ceilings, q.compute);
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
  const gemm =
    best("gemm-f16-") ?? best("gemm-f32-") ?? val("native-gemm-q4x8") ?? val("cpu-dot-q4") ?? val("cpu-dot-q8") ?? val("cpu-dot-f32") ?? val("native-dot-q8") ?? val("native-dot-f32");
  const peak = val("fma-f16") ?? val("fma-f32") ?? val("cpu-fma-f32") ?? val("native-fma-f32");
  const dotLabel = val("native-gemm-q4x8") ? "GEMM 4-bit" : "Dot";
  if (gemm) roofs.push({ id: "gemm", label: ok.some((r) => r.id.startsWith("cpu-") || r.id.startsWith("native-")) ? dotLabel : "GEMM", kind: "compute", value: gemm });
  if (peak) roofs.push({ id: "peak", label: "FMA peak", kind: "compute", value: peak, ghost: Boolean(gemm) });
  const read = val("read") ?? val("cpu-read") ?? val("native-read");
  const gemv = val("gemv-f16") ?? val("gemv-f32") ?? val("cpu-gemv-q4") ?? val("cpu-gemv-f32") ?? val("native-gemv-q4x8") ?? val("native-gemv-f32");
  if (read) roofs.push({ id: "read", label: "Stream read", kind: "memory", value: read });
  if (gemv) roofs.push({ id: "gemv", label: "GEMV", kind: "memory", value: gemv, ghost: Boolean(read) });
  return roofs;
}
