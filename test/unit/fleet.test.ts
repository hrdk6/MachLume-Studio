import { describe, expect, it } from "vitest";
import { MODEL_IDS } from "../../shared/model-ids";
import { quartiles, SubmissionSchema, summarize, type Submission } from "../../shared/fleet";
import { buildPayload, cleanToken, validatePayload } from "../../src/fleet/client";
import { MODELS } from "../../src/model/catalog";
import evidence from "../../docs/evidence/verify-arc130t-chrome155.json";
import type { DeviceProfile } from "../../src/bench/types";
import type { VerifiedRun } from "../../src/engine/types";

const profile = evidence.profile as unknown as DeviceProfile;
const runs = evidence.runs as unknown as VerifiedRun[];
const KEY = "4f9b0f3e-7d5c-4c1e-9a55-2d1f8f7f1a10";

describe("fleet payload", () => {
  const p = buildPayload(profile, runs, KEY, "1.0.0");
  it("a payload built from a real measured profile and runs passes the server schema", () => {
    expect(validatePayload(p)).toEqual([]);
    expect(p.runs.length).toBe(runs.length);
    expect(p.measure?.ceilings.gemmF32).toBeGreaterThan(0);
  });
  it("contains no free-form identifiers", () => {
    const text = JSON.stringify(p);
    expect(text).not.toMatch(/Mozilla|userAgent|description/i);
    expect(Object.keys(p.device).sort()).toEqual(["browser", "browserMajor", "fallbackAdapter", "gpuArchitecture", "gpuVendor", "mobile", "os"]);
  });
  it("rejects unknown keys and out-of-range numbers", () => {
    expect(SubmissionSchema.safeParse({ ...p, extra: 1 }).success).toBe(false);
    expect(SubmissionSchema.safeParse({ ...p, device: { ...p.device, userAgent: "x" } }).success).toBe(false);
    const bad = structuredClone(p);
    bad.measure!.ceilings.bwRead = 1e9;
    expect(SubmissionSchema.safeParse(bad).success).toBe(false);
    const bad2 = structuredClone(p);
    (bad2.runs[0] as { modelId: string }).modelId = "not-a-model";
    expect(SubmissionSchema.safeParse(bad2).success).toBe(false);
  });
  it("adapter strings are reduced to safe tokens", () => {
    expect(cleanToken("Intel <script>", 32)).toBe("intel script");
    expect(cleanToken("Xe-LPG", 48)).toBe("xe-lpg");
  });
  it("the API's model allow-list matches the data file", () => {
    expect([...MODEL_IDS]).toEqual(MODELS.map((m) => m.id));
  });
});

describe("fleet aggregation", () => {
  const base = buildPayload(profile, runs.slice(0, 1), KEY, "1.0.0");
  const variant = (vendor: string, gemm: number): Submission => ({
    ...structuredClone(base),
    device: { ...base.device, gpuVendor: vendor },
    measure: { ...structuredClone(base.measure!), ceilings: { ...base.measure!.ceilings, gemmF32: gemm, gemmF16: undefined } },
  });
  it("never derives an aggregate from fewer than the minimum number of submissions", () => {
    // One submission with many runs: no error statistics.
    const many = buildPayload(profile, runs, KEY, "1.0.0");
    expect(summarize([many], 3).errors.decode).toBeNull();
  });
  it("hides device classes below the minimum group size", () => {
    const s = summarize([variant("a", 100), variant("a", 200), variant("b", 300)], 3);
    expect(s.classes).toEqual([]);
    expect(s.smallClasses).toEqual({ count: 2, submissions: 3 });
  });
  it("reports medians and IQR once a class reaches the minimum", () => {
    const s = summarize([variant("a", 100), variant("a", 200), variant("a", 300), variant("b", 9)], 3);
    expect(s.classes.length).toBe(1);
    expect(s.classes[0]!.n).toBe(3);
    expect(s.classes[0]!.ceilings.gemmF32).toEqual({ n: 3, median: 200, q1: 150, q3: 250 });
    expect(s.errors.decode?.n).toBe(4);
  });
  it("quartiles interpolate", () => {
    expect(quartiles([1, 2, 3, 4])).toEqual({ n: 4, median: 2.5, q1: 1.75, q3: 3.25 });
    expect(quartiles([])).toBeNull();
  });
});
