import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import preact from "@preact/preset-vite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import pkg from "./package.json" with { type: "json" };

/**
 * Writes the app-shell precache list into dist/sw.js after the bundle is emitted.
 * The service worker caches only our own static files; model weights are cached by
 * WebLLM itself, and /api is never cached.
 */
function swPrecache(): Plugin {
  return {
    name: "roofline-sw-precache",
    apply: "build",
    closeBundle() {
      const dist = join(process.cwd(), "dist");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(dist, p).split(sep).join("/"));
        }
      };
      walk(dist);
      // The WebLLM chunk is large and only needed on Verify; it is cached at runtime on first use.
      // The intro plays once, so it is never worth a place in the offline shell.
      const precache = files.filter(
        (f) => f !== "sw.js" && f !== "og.png" && !f.startsWith("404.") && !f.startsWith("intro/") && !f.endsWith(".map") && !f.endsWith(".txt") && statSync(join(dist, f)).size < 1_500_000,
      );
      const hash = createHash("sha256");
      for (const f of precache.sort()) hash.update(f).update(readFileSync(join(dist, f)));
      const version = hash.digest("hex").slice(0, 12);
      const swPath = join(dist, "sw.js");
      const sw = readFileSync(swPath, "utf8")
        .replace("self.__PRECACHE__", JSON.stringify(["./", ...precache.filter((f) => f !== "index.html")]))
        .replace("self.__VERSION__", JSON.stringify(version));
      writeFileSync(swPath, sw);
    },
  };
}

/** The production security headers, reused by `vite preview` so CSP problems show up locally. */
function productionHeaders(): Record<string, string> {
  const cfg = JSON.parse(readFileSync(join(process.cwd(), "vercel.json"), "utf8")) as {
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
  const all = cfg.headers.find((h) => h.source === "/(.*)");
  // upgrade-insecure-requests would send WebKit to https://localhost, which the preview server does
  // not serve; production is HTTPS-only, so the directive only matters there.
  return Object.fromEntries(
    (all?.headers ?? []).map((h) => [h.key, h.key === "Content-Security-Policy" ? h.value.replace(/;\s*upgrade-insecure-requests/, "") : h.value]),
  );
}

export default defineConfig({
  plugins: [preact(), swPrecache()],
  server: {
    // Cross-origin isolation (SharedArrayBuffer) lets the CPU engine use threads; same as production.
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  preview: {
    headers: productionHeaders(),
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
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
