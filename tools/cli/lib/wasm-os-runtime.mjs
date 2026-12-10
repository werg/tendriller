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

const require = createRequire(import.meta.url);

function tryInstalledWasmOs() {
  try {
    // The package exports its entrypoint, not its package.json.
    return resolve(dirname(require.resolve('@chronolog/wasm-os')), '..');
  } catch {
    return null;
  }
}

function candidateWasmOsDirs({ root = process.env.TENDRIL_SANDBOX_ROOT, workspaceRoot = null } = {}) {
  const dirs = [];
  if (root) {
    dirs.push(resolve(root, 'packages/wasm-os'), resolve(root));
  }
  const installed = tryInstalledWasmOs();
  if (installed) dirs.push(installed);
  if (workspaceRoot) {
    dirs.push(
      resolve(workspaceRoot, 'templates/commons/wasm-os'),
      resolve(workspaceRoot, 'node_modules/@tendriller/kit/templates/commons/wasm-os'),
    );
  }
  try {
    dirs.push(join(dirname(require.resolve('@tendriller/kit/package.json')), 'templates/commons/wasm-os'));
  } catch { /* standalone source checkout */ }
  dirs.push(
    resolve(import.meta.dirname, '../../../docs/tutorial/templates/commons/wasm-os'),
    resolve(import.meta.dirname, '../../../../docs/tutorial/templates/commons/wasm-os'),
  );
  return [...new Set(dirs)];
}

export function resolveWasmOsDir(options = {}) {
  for (const dir of candidateWasmOsDirs(options)) {
    if (existsSync(join(dir, 'src/os.mjs'))) return dir;
  }
  throw Object.assign(
    new Error('Chronolog Wasm OS runtime not found. Install @chronolog/wasm-os, set TENDRIL_SANDBOX_ROOT, or use a Tendriller workspace with templates/commons/wasm-os.'),
    { code: 'sandbox_runtime_missing' },
  );
}

export function resolveWasmArtifactsDir(options = {}) {
  const explicit = process.env.TENDRIL_SANDBOX_WASM_DIR;
  if (explicit && existsSync(join(explicit, 'chronolog-shell.wasm')) && existsSync(join(explicit, 'tendril-build.wasm'))) {
    return resolve(explicit);
  }
  for (const dir of candidateWasmOsDirs(options)) {
    const artifacts = join(dir, 'artifacts');
    if (existsSync(join(artifacts, 'chronolog-shell.wasm')) && existsSync(join(artifacts, 'tendril-build.wasm'))) {
      return artifacts;
    }
  }
  throw Object.assign(
    new Error('Sandbox Wasm artifacts (chronolog-shell.wasm, tendril-build.wasm) not found. Set TENDRIL_SANDBOX_WASM_DIR or use a Tendriller workspace with templates/commons/wasm-os.'),
    { code: 'sandbox_wasm_artifacts_missing' },
  );
}

export function importWasmOsModule(file, options = {}) {
  for (const dir of candidateWasmOsDirs(options)) {
    const full = join(dir, 'src', file);
    if (existsSync(full)) return import(pathToFileURL(full).href);
  }
  throw Object.assign(
    new Error(`Missing @chronolog/wasm-os module "${file}". Install @chronolog/wasm-os or set TENDRIL_SANDBOX_ROOT.`),
    { code: 'sandbox_runtime_missing' },
  );
}
