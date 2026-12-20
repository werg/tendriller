// Shipping browser suites. The Worker suite covers the current public identity,
// signed publication coherence, origin isolation and explicit speech flow.
import { spawn } from "node:child_process";

const suites = [
  ["runtime/test/playwright.config.ts"],
  ["runtime/test/tts/playwright.config.ts"],
  ["runtime/test/voice-controls.playwright.config.ts"],
  ["runtime/test/app-helpers.playwright.config.ts"],
  // Call room: real two-peer WebRTC media, presence and stalled-renegotiation recovery.
  ["runtime/test/call-room.playwright.config.ts"],
  ["test/e2e/playwright.config.ts"],
  ["tools/preview/test/preview.playwright.config.ts"],
];
const failed = [];
for (const [config, ...files] of suites) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--config", config, ...files], { stdio: "inherit" });
    child.once("error", reject); child.once("exit", code => resolve(code ?? 1));
  });
  if (code) failed.push(config);
}
const starterCode = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--test', 'scripts/test/browser/merge-approval.test.mjs', 'scripts/test/browser/starter-submission.test.mjs', 'scripts/test/browser/bench-browser-server.test.mjs', 'scripts/test/browser/inventory-submission.test.mjs', 'scripts/test/browser/knowledge-readiness.test.mjs', 'scripts/test/browser/submission-controls.test.mjs', 'scripts/test/browser/ui-patterns.test.mjs', 'scripts/test/browser/desktop-http-egress.test.mjs', 'scripts/test/browser/design-foundation.test.mjs', 'scripts/test/browser/device-linking.test.mjs', 'scripts/test/browser/session-template.test.mjs', 'scripts/test/browser/project-hub.test.mjs', 'scripts/test/browser/release-routing.test.mjs', 'scripts/test/browser/page-worker-preload.test.mjs', 'scripts/test/browser/page-boot-prestart.test.mjs', 'scripts/test/browser/builtin-loading.test.mjs', 'scripts/test/browser/page-reload.test.mjs', 'scripts/test/browser/notes-log-smoke.test.mjs', 'scripts/test/browser/commons-template.test.mjs', 'scripts/test/browser/commons-processes.test.mjs', 'scripts/test/browser/passkey-unlock.test.mjs', 'scripts/test/browser/home-template.test.mjs', 'scripts/test/browser/home-chaos.browser.test.mjs', 'scripts/test/browser/home-setup.test.mjs', 'scripts/test/browser/home-access.test.mjs', 'scripts/test/browser/home-recovery.test.mjs', 'scripts/test/browser/home-recovery-retry.test.mjs', 'scripts/test/browser/directory-proxy-isolation.test.mjs', 'scripts/test/browser/bench-instrumentation.test.mjs', 'scripts/test/browser/branch-views.test.mjs', 'scripts/test/browser/gui-runtime.test.mjs', 'scripts/test/browser/names-ui.test.mjs', 'scripts/test/browser/private-publication.test.mjs', 'scripts/test/browser/unified-worker-and-shell.test.mjs', 'scripts/test/browser/sandbox-build-e2e.test.mjs', 'scripts/test/browser/trusted-contacts.test.mjs', 'scripts/test/browser/update-recovery.test.mjs'], { stdio: 'inherit' });
  child.once('error', reject); child.once('exit', code => resolve(code ?? 1));
});
if (starterCode) failed.push('starter submission lifecycle and domain UI patterns');
if (failed.length) {
  console.error(`Browser suites requiring attention: ${failed.join(", ")}`);
  process.exitCode = 1;
}
