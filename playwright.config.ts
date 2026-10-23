import { defineConfig, devices } from "@playwright/test";

/**
 * Smoke tests run against the production build (`vite preview`, which serves the same CSP as
 * Vercel). Headless Chromium usually has no WebGPU adapter, so these tests exercise the
 * fallback paths (manual ceilings, predictions, recommendations) rather than real benchmarks.
 */
export default defineConfig({
  testDir: "test/e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "mobile-chromium", use: { ...devices["Pixel 7"] } },
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    command: "npm run preview",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
