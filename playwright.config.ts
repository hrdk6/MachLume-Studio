import { defineConfig, devices } from "@playwright/test";

/**
 * Smoke tests run against the production build (`vite preview`, which serves the same CSP and
 * cross-origin isolation headers as Vercel), in all three browser engines and at phone and desktop
 * sizes. Headless browsers usually have no WebGPU adapter, so these tests exercise the CPU path
 * (real WebAssembly benchmarks), predictions and recommendations rather than GPU benchmarks.
 * Locally, pick engines with --project (Playwright's Firefox may not launch on every machine).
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
    { name: "desktop-firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "desktop-webkit", use: { ...devices["Desktop Safari"] } },
    { name: "mobile-webkit", use: { ...devices["iPhone 15"] } },
  ],
  webServer: {
    command: "npm run preview",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
