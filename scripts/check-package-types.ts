#!/usr/bin/env node
// A strict TypeScript project outside the repository imports every module @tendriller/core,
// kit, runtime and tools export (from dist/): a type they name but do not ship is an error here.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

type ExportTarget = string | { types?: string; default?: string };

const root = resolve(import.meta.dirname, '..');
const cwd = ownedTempDir('tendriller-package-types-');
const modules = join(cwd, 'node_modules');
let status = 1;
try {
  for (const scope of ['@tendriller', '@types', '@chronolog']) mkdirSync(join(modules, scope), { recursive: true });
  // Copies: a link would resolve their imports from the repository's own node_modules
  for (const [name, from] of [['core', 'sdk'], ['kit', 'kit'], ['runtime', 'runtime'], ['tools', 'tools']] as const) {
    cpSync(join(root, 'dist', from), join(modules, '@tendriller', name), { recursive: true });
  }
  for (const name of ['@chronolog/peer-session', 'esbuild-wasm', '@types/node', 'undici-types'] as const) {
    symlinkSync(join(root, 'node_modules', name), join(modules, name), 'dir');
  }
  const lines: string[] = [];
  for (const name of ['core', 'kit', 'runtime', 'tools'] as const) {
    const directory = join(modules, '@tendriller', name);
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
      exports: Record<string, ExportTarget>;
    };
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (typeof target === 'string' || !target.types) continue;
      const ext = target.types.endsWith('.d.mts') ? '.d.mts' : '.d.ts';
      const keys = key.includes('*')
        ? readdirSync(join(directory, dirname(target.types)))
            .filter(file => file.endsWith(ext))
            .map(file => key.replace('*', file.slice(0, -ext.length)))
        : [key];
      for (const each of keys) lines.push(`export type * as m${lines.length} from '@tendriller/${name}${each.slice(1)}';`);
    }
  }
  writeFileSync(join(cwd, 'consumer.mts'), lines.join('\n') + '\n');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2024',
        module: 'NodeNext',
        lib: ['ES2024', 'DOM', 'DOM.Iterable', 'DOM.AsyncIterable'],
        strict: true,
        // Catches cross-package `.d.mts` drift between `@chronolog/*` and `@tendriller/*` at build time.
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
      },
      files: ['consumer.mts'],
    }),
  );
  status = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', cwd], { cwd, stdio: 'inherit' }).status ?? 1;
  if (status === 0) console.log(`Package types passed: ${lines.length} modules`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
process.exitCode = status;
