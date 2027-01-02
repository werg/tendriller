#!/usr/bin/env node
// Type-check every authored TypeScript project: server, runtime, contract, tutorial (kit,
// templates, consumers), tools (CLI, session, contract, scripts), tests, the browser extension, and strict (all shipped
// code with strict null checks), plus enforce the no-new-JS guardrail.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { findDisallowedJs } from './check-no-js.ts';
import { findTsHygieneViolations } from './check-ts-hygiene.ts';

const root = resolve(import.meta.dirname, '..');
const disallowed = findDisallowedJs(root);
if (disallowed.length > 0) {
  console.error(
    `Disallowed JavaScript files found (${disallowed.length}). Author all code in TypeScript (.ts):\n` +
      disallowed.map(f => `  ${f}`).join('\n'),
  );
  process.exit(1);
}
const hygiene = findTsHygieneViolations(root);
if (hygiene.length > 0) {
  console.error(
    `TypeScript hygiene violations found (${hygiene.length}):\n` +
      hygiene.map(v => `  ${v}`).join('\n'),
  );
  process.exit(1);
}

const tsc = join(root, 'node_modules/typescript/bin/tsc');
// Emit composite declarations for shared multi-runtime `contract/` + `session/` so Workers-only
// `server/tsconfig.json` type-checks cleanly against their real declarations without DOM globals.
const coreRef = spawnSync(process.execPath, [tsc, '-b', 'tsconfig.core-ref.json'], { cwd: root, stdio: 'inherit' });
if (coreRef.status !== 0) process.exit(coreRef.status ?? 1);

const projects: readonly { readonly name: string; readonly config: string }[] = [
  { name: 'server', config: 'server/tsconfig.json' },
  { name: 'runtime', config: 'runtime/tsconfig.json' },
  { name: 'contract', config: 'contract/tsconfig.json' },
  { name: 'tutorial', config: 'docs/tutorial/tsconfig.check.json' },
  { name: 'tools', config: 'tsconfig.tools.json' },
  { name: 'tests', config: 'tsconfig.tests.json' },
  { name: 'extension', config: 'extension/tsconfig.json' },
];
for (const { name, config } of projects) {
  const args = [
    tsc,
    '-p',
    config,
    '--noEmit',
    '--incremental',
    '--tsBuildInfoFile',
    `.build/${name}.tsbuildinfo`,
  ];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
