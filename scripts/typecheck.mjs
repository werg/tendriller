#!/usr/bin/env node
// Type-check the server, runtime and contract projects. Incremental: each project's
// .tsbuildinfo under .cache/tsc/ records the files and their versions it last checked, so tsc
// re-checks only what changed and what depends on it (CI caches the directory with the build
// cache). TENDRILLER_BUILD_CACHE=0 checks everything from scratch.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { buildCacheEnabled } from './lib/build-cache.mjs';

const root = resolve(import.meta.dirname, '..');
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const incremental = buildCacheEnabled();
for (const project of ['server', 'runtime', 'contract']) {
  const args = [tsc, '-p', `${project}/tsconfig.json`, '--noEmit',
    ...(incremental ? ['--incremental', '--tsBuildInfoFile', join(root, '.cache/tsc', `${project}.tsbuildinfo`)] : [])];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
