// Shipping browser suites. The Worker suite covers the current public identity,
// signed publication coherence, origin isolation and explicit speech flow.
// Supports `--part 1` (runtime/preview Playwright + node browser suites) and `--part 2`
// (test/e2e Playwright suite) so CI can run both halves in parallel; default runs all.
import { spawn } from "node:child_process";

const partIndex = process.argv.indexOf("--part");
const part = (partIndex >= 0 ? process.argv[partIndex + 1] : "all") ?? "all";
if (!["all", "1", "2"].includes(part)) {
  console.error(`Invalid --part "${part}" (expected 1, 2, or all)`);
  process.exit(2);
}

const part1Suites: string[][] = [
  ["runtime/test/playwright.config.ts"],
  ["runtime/test/tts/playwright.config.ts"],
  ["runtime/test/voice-controls.playwright.config.ts"],
  ["runtime/test/app-helpers.playwright.config.ts"],
  // Call room: real two-peer WebRTC media, presence and stalled-renegotiation recovery.
  ["runtime/test/call-room.playwright.config.ts"],
];
const previewSuite: string[] = ["tools/preview/test/preview.playwright.config.ts"];
const part2Suites: string[][] = [
  ["test/e2e/playwright.config.ts"],
  ["test/e2e/browser-sql-opening.playwright.config.ts"],
];
const suites = part === "1" ? [...part1Suites, previewSuite] : part === "2" ? part2Suites : [...part1Suites, ...part2Suites, previewSuite];

const failed: string[] = [];
for (const [config, ...files] of suites) {
  if (!config) continue;
  const code = await new Promise<number>((resolveRun, reject) => {
    const child = spawn(process.execPath, ["node_modules/@playwright/test/cli.js", "test", "--config", config, ...files], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => resolveRun(code ?? 1));
  });
  if (code) failed.push(config);
}
if (part === "all" || part === "1") {
  const starterTests = [
    'scripts/test/browser/refused-writes.test.ts',
    'scripts/test/browser/page-addresses.test.ts',
    'scripts/test/browser/merge-approval.test.ts',
    'scripts/test/browser/agent-connect.test.ts',
    'scripts/test/browser/starter-submission.test.ts',
    'scripts/test/browser/ui-patterns.test.ts',
    'scripts/test/browser/desktop-http-egress.test.ts',
    'scripts/test/browser/design-foundation.test.ts',
    'scripts/test/browser/device-linking.test.ts',
    'scripts/test/browser/session-template.test.ts',
    'scripts/test/browser/project-hub.test.ts',
    'scripts/test/browser/release-routing.test.ts',
    'scripts/test/browser/page-boot-prestart.test.ts',
    'scripts/test/browser/builtin-loading.test.ts',
    'scripts/test/browser/page-reload.test.ts',
    'scripts/test/browser/notes-log-smoke.test.ts',
    'scripts/test/browser/use-app.test.ts',
    'scripts/test/browser/commons-template.test.ts',
    'scripts/test/browser/commons-processes.test.ts',
    'scripts/test/browser/passkey-unlock.test.ts',
    'scripts/test/browser/home-template.test.ts',
    'scripts/test/browser/home-chaos.browser.test.ts',
    'scripts/test/browser/home-setup.test.ts',
    'scripts/test/browser/home-access.test.ts',
    'scripts/test/browser/home-recovery.test.ts',
    'scripts/test/browser/home-recovery-retry.test.ts',
    'scripts/test/browser/branch-views.test.ts',
    'scripts/test/browser/gui-runtime.test.ts',
    'scripts/test/browser/names-ui.test.ts',
    'scripts/test/browser/private-publication.test.ts',
    'scripts/test/browser/unified-worker-and-shell.test.ts',
    'scripts/test/browser/sandbox-build-e2e.test.ts',
    'scripts/test/browser/trusted-contacts.test.ts',
    'scripts/test/browser/update-recovery.test.ts',
    'scripts/test/browser/page-sources.test.ts',
  ];
  const starterCode = await new Promise<number>((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--test', ...starterTests], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => resolveRun(code ?? 1));
  });
  if (starterCode) failed.push('starter submission lifecycle and domain UI patterns');
}
if (failed.length) {
  console.error(`Browser suites requiring attention: ${failed.join(", ")}`);
  process.exitCode = 1;
}
