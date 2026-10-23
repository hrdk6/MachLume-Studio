import { describe, expect, it } from "vitest";
import { linearFit, median, quantile, summarize } from "../../src/bench/stats";

describe("stats", () => {
  it("median of odd and even lengths", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it("quantile interpolates", () => {
    expect(quantile([0, 10], 0.25)).toBeCloseTo(2.5);
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
  });

  it("summarize reports CV as sample std / mean", () => {
    const s = summarize([9, 10, 11]);
    expect(s.median).toBe(10);
    expect(s.cv).toBeCloseTo(0.1, 10);
    expect(s.n).toBe(3);
  });

  it("linear fit recovers slope and intercept (dispatch overhead method)", () => {
    // time(N) = 50 µs fixed + 2 µs per dispatch
    const n = [1, 32, 128, 512];
    const t = n.map((k) => 50 + 2 * k);
    const { a, b } = linearFit(n, t);
    expect(a).toBeCloseTo(50, 9);
    expect(b).toBeCloseTo(2, 9);
  });
});
