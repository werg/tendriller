#!/usr/bin/env node
// Runs a command with its own temporary directory, removed when the command ends.
//
//   node scripts/private-tmp.ts [--strict] <command> [args...]
//
// The command (and every process it starts) sees TMPDIR, TMP and TEMP set to a fresh
// `tendriller-run-<pid>-*` directory under the system's (scripts/lib/owned-temp-dir.ts
// `privateTmpdir`), so whatever it or the tools it runs leave there (Miniflare, Chrome, workerd, a
// killed test's directories) goes with the run. The directory goes however this process ends; one
// killed outright (SIGKILL, a crashed shell) is removed by the next run once its process is gone.
// Node's compile cache and Playwright's transform cache keep their places outside the run.
//
// With --strict (the Node test suites, whose tests all remove what they make), anything still in the
// directory when the command ends is listed and fails the run, even when the command passed.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { privateTmpdir } from './lib/owned-temp-dir.ts';

export const RUN_PREFIX = 'tendriller-run-';

async function main(argv: string[]): Promise<number> {
  const strict = argv[0] === '--strict';
  const command = strict ? argv.slice(1) : argv;
  if (command.length === 0) {
    console.error('usage: node scripts/private-tmp.ts [--strict] <command> [args...]');
    return 2;
  }
  const [executable, ...args] = command;
  if (!executable) {
    console.error('usage: node scripts/private-tmp.ts [--strict] <command> [args...]');
    return 2;
  }
  const dir = privateTmpdir(RUN_PREFIX);
  const child = spawn(executable, args, { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]) process.on(signal, () => child.kill(signal));
  const code = await new Promise<number>(resolveRun => {
    child.once('error', error => { console.error(error.message); resolveRun(127); });
    child.once('exit', (status, signal) => resolveRun(status ?? (signal ? 128 : 1)));
  });
  const left = strict ? readdirSync(dir) : [];
  if (left.length > 0) {
    console.error(`\n${command.join(' ')} left ${left.length} entr${left.length === 1 ? 'y' : 'ies'} in its temporary directory (each test must remove what it makes):`);
    for (const name of left.sort()) console.error(`  ${name}`);
    return code === 0 ? 1 : code;
  }
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main(process.argv.slice(2));
