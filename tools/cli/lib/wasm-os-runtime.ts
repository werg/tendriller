/**
 * Unified zero-checkout locator for `@chronolog/wasm-os` (`os.mjs`, `packages.mjs`, `env.mjs`,
 * `converge.mjs`, `chronolog-shell.wasm`, `tendril-build.wasm`).
 *
 * Resolution priority:
 * 1. Explicit `root` / `TENDRIL_SANDBOX_ROOT` (`<root>/packages/wasm-os` or `<root>`)
 * 2. Installed `@chronolog/wasm-os` npm package
 * 3. Bundled standalone `wasm-os/` inside the Tendriller workspace / `@tendriller/kit` / repo checkout
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface WasmOsLocatorOptions {
  root?: string;
  workspaceRoot?: string | null;
}

const require = createRequire(import.meta.url);

function tryInstalledWasmOs(): string | null {
  try {
    // The package exports its entrypoint, not its package.json.
    return resolve(dirname(require.resolve('@chronolog/wasm-os')), '..');
  } catch {
    return null;
  }
}

function candidateWasmOsDirs({ root = process.env.TENDRIL_SANDBOX_ROOT, workspaceRoot = null }: WasmOsLocatorOptions = {}): string[] {
  const dirs: string[] = [];
  if (root) {
    dirs.push(resolve(root, 'packages/wasm-os'), resolve(root));
  }
  const installed = tryInstalledWasmOs();
  if (installed) dirs.push(installed);
  if (workspaceRoot) {
    dirs.push(
      resolve(workspaceRoot, 'node_modules/@chronolog/wasm-os'),
      resolve(workspaceRoot, 'node_modules/@tendriller/kit/wasm-os'),
    );
  }
  try {
    dirs.push(join(dirname(require.resolve('@tendriller/kit/package.json')), 'wasm-os'));
  } catch { /* standalone source checkout */ }
  dirs.push(
    resolve(import.meta.dirname, '../../../node_modules/@chronolog/wasm-os'),
    resolve(import.meta.dirname, '../../../../node_modules/@chronolog/wasm-os'),
  );
  return [...new Set(dirs)];
}

/** Resolve a module file inside a `@chronolog/wasm-os` directory across both `dist/*.js` (0.16+) and `src/*.mjs` (0.15). */
export function wasmOsModulePath(dir: string, file: string): string | null {
  const stem = file.replace(/\.(?:m?js|ts)$/u, '');
  for (const rel of [`dist/${stem}.js`, `dist/${stem}.mjs`, `src/${stem}.mjs`, `src/${stem}.js`]) {
    const full = join(dir, rel);
    if (existsSync(full)) return full;
  }
  return null;
}

export function resolveWasmOsDir(options: WasmOsLocatorOptions = {}): string {
  for (const dir of candidateWasmOsDirs(options)) {
    if (wasmOsModulePath(dir, 'os') !== null) return dir;
  }
  throw Object.assign(
    new Error('Chronolog Wasm OS runtime not found. Install @chronolog/wasm-os or set TENDRIL_SANDBOX_ROOT.'),
    { code: 'sandbox_runtime_missing' },
  );
}

export function resolveWasmArtifact(name: string, options: WasmOsLocatorOptions = {}): string {
  const explicit = process.env.TENDRIL_SANDBOX_WASM_DIR;
  const companions = name.includes('.continuation.')
    ? ['wasm-os-apps', 'wasm-os-tools']
    : ['wasm-os-tools', 'wasm-os-apps'];
  const files = [
    ...(explicit ? [resolve(explicit, name)] : []),
    ...candidateWasmOsDirs(options).flatMap(dir => [
      join(dir, 'artifacts', name),
      ...(name === 'chronolog-shell.wasm'
        ? []
        : companions.map(companion => join(dirname(dir), companion, 'artifacts', name))),
    ]),
  ];
  const file = files.find(file => existsSync(file));
  if (file) return file;
  throw Object.assign(
    new Error(`Sandbox Wasm artifact ${name} not found. Install @chronolog/${name === 'chronolog-shell.wasm' ? 'wasm-os' : companions[0]} or set TENDRIL_SANDBOX_WASM_DIR.`),
    { code: 'sandbox_wasm_artifacts_missing' },
  );
}

export function importWasmOsModule(file: string, options: WasmOsLocatorOptions = {}) {
  for (const dir of candidateWasmOsDirs(options)) {
    const full = wasmOsModulePath(dir, file);
    if (full !== null) return import(pathToFileURL(full).href);
  }
  throw Object.assign(
    new Error(`Missing @chronolog/wasm-os module "${file}". Install @chronolog/wasm-os or set TENDRIL_SANDBOX_ROOT.`),
    { code: 'sandbox_runtime_missing' },
  );
}
