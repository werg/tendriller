// Resolve kit-bundled @chronolog/browser and @chronolog/wasm-os packages for Node dynamic
// imports (`domain.mjs`, `setup.mjs`, `agent.mjs`) in a user workspace that installs
// `@tendriller/kit` without installing `@chronolog/browser` or `@chronolog/wasm-os` directly.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BUNDLED_PACKAGES = [
  { prefix: '@chronolog/browser', dirName: 'chronolog-browser' },
  { prefix: '@chronolog/wasm-os', dirName: 'wasm-os' },
];

interface ExportTarget {
  node?: string;
  import?: string;
  default?: string;
  browser?: string;
}

interface PackageManifest {
  exports?: Record<string, string | ExportTarget>;
}

const roots = new Set<string>();
let installed = false;

function resolveExportInDir(dir: string, subpath: string): string | null {
  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) return null;
  let manifest: PackageManifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest; } catch { return null; }
  const target = manifest?.exports?.[subpath];
  const file = typeof target === 'string'
    ? target
    : target?.node ?? target?.import ?? target?.default ?? target?.browser;
  if (typeof file !== 'string' || !file.startsWith('./')) return null;
  const full = join(dir, file);
  return existsSync(full) ? full : null;
}

function candidateDirs(workspaceRoot: string, dirName: string): string[] {
  const dirs = [join(workspaceRoot, 'node_modules/@tendriller/kit', dirName)];
  try {
    const kitPkg = createRequire(join(workspaceRoot, 'package.json')).resolve('@tendriller/kit/package.json');
    dirs.push(join(dirname(kitPkg), dirName));
  } catch { /* kit not installed under workspaceRoot */ }
  if (process.env.TENDRIL_SEA_RUNTIME_DIR) {
    dirs.push(join(process.env.TENDRIL_SEA_RUNTIME_DIR, 'node_modules/@tendriller/kit', dirName));
  }
  return dirs;
}

function resolveFromKit(specifier: string): string | null {
  for (const { prefix, dirName } of BUNDLED_PACKAGES) {
    if (specifier !== prefix && !specifier.startsWith(`${prefix}/`)) continue;
    const subpath = specifier === prefix ? '.' : `.${specifier.slice(prefix.length)}`;
    for (const root of roots) {
      for (const dir of candidateDirs(root, dirName)) {
        const hit = resolveExportInDir(dir, subpath);
        if (hit) return pathToFileURL(hit).href;
      }
    }
  }
  return null;
}

/**
 * Register a Node module resolve hook so workspace page files (`domain.mjs`, `setup.mjs`,
 * `agent.mjs`) can import `@chronolog/browser/*` and `@chronolog/wasm-os/*` from the
 * workspace's `@tendriller/kit` copy when those packages are not installed directly.
 * Safe to call repeatedly with one or more workspace roots.
 */
export function ensureKitPackageResolution(workspaceRoot: string): void {
  if (typeof workspaceRoot === 'string' && workspaceRoot) roots.add(workspaceRoot);
  if (installed || typeof registerHooks !== 'function') return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'ERR_MODULE_NOT_FOUND') {
          const url = resolveFromKit(specifier);
          if (url) return { url, shortCircuit: true };
        }
        throw error;
      }
    },
  });
}
