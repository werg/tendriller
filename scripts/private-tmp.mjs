#!/usr/bin/env node
// Runs a command with its own temporary directory and fails if the command leaves anything in it.
//
//   node scripts/private-tmp.mjs <command> [args...]
//
// The command (and every process it starts) sees TMPDIR, TMP and TEMP set to a fresh
// `tendriller-run-<pid>-*` directory under the system's. When the command ends, anything still in
// that directory is listed and the run fails, even when the command itself passed: every test
// removes what it makes. The directory goes either way. A run killed outright (SIGKILL, a crashed
// shell) cannot clean up after itself, so each run first removes the directories of runs whose
// process is gone. Playwright's transform cache, which `@playwright/test` writes on import, goes to a
// second directory of the run that is removed without being reported: it is a tool's cache, not a
// test's leftover.
import { spawn } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { ownedTempDir } from './lib/owned-temp-dir.mjs';

export const RUN_PREFIX = 'tendriller-run-';
export const CACHE_PREFIX = 'tendriller-run-cache-';

async function main(argv) {
  if (argv.length === 0) {
    console.error('usage: node scripts/private-tmp.mjs <command> [args...]');
    return 2;
  }
  // (removed when this process ends; directories of earlier runs that were killed outright go first)
  const dir = ownedTempDir(RUN_PREFIX);
  const cache = process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR ? null : ownedTempDir(CACHE_PREFIX);
  // Tools such as vite turn on Node's compile cache, which lands in TMPDIR and outlives the command.
  const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, NODE_DISABLE_COMPILE_CACHE: '1', ...(cache ? { PLAYWRIGHT_TRANSFORM_CACHE_DIR: cache } : {}) };
  const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', env });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  const code = await new Promise(resolve => {
    child.once('error', error => { console.error(error.message); resolve(127); });
    child.once('exit', (status, signal) => resolve(status ?? (signal ? 128 : 1)));
  });
  const left = readdirSync(dir);
  rmSync(dir, { recursive: true, force: true });
  if (cache) rmSync(cache, { recursive: true, force: true });
  if (left.length > 0) {
    console.error(`\n${argv.join(' ')} left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in its temporary directory (each test must remove what it makes):`);
    for (const name of left.sort()) console.error(`  ${name}`);
    return code === 0 ? 1 : code;
  }
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
