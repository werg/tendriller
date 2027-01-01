// Shipping browser suites. The Worker suite covers the current public identity,
// signed publication coherence, origin isolation and explicit speech flow.
// Supports `--part 1` (runtime/preview Playwright + node browser suites) and `--part 2`
// (test/e2e Playwright suite) so CI can run both halves in parallel; default runs all.
import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { VARIANTS } from "./desktop-e2e-ci.ts";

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
  // Every browser test file runs here except those the Desktop matrix (desktop-e2e.yml) runs, so
  // a new file needs no registration to be run.
  const matrix = new Set(Object.values(VARIANTS).map(variant => variant.file));
  const starterTests = globSync('scripts/test/browser/*.test.ts')
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => !matrix.has(file))
    .sort();
  const starterCode = await new Promise<number>((resolveRun, reject) => {
    const child = spawn(process.execPath, ['--test', ...starterTests], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => resolveRun(code ?? 1));
  });
  if (starterCode) failed.push('scripts/test/browser');
}
if (failed.length) {
  console.error(`Browser suites requiring attention: ${failed.join(", ")}`);
  process.exitCode = 1;
}
