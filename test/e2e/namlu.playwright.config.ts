import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "namlu.spec.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/namlu",
  use: { browserName: "chromium", actionTimeout: 15_000,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined },
    trace: "off", screenshot: "off" },
});
