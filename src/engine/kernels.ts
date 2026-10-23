import type { DecodeKernelProfile, KernelCategory, RawKernelProfile } from "./types";

/**
 * Map a TVM kernel name (the pipeline's entry point, e.g. "fused_dequantize1_NT_matmul5_kernel")
 * to a coarse category. Name patterns follow MLC-LLM's compiled kernels; anything unmatched is
 * "other" rather than guessed.
 */
export function categorize(name: string): KernelCategory {
  const n = name.toLowerCase();
  if (/argsort|sort|sample|top_p|softmax_with_temperature|renorm|cumsum/.test(n)) return "sampling";
  if (/attention|attn|paged_kv|batch_decode|batch_prefill|merge_state/.test(n)) return "attention";
  if (/matmul|gemv|gemm|dense/.test(n)) return "matmul";
  if (/rms_norm|layer_norm|norm/.test(n)) return "norm";
  if (/rope|rotary|kv_cache|append|transpose_append/.test(n)) return "rope / kv append";
  if (/add|mul|silu|gelu|swiglu|split|concat|cast|take|copy|reshape|softmax|divide|tanh|exp/.test(n)) return "elementwise";
  return "other";
}

/** Per decoded token: (profile of a G-token generation − profile of a 1-token generation) / (G − 1). */
export function decodeProfile(whole: RawKernelProfile, prefill: RawKernelProfile, steps: number): DecodeKernelProfile {
  const byName = new Map<string, { ns: number; passes: number }>();
  for (const k of whole.kernels) byName.set(k.name, { ns: k.ns, passes: k.passes });
  for (const k of prefill.kernels) {
    const e = byName.get(k.name) ?? { ns: 0, passes: 0 };
    byName.set(k.name, { ns: e.ns - k.ns, passes: e.passes - k.passes });
  }
  const rows = [...byName.entries()]
    .map(([name, v]) => ({ name, usPerToken: Math.max(0, v.ns) / 1e3 / steps, passesPerToken: Math.max(0, v.passes) / steps }))
    .filter((r) => r.passesPerToken > 0);
  const cats = new Map<KernelCategory, { us: number; passes: number }>();
  for (const r of rows) {
    const c = categorize(r.name);
    const e = cats.get(c) ?? { us: 0, passes: 0 };
    e.us += r.usPerToken;
    e.passes += r.passesPerToken;
    cats.set(c, e);
  }
  return {
    busyUs: Math.max(0, whole.busyNs - prefill.busyNs) / 1e3 / steps,
    spanUs: Math.max(0, whole.spanNs - prefill.spanNs) / 1e3 / steps,
    categories: [...cats.entries()].map(([category, v]) => ({ category, usPerToken: v.us, passesPerToken: v.passes })).sort((a, b) => b.usPerToken - a.usPerToken),
    top: rows.sort((a, b) => b.usPerToken - a.usPerToken).slice(0, 8),
  };
}

const EMPTY: RawKernelProfile = { available: true, passes: 0, busyNs: 0, spanNs: 0, encoders: 0, kernels: [] };

/** A single generation's profile as-is (used for the 1-token generation, i.e. prefill + first sample). */
export function wholeProfile(raw: RawKernelProfile): DecodeKernelProfile {
  return decodeProfile(raw, EMPTY, 1);
}
