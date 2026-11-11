import { describe, expect, it } from "vitest";
import { nearest, niceMax, niceTicks, tickLabel } from "../../src/ui/components/axis";
import { splitLiterals } from "../../src/ui/components/bits";
import { balancedColumns } from "../../src/ui/components/useWidth";
import { hueOf, huesOf, TRACE } from "../../src/ui/screens/desktop/hues";

describe("chart axes", () => {
  it("picks a tidy maximum at or above the data", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(47)).toBe(50);
    expect(niceMax(0.3)).toBe(0.5);
    expect(niceMax(1800)).toBe(2000);
  });

  it("draws gridlines at round steps, whatever the maximum", () => {
    expect(niceTicks(100)).toEqual([0, 25, 50, 75, 100]);
    expect(niceTicks(5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(niceTicks(50)).toEqual([0, 10, 20, 30, 40, 50]);
    expect(niceTicks(2.5)).toEqual([0, 0.5, 1, 1.5, 2, 2.5]);
    expect(niceTicks(0.5)).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(niceTicks(500_000)).toEqual([0, 1e5, 2e5, 3e5, 4e5, 5e5]);
  });

  it("never draws a gridline above a fixed maximum", () => {
    expect(niceTicks(73).at(-1)).toBeLessThanOrEqual(73);
    expect(niceTicks(0)).toEqual([0]);
  });

  it("labels ticks without trailing zeros, and compacts thousands", () => {
    expect(tickLabel(0)).toBe("0");
    expect(tickLabel(2.5)).toBe("2.5");
    expect(tickLabel(75)).toBe("75");
    expect(tickLabel(1000)).toBe("1k");
    expect(tickLabel(500_000)).toBe("500k");
    expect(tickLabel(2e6)).toBe("2M");
  });
});

describe("the cursor's sample", () => {
  const points: [number, number][] = [
    [0, 1],
    [500, 2],
    [1000, 3],
  ];

  it("lands on the nearest sample", () => {
    expect(nearest(points, 500)).toEqual([500, 2]);
    expect(nearest(points, 600)).toEqual([500, 2]);
    expect(nearest(points, 800)).toEqual([1000, 3]);
  });

  it("clamps to the ends of the series", () => {
    expect(nearest(points, -50)).toEqual([0, 1]);
    expect(nearest(points, 9000)).toEqual([1000, 3]);
  });

  it("reads a gap as no value rather than a stale one", () => {
    expect(nearest(points, 5000, 2000)).toBeNull();
    expect(nearest(points, 2500, 2000)).toEqual([1000, 3]);
    expect(nearest([], 10)).toBeNull();
  });
});

describe("trace colours", () => {
  it("follow the part, on every chart and in any position", () => {
    expect(hueOf("cpu.util")).toBe("var(--trace-comp)");
    expect(hueOf("cpu.freq")).toBe("var(--trace-comp)");
    expect(hueOf("power.cores")).toBe("var(--trace-comp)");
    expect(hueOf("mem.used_pct")).toBe("var(--trace-mem)");
    expect(hueOf("gpu.luid_0x1.util")).toBe("var(--trace-meas)");
    expect(hueOf("npu.luid_0x2.util")).toBe("var(--trace-meas)");
    expect(hueOf("thermal.tz00.temp")).toBe("var(--trace-bad)");
    expect(huesOf(["cpu.util"])).toEqual(huesOf(["cpu.freq"]));
    expect(huesOf(["power.package", "power.cores", "power.igpu"])[1]).toBe(hueOf("cpu.util"));
  });

  it("name what a GPU engine does: compute as compute, copying as memory", () => {
    expect(hueOf("gpu.luid_0x1.compute")).toBe("var(--trace-comp)");
    expect(hueOf("gpu.luid_0x1.copy")).toBe("var(--trace-mem)");
    expect(hueOf("gpu.luid_0x1.3d")).toBe("var(--trace-meas)");
  });

  it("never repeat within one chart", () => {
    for (const ids of [
      ["gpu.a.mem.shared", "gpu.a.mem.dedicated"],
      ["gpu.a.power", "power.igpu"],
      ["thermal.tz00.temp", "thermal.tz01.temp", "thermal.tz02.temp"],
      ["gpu.a.3d", "gpu.a.compute", "gpu.a.copy", "gpu.a.videodecode", "gpu.a.videoprocessing"],
    ])
      expect(new Set(huesOf(ids)).size).toBe(ids.length);
  });

  it("fall back to the fixed order for a metric with no part", () => {
    expect(hueOf("app.collector")).toBeNull();
    expect(huesOf(["app.collector"])).toEqual([TRACE[0]]);
  });
});

describe("tile columns", () => {
  it("leaves no tile alone on a last row", () => {
    expect(balancedColumns(8, 1620, 220)).toBe(4);
    expect(balancedColumns(9, 1620, 220)).toBe(5);
    expect(balancedColumns(10, 1620, 220)).toBe(5);
  });

  it("keeps one row when everything fits", () => {
    expect(balancedColumns(6, 1620, 220)).toBe(6);
  });

  it("copes with a narrow window", () => {
    expect(balancedColumns(8, 1020, 220)).toBe(4);
    expect(balancedColumns(8, 100, 220)).toBe(1);
  });
});

describe("literals in a sentence", () => {
  const code = (text: string) => splitLiterals(text).filter((_, i) => i % 2);

  it("finds the commands, settings and paths to type, and leaves the sentence alone", () => {
    expect(code("Ollama takes it as the num_thread option (in a chat: /set parameter num_thread 14).")).toEqual(["num_thread", "/set parameter num_thread 14"]);
    expect(code("in a terminal, ollama pull llama3.2:3b.")).toEqual(["ollama pull llama3.2:3b"]);
    expect(code("so does a shorter context: num_ctx 2048 saves 0.3 GB")).toEqual(["num_ctx 2048"]);
    expect(code("(Ollama: set OLLAMA_IGPU_ENABLE=1 to use it)")).toEqual(["OLLAMA_IGPU_ENABLE=1"]);
    expect(code("a driver that does not exist (C:\\Windows\\System32\\npu_d3d12_umd.dll), probably")).toEqual(["C:\\Windows\\System32\\npu_d3d12_umd.dll"]);
    expect(code("Each token reads 4.36 GB of weights.")).toEqual([]);
  });

  it("finds Linux paths and commands, without the sentence's punctuation", () => {
    expect(code("The log is in ~/.local/share/app.machlumestudio.desktop/logs/crash.log.")).toEqual(["~/.local/share/app.machlumestudio.desktop/logs/crash.log"]);
    expect(code("It appears under /dev/accel once loaded, and in /sys/class/accel.")).toEqual(["/dev/accel", "/sys/class/accel"]);
    expect(code("OpenVINO in /usr/lib/x86_64-linux-gnu (version 2026.4)")).toEqual(["/usr/lib/x86_64-linux-gnu"]);
    expect(code('Run sudo systemctl edit ollama.service, add Environment="OLLAMA_IGPU_ENABLE=1" under [Service], then sudo systemctl restart ollama.')).toEqual([
      "sudo systemctl edit ollama.service",
      'Environment="OLLAMA_IGPU_ENABLE=1"',
      "[Service]",
      "sudo systemctl restart ollama",
    ]);
    expect(code("Install it with sudo apt install ./MachLume-Studio_0.5.0_amd64.deb.")).toEqual(["sudo apt install ./MachLume-Studio_0.5.0_amd64.deb"]);
    expect(code("(to join it: sudo usermod -aG render $USER, then log in again)")).toEqual(["sudo usermod -aG render $USER"]);
    // Rates and ratios are not paths.
    expect(code("It read 12 MB/s, and/or more.")).toEqual([]);
  });

  it("loses no text", () => {
    const s = "Set OLLAMA_IGPU_ENABLE=1, then restart.";
    expect(splitLiterals(s).join("")).toBe(s);
  });
});
