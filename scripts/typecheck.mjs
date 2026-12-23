#!/usr/bin/env node
// Type-check every authored file: the server, runtime and contract projects, and JavaScript with
// JSDoc types in four projects: tutorial (browser and kit code under docs/tutorial), tools (the CLI,
// session, contract and scripts), tests, and strict (all shipped JavaScript, with null checks).
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const projects = [
  { name: 'server', config: 'server/tsconfig.json' },
  { name: 'runtime', config: 'runtime/tsconfig.json' },
  { name: 'contract', config: 'contract/tsconfig.json' },
  { name: 'tutorial', config: 'docs/tutorial/tsconfig.check.json' },
  { name: 'tools', config: 'tsconfig.tools.json' },
  { name: 'tests', config: 'tsconfig.tests.json' },
  { name: 'strict', config: 'tsconfig.strict.json' },
];
for (const { config } of projects) {
  const args = [tsc, '-p', config, '--noEmit'];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
