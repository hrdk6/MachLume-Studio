import type { Ceilings } from "../bench/types";
import { decodeOps, prefillOps } from "./ops";
import { QUANTS } from "./quant";
import type { ModelArch, OpCost, OpTiming, PhasePrediction, QuantId, Workload } from "./types";

/**
 * Roofline timing. docs/MODEL.md §5.
 * (R1) t_op = max( F/C + D/(Π/2),  B/β )        C: matmul ceiling, Π: FMA peak, D: dequant instructions, β: bandwidth
 * (R1s) t_op = F/C + B/β for a loop that cannot overlap its reads with its compute (llama.cpp's CPU
 *       decode attention, MODEL.md §12)
 * (R2) t_phase = Σ_op t_op + n_dispatch · t_dispatch + n_sync · t_sync
 * The overhead is additive because the engine (TVM/WebGPU) encodes every dispatch of a forward into
 * one command buffer, submits it, then waits: encoding, GPU work and the round trip do not overlap.
 */

export interface OverheadModel {
  /** Kernel dispatches per transformer layer per forward pass. */
  dispatchesPerLayer: number;
  /** Dispatches outside the layers per forward (embedding, final norm, LM head, sampling). */
  fixedDispatches: number;
  /** GPU->CPU round trips per forward (the sampled token must come back to the CPU). */
  syncsPerForward: number;
}

/**
 * Default dispatch structure, an assumption until a Verify run counts the real number
 * (ASSUMPTIONS.md A-10): ~10 kernels per layer (norm, QKV, RoPE + KV append, attention, O proj +
 * residual, norm, gate/up, activation, down + residual) plus ~8 outside the layers.
 */
export const DEFAULT_OVERHEAD: OverheadModel = { dispatchesPerLayer: 10, fixedDispatches: 8, syncsPerForward: 1 };

/** WebLLM's prebuilt WebGPU libraries are compiled with a 1024-token prefill chunk ("cs1k"). */
export const DEFAULT_PREFILL_CHUNK = 1024;
/** llama.cpp evaluates a prompt in micro-batches of n_ubatch = 512 tokens (its default). */
export const CPU_PREFILL_CHUNK = 512;

export interface OpCeilings {
  bw: number;
  compute: number;
  dequantRate: number;
  /** The op's memory and compute do not overlap, so their times add (R1s). */
  serial?: boolean;
}

/**
 * CPU (llama.cpp) ceiling selection, MODEL.md §10. Weight matmuls are block dot products: in prefill
 * they run at the in-cache rate of their format, in decode at the DRAM GEMV rate of that format.
 * The LM head can be stored in another type (Q6_K, Q8_0): 4-bit types use the 4-bit ceilings and
 * everything else the 8-bit ones. Attention and elementwise work run at the f32 dot rate.
 * Native profiles also carry llama.cpp's repacked 4-bit kernels (q4_0x8, used for the layer weights on
 * every AVX2 CPU) and the compute rate of llama.cpp's per-position decode attention (`attnF16`). That
 * loop reads a key row, takes a dot product, an expf and then accumulates the value row, each step
 * waiting on the one before, so its memory time adds to its compute time (R1s) instead of hiding under
 * it. Prefill attention runs a tiled path, for which the f16 dot rate stands in. Those apply where they
 * exist. The LM head keeps the plain kernels: ggml repacks it only when it is Q4_0, which Ollama's
 * files rarely use.
 */
function cpuCeilingsFor(op: OpCost["op"], phase: "decode" | "prefill", quant: QuantId, c: Ceilings, headType?: string): OpCeilings {
  const weightOp = op === "qkvo" || op === "ffn" || op === "lm_head";
  const bits = op === "lm_head" && headType ? (headType.startsWith("Q4") ? 4 : 8) : QUANTS[quant].weightBits;
  const repacked = bits === 4 && op !== "lm_head";
  const dot = bits === 4 ? ((repacked ? c.gemmQ4x8 : undefined) ?? c.dotQ4 ?? c.dotQ8) : (c.dotQ8 ?? c.dotQ4);
  const gemv = bits === 4 ? ((repacked ? c.bwGemvQ4x8 : undefined) ?? c.bwGemvQ4 ?? c.bwGemvQ8) : (c.bwGemvQ8 ?? c.bwGemvQ4);
  if (op === "attention" && phase === "decode" && c.attnF16) return { compute: c.attnF16, bw: c.bwRead, dequantRate: c.peakF32 / 2, serial: true };
  return {
    compute: weightOp ? (dot ?? c.gemmF32) : op === "attention" ? (c.dotF16 ?? c.gemmF32) : c.gemmF32,
    bw: phase === "decode" && weightOp ? (gemv ?? c.bwGemvF32) : c.bwRead,
    dequantRate: c.peakF32 / 2,
  };
}

/** Which measured ceiling applies to an op in a phase (MODEL.md §5, table "ceiling selection"). */
export function ceilingsFor(op: OpCost["op"], phase: "decode" | "prefill", quant: QuantId, c: Ceilings, headType?: string): OpCeilings {
  const q = QUANTS[quant];
  if (q.backend === "cpu") return cpuCeilingsFor(op, phase, quant, c, headType);
  const f16 = q.compute === "f16";
  const compute = f16 && c.gemmF16 ? c.gemmF16 : c.gemmF32;
  const peak = f16 && c.peakF16 ? c.peakF16 : c.peakF32;
  let bw = c.bwRead;
  if (phase === "decode" && (op === "qkvo" || op === "ffn" || op === "lm_head")) {
    // Weight streaming in decode is a matrix-vector product: use the GEMV bandwidth of that format.
    bw = q.dequant ? (c.bwGemvQ4 ?? c.bwGemvF32) : f16 ? (c.bwGemvF16 ?? c.bwGemvF32) : c.bwGemvF32;
  }
  return { bw, compute, dequantRate: peak / 2 };
}

/** (R1) Time one op under the roofline and report which side bound it. */
export function timeOp(op: OpCost, ceil: OpCeilings): OpTiming {
  const computeS = op.flops / (ceil.compute * 1e9) + op.dequantOps / (ceil.dequantRate * 1e9);
  const memoryS = op.bytes / (ceil.bw * 1e9);
  return {
    ...op,
    intensity: op.bytes > 0 ? op.flops / op.bytes : Infinity,
    computeS,
    memoryS,
    timeS: ceil.serial ? computeS + memoryS : Math.max(computeS, memoryS),
    bound: computeS >= memoryS ? "compute" : "memory",
    bwUsed: ceil.bw,
    computeUsed: ceil.compute,
  };
}

function timePhase(ops: OpCost[], kind: "decode" | "prefill", quant: QuantId, c: Ceilings, dispatches: number, syncs: number, headType?: string): PhasePrediction {
  const timed = ops.map((o) => timeOp(o, ceilingsFor(o.op, kind, quant, c, headType)));
  const roofS = timed.reduce((s, o) => s + o.timeS, 0);
  // The engine runs in a Web Worker, so its round trip is the one measured in a worker when available.
  const overheadS = (dispatches * c.dispatchUs + syncs * (c.syncWorkerUs ?? c.syncUs)) * 1e-6;
  return {
    ops: timed,
    roofS,
    dispatches,
    overheadS,
    totalS: roofS + overheadS,
    flops: timed.reduce((s, o) => s + o.flops, 0),
    bytes: timed.reduce((s, o) => s + o.bytes, 0),
  };
}

export function dispatchesPerForward(m: ModelArch, oh: OverheadModel): number {
  return m.layers * oh.dispatchesPerLayer + oh.fixedDispatches;
}

/** Mean KV length seen by the G-1 decode steps after a P-token prompt: (P+1 + ... + P+G-1)/(G-1) = P + G/2. */
export function meanDecodeContext(P: number, G: number): number {
  return P + G / 2;
}

/** (R3) Time per decoded token at the mean context; tokens/s = 1 / t. */
export function predictDecode(m: ModelArch, quant: QuantId, c: Ceilings, w: Workload, oh: OverheadModel = DEFAULT_OVERHEAD): PhasePrediction {
  const ctx = meanDecodeContext(w.promptTokens, w.genTokens);
  return timePhase(decodeOps(m, quant, ctx, w.batch), "decode", quant, c, dispatchesPerForward(m, oh), oh.syncsPerForward, m.engine[quant]?.headType);
}

/** (R4) TTFT = prefill of P tokens (in chunks of the engine's prefill chunk) + first-token sampling. */
/**
 * Prefill of P prompt tokens. `past` tokens are already in the KV cache (an engine that reused a
 * cached prefix): they are not evaluated, but the P tokens attend to them.
 */
export function predictPrefill(m: ModelArch, quant: QuantId, c: Ceilings, P: number, oh: OverheadModel = DEFAULT_OVERHEAD, chunk = DEFAULT_PREFILL_CHUNK, past = 0): PhasePrediction {
  const chunks = Math.max(1, Math.ceil(P / chunk));
  // Each chunk is a separate forward pass: weights are re-read, and later chunks attend to the
  // tokens cached by earlier ones. Costs are summed per op class.
  let ops: OpCost[] = [];
  for (let i = 0; i < chunks; i++) {
    const n = Math.min(chunk, P - i * chunk);
    const part = prefillOps(m, quant, n, past + i * chunk, i === chunks - 1);
    ops = i === 0 ? part : ops.map((o, k) => ({ ...o, flops: o.flops + part[k]!.flops, bytes: o.bytes + part[k]!.bytes, dequantOps: o.dequantOps + part[k]!.dequantOps }));
  }
  return timePhase(ops, "prefill", quant, c, chunks * dispatchesPerForward(m, oh), oh.syncsPerForward, m.engine[quant]?.headType);
}

export interface Prediction {
  ttftS: number;
  decodeTps: number;
  prefill: PhasePrediction;
  decode: PhasePrediction;
}

export function predict(m: ModelArch, quant: QuantId, c: Ceilings, w: Workload, oh: OverheadModel = DEFAULT_OVERHEAD): Prediction {
  const chunk = QUANTS[quant].backend === "cpu" ? CPU_PREFILL_CHUNK : DEFAULT_PREFILL_CHUNK;
  const prefill = predictPrefill(m, quant, c, w.promptTokens, oh, chunk);
  const decode = predictDecode(m, quant, c, w, oh);
  return { ttftS: prefill.totalS, decodeTps: 1 / decode.totalS, prefill, decode };
}
