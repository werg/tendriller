import { defineConfig } from "@playwright/test";
import { installLocalWorkerDns, LOCAL_WORKER_HOST_RULES, LOCAL_WORKER_SERVICE } from "../../scripts/e2e-network.ts";

// This config loads in both the runner (webServer readiness) and test workers
// (APIRequestContext); Chromium's resolver flag only covers browser requests.
installLocalWorkerDns();

export default defineConfig({
  testDir: ".",
  testMatch: [
    "local.spec.ts",
    "dashboard-pages.spec.ts",
    "public-and-account.spec.ts",
    "multi-user-sharing.spec.ts",
    "runtime-shell-ux.spec.ts",
    "oauth-mcp.spec.ts",
    "agentic-and-multiuser-live.spec.ts",
    "project-hub-launch.spec.ts",
    "tunnel-bridge.spec.ts",
    "declared-groups-and-privacy.spec.ts",
    "opens-in-every-browser.spec.ts",
    "verified-page.spec.ts",
    "verified-money.spec.ts",
    "alone-on-a-private-page.spec.ts",
    "a-lost-answer.spec.ts",
    "offline-branches-and-removal.spec.ts",
    "page-forks.spec.ts",
    "page-restore.spec.ts",
    "browser-storage-chaos.spec.ts",
    "git-dx-and-branches.spec.ts",
    "tts-integration.spec.ts",
    "call-direct.spec.ts",
    "approval-devices.spec.ts",
    "home-vault.spec.ts",
  ],
  timeout: 45_000,
  workers: 1,
  reporter: [["list"]],
  outputDir: "../../test-results/e2e",
  use: {
    browserName: "chromium",
    baseURL: LOCAL_WORKER_SERVICE,
    ignoreHTTPSErrors: true,
    launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined, args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}`] },
    permissions: ["camera", "microphone", "geolocation"],
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node scripts/e2e-server.ts --entry dist/engine/worker.mjs --no-bundle",
    cwd: "../..",
    url: `${LOCAL_WORKER_SERVICE}/health`,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
