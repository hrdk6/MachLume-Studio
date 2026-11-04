import { defineConfig, devices } from "@playwright/test";

/**
 * The screens run against the production build (`vite preview`, which serves the window's own CSP and
 * cross-origin isolation headers) in Chromium, the engine inside the app's WebView2 window, at a wide
 * window and at the narrowest one. The native side is replaced by recorded evidence (desktop-fixtures.ts).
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
    { name: "narrow-chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } } },
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    command: "npm run preview",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
