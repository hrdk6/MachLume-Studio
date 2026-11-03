import { describe, expect, it } from "vitest";
import { integrate, observe, stat, weightBytesPerToken } from "../../src/desktop/analysis";
import type { Catalog, ModelFacts, ProfileResult, Sample } from "../../src/desktop/native";

const catalog: Catalog = {
  intervalMs: 500,
  unavailable: [],
  metrics: ["cpu.util", "cpu.freq", "power.package", "mem.hard_faults", "mem.available", "disk.read", "thermal.tz00.throttle"].map((id) => ({
    id,
    label: id,
    group: "cpu",
    unit: "",
    source: "test",
    note: null,
  })),
};

/** 20 s of samples every 500 ms; values by phase: baseline 0–5 s, load 5–9 s, prefill 9–10 s, decode 10–18 s. */
function run(): ProfileResult {
  const samples: Sample[] = [];
  for (let t = 0; t <= 20_000; t += 500) {
    const phase = t <= 5000 ? "base" : t <= 9000 ? "load" : t <= 10_000 ? "prefill" : t <= 18_000 ? "decode" : "tail";
    samples.push({
      seq: t / 500,
      tMs: t,
      wallMs: t,
      collectorUs: 2000,
      values: [
        phase === "base" ? 5 : 90,
        phase === "decode" ? 3.0 : 3.6,
        phase === "base" ? 8 : 30,
        phase === "decode" ? 20 : 15,
        6,
        phase === "load" ? 1000 : 0,
        0,
      ],
    });
  }
  return {
    model: "llama3:latest",
    ollamaVersion: "0.40.10",
    requestMs: 5000,
    firstTokenMs: 10_000,
    doneMs: 18_000,
    engine: { loadMs: 3800, promptTokens: 26, promptMs: 1000, evalTokens: 81, evalMs: 8000, totalMs: 13_000, decodeTps: 10, prefillTps: 26 },
    phases: [
      { name: "baseline", startMs: 0, endMs: 5000, source: "" },
      { name: "load", startMs: 5000, endMs: 9000, source: "" },
      { name: "prefill", startMs: 9000, endMs: 10_000, source: "" },
      { name: "decode", startMs: 10_000, endMs: 18_000, source: "" },
      { name: "tail", startMs: 18_000, endMs: 20_000, source: "" },
    ],
    loaded: [{ name: "llama3:latest", sizeBytes: 5.3e9, sizeVramBytes: 0 }],
    outputChars: 300,
    catalog,
    samples,
  };
}

const facts = { opBytes: { attn: 0.6e9, ffn: 3.6e9, head: 0.4e9, embed: 0.3e9 }, vocab: 100 } as unknown as ModelFacts;

describe("the numbers of an observation", () => {
  const found = (id: string) => observe(run(), facts, { streamGBs: 78 }).find((o) => o.id === id)!;

  it("match the sentence that explains them", () => {
    const decode = found("decode-bandwidth");
    expect(decode.figures).toEqual([
      { label: "Weights streamed", value: "46", unit: "GB/s" },
      { label: "Of bandwidth", value: "59", unit: "%" },
    ]);
    expect(decode.evidence).toContain("46 GB/s");
    expect(decode.evidence).toContain("59%");
    expect(found("energy").figures).toEqual([
      { label: "Per token", value: "3", unit: "J" },
      { label: "During decode", value: "30", unit: "W" },
    ]);
  });

  it("leave out what was not measured", () => {
    const decode = observe(run(), facts).find((o) => o.id === "decode-bandwidth")!;
    expect(decode.figures?.map((f) => f.label)).toEqual(["Weights streamed"]);
  });
});

describe("desktop workload analysis", () => {
  it("averages a metric per phase", () => {
    const r = run();
    expect(stat(r, "cpu.util", "baseline").mean).toBe(5);
    expect(stat(r, "cpu.util", "decode").mean).toBe(90);
    expect(stat(r, "nope", "decode").mean).toBeNull();
  });

  it("integrates a rate over a phase (MB/s × s = MB)", () => {
    // 1000 MB/s for the 4 s load phase, sampled every 0.5 s.
    expect(integrate(run(), "disk.read", "load")).toBeCloseTo(4000, -1);
  });

  it("counts weight bytes per decoded token from the tensor table", () => {
    expect(weightBytesPerToken(facts)).toBeCloseTo(4.6e9 + 0.3e9 / 100, 0);
  });

  it("reports measured facts and labels explanations by strength", () => {
    const obs = observe(run(), facts, { streamGBs: 55, fileBytes: 4.66e9 });
    const by = (id: string) => obs.find((o) => o.id === id)!;
    expect(by("placement").title).toBe("The model ran on the CPU");
    // 4.6 GB/token × 10 tok/s = 46 GB/s, 84% of 55 GB/s: consistent with memory-bound decode, not proven.
    expect(by("decode-bandwidth").verdict).toBe("consistent");
    expect(by("energy").evidence).toContain("3 J per token");
    expect(by("clock").title).toBe("CPU clocks fell during decode");
    expect(by("load-source").verdict).toBe("consistent");
    expect(by("memory-pressure").verdict).toBe("not observed");
    expect(by("memory-pressure").concern).toBe(false);
    expect(by("clock").concern).toBe(true);
    expect(by("thermal").verdict).toBe("not observed");
  });

  it("says unknown when the reading does not exist", () => {
    const r = run();
    r.catalog = { ...catalog, metrics: catalog.metrics.filter((m) => m.id !== "power.package" && !m.id.startsWith("thermal")) };
    r.samples = r.samples.map((s) => ({ ...s, values: s.values.filter((_, i) => catalog.metrics[i]!.id !== "power.package" && !catalog.metrics[i]!.id.startsWith("thermal")) }));
    const obs = observe(r, null);
    expect(obs.find((o) => o.id === "energy")!.verdict).toBe("unknown");
    expect(obs.find((o) => o.id === "thermal")!.verdict).toBe("unknown");
    expect(obs.find((o) => o.id === "decode-bandwidth")).toBeUndefined();
  });
});
