/**
 * llama.cpp's own thread count, which Ollama runs with unless num_thread is set. llama.cpp picks it by
 * a rule that differs by OS (common.cpp): on Windows every logical processor up to four and half of them
 * above; on Linux one per physical core, or one per performance core on a hybrid Intel CPU. The native
 * side applies that rule (hw.cpu.defaultThreads); without its answer (sessions saved by older versions)
 * the rule is applied here. Pure functions, unit-tested in test/unit/desktop-threads.test.ts.
 */
import type { HardwareInfo } from "./native";
import { currentOs, type Os } from "./platform";

/** The CPU facts the rule needs; `defaultThreads` is absent or 0 in sessions saved by older versions. */
export type ThreadCpu = Pick<HardwareInfo["cpu"], "logicalProcessors" | "physicalCores" | "coreClasses"> & { defaultThreads?: number };

/** Performance cores of a hybrid CPU (its first core class, the fastest); 0 on a CPU with one kind of core. */
export function performanceCores(cpu: Pick<HardwareInfo["cpu"], "coreClasses">): number {
  return cpu.coreClasses.length > 1 ? (cpu.coreClasses[0]?.cores ?? 0) : 0;
}

/** llama.cpp's rule on Windows: every logical processor up to four, half of them above. Never below 1. */
export function windowsDefaultThreads(logical: number): number {
  const n = logical > 0 ? logical : 1;
  return n <= 4 ? n : Math.floor(n / 2);
}

/** llama.cpp's default thread count on this CPU: the native side's answer, else the rule for `os`. Never below 1. */
export function llamaDefaultThreads(cpu: ThreadCpu, os: Os = currentOs()): number {
  if (cpu.defaultThreads && cpu.defaultThreads > 0) return cpu.defaultThreads;
  if (os === "linux") {
    const n = performanceCores(cpu) || cpu.physicalCores;
    if (n > 0) return n;
  }
  return windowsDefaultThreads(cpu.logicalProcessors);
}

/** How llama.cpp arrives at its default, as a phrase: "half the logical processors" (Windows), "one per physical core" (Linux). */
export function llamaDefaultRule(cpu: ThreadCpu, os: Os = currentOs()): string {
  if (os === "linux") return performanceCores(cpu) ? "one per performance core" : "one per physical core";
  return cpu.logicalProcessors > 4 ? "half the logical processors" : "every logical processor";
}

/** "llama.cpp's default (8 threads)": the label of that count wherever a thread count is chosen. */
export function llamaDefaultLabel(cpu: ThreadCpu, os: Os = currentOs()): string {
  const n = llamaDefaultThreads(cpu, os);
  return `llama.cpp's default (${n} thread${n === 1 ? "" : "s"})`;
}

/**
 * Why llama.cpp uses that many, as a sentence: "On Linux, llama.cpp uses one thread per physical core
 * unless told otherwise; Ollama runs it so unless num_thread is set."
 */
export function llamaDefaultWhy(cpu: ThreadCpu, os: Os = currentOs()): string {
  const rule = llamaDefaultRule(cpu, os).replace(/^one per /, "one thread per ");
  const few = os !== "linux" && cpu.logicalProcessors <= 4 ? " when there are four or fewer" : "";
  return `On ${os === "linux" ? "Linux" : "Windows"}, llama.cpp uses ${rule}${few} unless told otherwise; Ollama runs it so unless num_thread is set.`;
}

/** Thread counts worth trying: llama.cpp's default, one per performance core, and every logical processor. */
export function cpuThreadCandidates(cpu: ThreadCpu, os: Os = currentOs()): number[] {
  const logical = cpu.logicalProcessors > 0 ? cpu.logicalProcessors : 1;
  return [...new Set([performanceCores(cpu), llamaDefaultThreads(cpu, os), logical].filter((n) => n > 0))].sort((a, b) => a - b);
}
