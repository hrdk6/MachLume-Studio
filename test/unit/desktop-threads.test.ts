import { describe, expect, it } from "vitest";
import { threadCandidates } from "../../src/desktop/models";
import { cpuThreadCandidates, llamaDefaultLabel, llamaDefaultRule, llamaDefaultThreads, llamaDefaultWhy, performanceCores, type ThreadCpu } from "../../src/desktop/threads";

/** An 8-core, 16-thread CPU with one kind of core. */
const EIGHT: ThreadCpu = { logicalProcessors: 16, physicalCores: 8, coreClasses: [{ efficiencyClass: 0, cores: 8, logicalProcessors: 16 }] };
/** A hybrid Intel CPU: 6 performance cores with two threads each, 8 efficiency cores (Core Ultra 7 155H-like). */
const HYBRID: ThreadCpu = {
  logicalProcessors: 22,
  physicalCores: 16,
  coreClasses: [
    { efficiencyClass: 1, cores: 6, logicalProcessors: 12 },
    { efficiencyClass: 0, cores: 10, logicalProcessors: 10 },
  ],
};

describe("llama.cpp's default thread count", () => {
  it("is what the native side worked out, when it says", () => {
    expect(llamaDefaultThreads({ ...EIGHT, defaultThreads: 8 }, "linux")).toBe(8);
    expect(llamaDefaultThreads({ ...HYBRID, defaultThreads: 6 }, "linux")).toBe(6);
    expect(llamaDefaultThreads({ ...EIGHT, defaultThreads: 8 }, "windows")).toBe(8);
  });

  it("follows llama.cpp's rule for the OS in sessions saved without it (absent or 0)", () => {
    // Windows: half the logical processors above four, all of them up to four.
    expect(llamaDefaultThreads(EIGHT, "windows")).toBe(8);
    expect(llamaDefaultThreads({ ...HYBRID, defaultThreads: 0 }, "windows")).toBe(11);
    expect(llamaDefaultThreads({ logicalProcessors: 4, physicalCores: 2, coreClasses: [] }, "windows")).toBe(4);
    // Linux: one per physical core, one per performance core on a hybrid CPU.
    expect(llamaDefaultThreads(EIGHT, "linux")).toBe(8);
    expect(llamaDefaultThreads(HYBRID, "linux")).toBe(6);
  });

  it("is never 0, even from a CPU that reports no processors", () => {
    expect(llamaDefaultThreads({ logicalProcessors: 0, physicalCores: 0, coreClasses: [] }, "windows")).toBe(1);
    expect(llamaDefaultThreads({ logicalProcessors: 0, physicalCores: 0, coreClasses: [] }, "linux")).toBe(1);
  });

  it("is labelled with its count and explained for the OS", () => {
    expect(llamaDefaultLabel({ ...EIGHT, defaultThreads: 8 }, "linux")).toBe("llama.cpp's default (8 threads)");
    expect(llamaDefaultLabel({ logicalProcessors: 1, physicalCores: 1, coreClasses: [] }, "windows")).toBe("llama.cpp's default (1 thread)");
    expect(llamaDefaultRule(EIGHT, "windows")).toBe("half the logical processors");
    expect(llamaDefaultRule(EIGHT, "linux")).toBe("one per physical core");
    expect(llamaDefaultRule(HYBRID, "linux")).toBe("one per performance core");
    expect(llamaDefaultWhy(EIGHT, "windows")).toBe("On Windows, llama.cpp uses half the logical processors unless told otherwise; Ollama runs it so unless num_thread is set.");
    expect(llamaDefaultWhy(HYBRID, "linux")).toBe("On Linux, llama.cpp uses one thread per performance core unless told otherwise; Ollama runs it so unless num_thread is set.");
    expect(llamaDefaultWhy({ logicalProcessors: 4, physicalCores: 4, coreClasses: [] }, "windows")).toContain("every logical processor when there are four or fewer");
  });
});

describe("thread counts worth trying", () => {
  it("are the default, the performance cores and every logical processor", () => {
    expect(performanceCores(HYBRID)).toBe(6);
    expect(performanceCores(EIGHT)).toBe(0);
    expect(cpuThreadCandidates({ ...HYBRID, defaultThreads: 6 }, "linux")).toEqual([6, 22]);
    expect(cpuThreadCandidates(HYBRID, "windows")).toEqual([6, 11, 22]);
    expect(cpuThreadCandidates({ ...EIGHT, defaultThreads: 8 }, "linux")).toEqual([8, 16]);
  });

  it("take llama.cpp's default when given, else its Windows rule", () => {
    expect(threadCandidates(16, 0)).toEqual([8, 16]);
    expect(threadCandidates(22, 6, 6)).toEqual([6, 22]);
    expect(threadCandidates(22, 6, 0)).toEqual([6, 11, 22]);
  });
});
