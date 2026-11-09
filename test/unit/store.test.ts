import { describe, expect, it } from "vitest";
import { defaultSettings, sanitize } from "../../src/state/store";

describe("stored state", () => {
  it("keeps what is well formed", () => {
    const s = sanitize({
      v: 1,
      profiles: [{ id: "p1", ceilings: { bwRead: 50 } }],
      activeProfileId: "p1",
      runs: [{ id: "r1" }],
      settings: { theme: "dark", ramGB: 16, benchReps: 9, benchBudgetS: 60 },
      inFlightRun: null,
      threadSweep: { points: [] },
      npuBench: null,
    });
    expect(s.profiles).toHaveLength(1);
    expect(s.activeProfileId).toBe("p1");
    expect(s.runs).toHaveLength(1);
    expect(s.settings).toEqual({ theme: "dark", ramGB: 16, benchReps: 9, benchBudgetS: 60 });
    expect(s.threadSweep).toEqual({ points: [] });
  });

  it("falls back field by field, instead of failing at every start", () => {
    const s = sanitize({
      v: 1,
      profiles: null,
      runs: "not a list",
      settings: { theme: "neon", ramGB: -1, benchReps: Number.NaN, benchBudgetS: 1e9 },
      threadSweep: { points: null },
      npuBench: { results: 3 },
    });
    expect(s.profiles).toEqual([]);
    expect(s.runs).toEqual([]);
    expect(s.settings).toEqual(defaultSettings);
    expect(s.threadSweep).toBeNull();
    expect(s.npuBench).toBeNull();
  });

  it("drops profiles it cannot use, and another version's data", () => {
    expect(sanitize({ v: 1, profiles: [{ id: 3, ceilings: {} }, { ceilings: {} }, { id: "p" }, "x"] }).profiles).toEqual([]);
    expect(sanitize({ v: 2, profiles: [{ id: "p", ceilings: {} }] }).profiles).toEqual([]);
    expect(sanitize(null)).toEqual(sanitize(undefined));
    expect(sanitize([]).settings).toEqual(defaultSettings);
  });
});
