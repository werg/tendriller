// Shipping browser suites. The Worker suite covers the current public identity,
// signed publication coherence, origin isolation and explicit speech flow.
// Supports `--part 1` (runtime/preview Playwright + node browser suites) and `--part 2`
// (test/e2e Playwright suite) so CI can run both halves in parallel; default runs all.
import { spawn } from "node:child_process";

const partIndex = process.argv.indexOf("--part");
const part = partIndex >= 0 ? process.argv[partIndex + 1] : "all";
if (!["all", "1", "2"].includes(part)) {
  console.error(`Invalid --part "${part}" (expected 1, 2, or all)`);
  process.exit(2);
}

const part1Suites = [
  ["runtime/test/playwright.config.ts"],
  ["runtime/test/tts/playwright.config.ts"],
  ["runtime/test/voice-controls.playwright.config.ts"],
  ["runtime/test/app-helpers.playwright.config.ts"],
  // Call room: real two-peer WebRTC media, presence and stalled-renegotiation recovery.
  ["runtime/test/call-room.playwright.config.ts"],
  ["tools/preview/test/preview.playwright.config.ts"],
];
const part2Suites = [
  ["test/e2e/playwright.config.ts"],
];
const suites = part === "1" ? part1Suites : part === "2" ? part2Suites : [...part1Suites.slice(0, 5), ...part2Suites, part1Suites[5]];

const failed = [];
for (const [config, ...files] of suites) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--config", config, ...files], { stdio: "inherit" });
    child.once("error", reject); child.once("exit", code => resolve(code ?? 1));
  });
  if (code) failed.push(config);
}
if (part === "all" || part === "1") {
  const starterCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', 'scripts/test/browser/refused-writes.test.mjs', 'scripts/test/browser/page-addresses.test.mjs', 'scripts/test/browser/merge-approval.test.mjs', 'scripts/test/browser/agent-connect.test.mjs', 'scripts/test/browser/starter-submission.test.mjs', 'scripts/test/browser/bench-browser-server.test.mjs', 'scripts/test/browser/inventory-submission.test.mjs', 'scripts/test/browser/knowledge-readiness.test.mjs', 'scripts/test/browser/submission-controls.test.mjs', 'scripts/test/browser/ui-patterns.test.mjs', 'scripts/test/browser/desktop-http-egress.test.mjs', 'scripts/test/browser/design-foundation.test.mjs', 'scripts/test/browser/device-linking.test.mjs', 'scripts/test/browser/session-template.test.mjs', 'scripts/test/browser/project-hub.test.mjs', 'scripts/test/browser/release-routing.test.mjs', 'scripts/test/browser/page-worker-preload.test.mjs', 'scripts/test/browser/page-boot-prestart.test.mjs', 'scripts/test/browser/builtin-loading.test.mjs', 'scripts/test/browser/page-reload.test.mjs', 'scripts/test/browser/notes-log-smoke.test.mjs', 'scripts/test/browser/use-app.test.mjs', 'scripts/test/browser/commons-template.test.mjs', 'scripts/test/browser/commons-processes.test.mjs', 'scripts/test/browser/passkey-unlock.test.mjs', 'scripts/test/browser/home-template.test.mjs', 'scripts/test/browser/home-chaos.browser.test.mjs', 'scripts/test/browser/home-setup.test.mjs', 'scripts/test/browser/home-access.test.mjs', 'scripts/test/browser/home-recovery.test.mjs', 'scripts/test/browser/home-recovery-retry.test.mjs', 'scripts/test/browser/directory-proxy-isolation.test.mjs', 'scripts/test/browser/bench-instrumentation.test.mjs', 'scripts/test/browser/branch-views.test.mjs', 'scripts/test/browser/gui-runtime.test.mjs', 'scripts/test/browser/names-ui.test.mjs', 'scripts/test/browser/private-publication.test.mjs', 'scripts/test/browser/unified-worker-and-shell.test.mjs', 'scripts/test/browser/sandbox-build-e2e.test.mjs', 'scripts/test/browser/trusted-contacts.test.mjs', 'scripts/test/browser/update-recovery.test.mjs'], { stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => resolve(code ?? 1));
  });
  if (starterCode) failed.push('starter submission lifecycle and domain UI patterns');
}
if (failed.length) {
  console.error(`Browser suites requiring attention: ${failed.join(", ")}`);
  process.exitCode = 1;
}
