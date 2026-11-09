import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("the version", () => {
  it("is one number for the installer, the native core and the interface", () => {
    // The installer and Windows show tauri.conf.json's; crash records carry Cargo.toml's; the
    // interface shows the same one (vite.config.ts reads it from tauri.conf.json).
    const installer = (JSON.parse(read("src-tauri/tauri.conf.json")) as { version: string }).version;
    const core = /^version\s*=\s*"([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
    const pkg = (JSON.parse(read("package.json")) as { version: string }).version;
    expect(installer).toMatch(/^\d+\.\d+\.\d+$/);
    expect(core).toBe(installer);
    expect(pkg).toBe(installer);
  });
});
