import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The desktop app's configuration: the installer's version and the window's policy come from here. */
const tauriConf = JSON.parse(readFileSync(join(process.cwd(), "src-tauri", "tauri.conf.json"), "utf8")) as { version: string; app: { security: { csp: string } } };

/**
 * The window's content-security policy, reused by `vite preview` so a policy problem shows up in the
 * end-to-end tests and not only inside the app.
 */
function windowHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy": tauriConf.app.security.csp,
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
}

export default defineConfig({
  plugins: [preact()],
  server: {
    // Cross-origin isolation (SharedArrayBuffer) lets the CPU engine use threads; the app's window has it too.
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  preview: {
    headers: windowHeaders(),
  },
  define: {
    // The version the installer and Windows show, so a report names the build a customer runs.
    __APP_VERSION__: JSON.stringify(tauriConf.version),
  },
  build: {
    target: "es2022",
    sourcemap: true,
    // Never inline WebAssembly as a data: URL: the CSP's connect-src does not allow fetching data: URLs.
    assetsInlineLimit: (file) => (file.endsWith(".wasm") ? false : undefined),
    chunkSizeWarningLimit: 7000,
  },
  worker: {
    format: "es",
  },
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
  },
});
