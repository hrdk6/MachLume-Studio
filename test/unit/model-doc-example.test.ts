import { describe, expect, it } from "vitest";
import { modelById } from "../../src/model/catalog";
import { memoryEstimate } from "../../src/model/memory";
import { predict } from "../../src/model/predict";

/**
 * docs/MODEL.md §8 works this example by hand. If this test fails, either the code or the
 * document is wrong: fix whichever disagrees with the equations, then update both.
 */
describe("MODEL.md §8 worked example: Qwen2.5-0.5B-Instruct q4f16_1, P = 128, G = 64", () => {
  const m = modelById("qwen2.5-0.5b")!;
  const ceilings = { peakF32: 3800, peakF16: 6950, gemmF32: 2450, gemmF16: 3000, bwRead: 63, bwGemvF32: 70, bwGemvF16: 69, bwGemvQ4: 72, dispatchUs: 3.5, syncUs: 2900 };
  const p = predict(m, "q4f16_1", ceilings, { promptTokens: 128, genTokens: 64, kvContext: 192, batch: 1 });
  const op = (ph: typeof p.decode, name: string) => ph.ops.find((o) => o.op === name)!;

  it("decode FFN: 627,572,736 FLOP, 177,291,264 B, 2.462 ms, memory-bound", () => {
    const f = op(p.decode, "ffn");
    expect(f.flops).toBe(627_572_736);
    expect(f.bytes).toBe(177_291_264);
    expect(f.timeS * 1e3).toBeCloseTo(2.4624, 3);
    expect(f.bound).toBe("memory");
  });
  it("decode: roofline 3.933 ms + overhead 3.768 ms = 7.701 ms -> 129.9 tok/s", () => {
    expect(p.decode.roofS * 1e3).toBeCloseTo(3.9327, 3);
    expect(p.decode.dispatches).toBe(248);
    expect(p.decode.overheadS * 1e3).toBeCloseTo(3.768, 6);
    expect(p.decodeTps).toBeCloseTo(129.86, 1);
  });
  it("prefill FFN is compute-bound: 80.33 GFLOP / 3000 GFLOP/s + 2.51 G dequant / 3475 G/s = 27.50 ms", () => {
    const f = op(p.prefill, "ffn");
    expect(f.flops).toBe(80_329_310_208);
    expect(f.bound).toBe("compute");
    expect(f.timeS * 1e3).toBeCloseTo(27.499, 2);
  });
  it("TTFT = 35.14 ms roofline + 3.77 ms overhead = 38.91 ms", () => {
    expect(p.prefill.roofS * 1e3).toBeCloseTo(35.143, 2);
    expect(p.ttftS * 1e3).toBeCloseTo(38.911, 2);
  });
  it("memory at 192 tokens: 278.0 MB weights, 2.36 MB paged KV vs 50.3 MB static", () => {
    const mem = memoryEstimate(m, "q4f16_1", 192, 4096);
    expect(mem.weights).toBe(277_996_288);
    expect(mem.kvPaged).toBe(2_359_296);
    expect(mem.kvStatic).toBe(50_331_648);
  });
});
