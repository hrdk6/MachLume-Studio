import { describe, expect, it } from "vitest";
import { isUsableSession } from "../../src/ui/screens/desktop/useCalibration";

describe("saved sessions", () => {
  it("are analysed only when they hold a run", () => {
    expect(isUsableSession({ label: "x", result: { model: "llama3:latest", engine: { decodeTps: 12 }, phases: [] } })).toBe(true);
    const bad: unknown[] = [
      null,
      "x",
      {},
      { label: "only a label" },
      { result: null },
      { result: { model: "m", phases: [] } },
      { result: { model: 1, engine: {}, phases: [] } },
      { result: { model: "m", engine: {}, phases: {} } },
    ];
    for (const s of bad) expect(isUsableSession(s), JSON.stringify(s)).toBe(false);
  });
});
