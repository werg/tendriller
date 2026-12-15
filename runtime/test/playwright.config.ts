// Runtime tests: npx playwright test --config runtime/test/playwright.config.ts  (after npm run build)
import { defineConfig, devices } from "@playwright/test";
import { testWorkers } from "../../scripts/lib/test-workers.mjs";

export default defineConfig({
  testDir: ".",
  testMatch: ["runtime.spec.ts", "boot-retry.spec.ts", "removal-boot.spec.ts", "removal-tabs.spec.ts", "updates.spec.ts", "document-navigation.spec.ts", "transport-inspector.spec.ts", "utility-layout.spec.ts", "slots-facets.spec.ts"],
  testIgnore: ["**/tts/**"],
  timeout: 30_000,
  fullyParallel: false,
  // Each worker runs a browser: as many as memory allows, at most two
  workers: testWorkers({ max: 2, perWorkerGiB: 1 }),
  reporter: [["list"]],
  outputDir: "../../test-results/runtime",
  use: { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined }, ...devices["Desktop Chrome"], headless: true,
    trace: "retain-on-failure", screenshot: "only-on-failure" },
});
