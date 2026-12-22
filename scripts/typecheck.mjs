#!/usr/bin/env node
// Type-check every authored file: the server, runtime and contract projects, and JavaScript with
// JSDoc types in four projects: tutorial (browser and kit code under docs/tutorial), tools (the CLI,
// session, contract and scripts), tests, and strict (all shipped JavaScript, with null checks). Incremental: each project's
// .tsbuildinfo under .cache/tsc/ records the files and their versions it last checked, so tsc
// re-checks only what changed and what depends on it (CI caches the directory with the build
// cache). TENDRILLER_BUILD_CACHE=0 checks everything from scratch.
//
// The JavaScript projects are always checked from scratch (seconds): their globals.d.ts
// declares what every file sees (PageElement, the window and document overloads), and tsc's
// incremental state does not recheck the other files when a global declaration changes, so a
// cached run could pass what a clean run fails.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { buildCacheEnabled } from './lib/build-cache.mjs';

const root = resolve(import.meta.dirname, '..');
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const incremental = buildCacheEnabled();
const projects = [
  { name: 'server', config: 'server/tsconfig.json', cached: true },
  { name: 'runtime', config: 'runtime/tsconfig.json', cached: true },
  { name: 'contract', config: 'contract/tsconfig.json', cached: true },
  { name: 'tutorial', config: 'docs/tutorial/tsconfig.check.json', cached: false },
  { name: 'tools', config: 'tsconfig.tools.json', cached: false },
  { name: 'tests', config: 'tsconfig.tests.json', cached: false },
  { name: 'strict', config: 'tsconfig.strict.json', cached: false },
];
for (const { name, config, cached } of projects) {
  const args = [tsc, '-p', config, '--noEmit',
    ...(incremental && cached ? ['--incremental', '--tsBuildInfoFile', join(root, '.cache/tsc', `${name}.tsbuildinfo`)] : [])];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
