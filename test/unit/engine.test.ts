import { describe, expect, it } from "vitest";
import { categorize, decodeProfile } from "../../src/engine/kernels";
import { perToken } from "../../src/engine/protocol";
import { promptFor } from "../../src/engine/prompts";
import type { RawKernelProfile } from "../../src/engine/types";

describe("kernel categories (TVM kernel names)", () => {
  it.each([
    ["fused_dequantize3_NT_matmul12_kernel", "matmul"],
    ["batch_decode_paged_kv_kernel", "attention"],
    ["batch_prefill_paged_kv_kernel", "attention"],
    ["argsort_probs_kernel", "sampling"],
    ["rms_norm1_kernel", "norm"],
    ["fused_rope_kernel", "rope / kv append"],
    ["split_silu_multiply_kernel", "elementwise"],
    ["mystery_kernel", "other"],
  ])("%s -> %s", (name, cat) => {
    expect(categorize(name)).toBe(cat);
  });
});

describe("per-token decode profile", () => {
  const raw = (ns: [string, number, number][], busy: number, span: number): RawKernelProfile => ({
    available: true,
    passes: ns.reduce((s, x) => s + x[1], 0),
    busyNs: busy,
    spanNs: span,
    encoders: 1,
    kernels: ns.map(([name, passes, n]) => ({ name, passes, ns: n })),
  });
  it("subtracts the prefill-only generation and divides by decode steps", () => {
    // 1-token generation: prefill matmuls + one sample. 5-token generation: + 4 decode steps.
    const pre = raw([["NT_matmul_prefill", 10, 1_000_000], ["argsort_probs", 1, 50_000]], 1_050_000, 1_100_000);
    const whole = raw(
      [
        ["NT_matmul_prefill", 10, 1_000_000],
        ["NT_matmul_decode", 40, 400_000],
        ["argsort_probs", 5, 250_000],
      ],
      1_650_000,
      1_800_000,
    );
    const p = decodeProfile(whole, pre, 4);
    expect(p.busyUs).toBeCloseTo(150, 9); // (1.65 ms - 1.05 ms) / 4
    const mm = p.categories.find((c) => c.category === "matmul")!;
    expect(mm.usPerToken).toBeCloseTo(100, 9);
    expect(mm.passesPerToken).toBe(10);
    expect(p.categories.find((c) => c.category === "sampling")!.usPerToken).toBeCloseTo(50, 9);
  });
  it("per-token call counts are (trial - prefill) / steps", () => {
    const t = perToken({ dispatches: 1000, submits: 70, writes: 1100, maps: 11, syncs: 1, waitMs: 120 }, { dispatches: 100, submits: 7, writes: 110, maps: 1, syncs: 1, waitMs: 20 }, 10);
    expect(t).toEqual({ dispatches: 90, submits: 6.3, writes: 99, maps: 1, syncs: 0, waitMs: 10 });
  });
});

describe("fixed prompts", () => {
  it("are deterministic and grow with the bucket", () => {
    expect(promptFor(128)).toBe(promptFor(128));
    expect(promptFor(512).length).toBeGreaterThan(promptFor(128).length);
    expect(promptFor(32)).toMatch(/Summarize the notes above/);
  });
});
