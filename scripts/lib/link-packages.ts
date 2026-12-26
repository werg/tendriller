// The built @tendriller/core, @tendriller/kit, and @tendriller/runtime as packages of this repo:
// tests import templates and kit helpers from source, and tools/ imports @tendriller/{core,runtime}
// from dist/ without needing `npm --prefix tools ci` in every CI job.
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

function linkScope(dir: string, entries: readonly (readonly [string, string])[], root: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, built] of entries) {
    const target = join(root, built);
    if (!existsSync(target)) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
    symlinkSync(target, join(dir, name), 'dir');
  }
}

export function linkBuiltPackages(root: string): void {
  if (existsSync(join(root, 'node_modules'))) {
    linkScope(join(root, 'node_modules/@tendriller'), [['core', 'dist/sdk'], ['kit', 'dist/kit']], root);
  }
  if (existsSync(join(root, 'tools'))) {
    linkScope(join(root, 'tools/node_modules/@tendriller'), [['core', 'dist/sdk'], ['runtime', 'dist/runtime']], root);
  }
}
