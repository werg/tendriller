// The shared-browser view and topic as the kit ships them (`@tendriller/kit/chronolog-browser`).
// A user's workspace installs the kit, never `@chronolog/browser`, so a template page's
// `@chronolog/browser/viewer` and `@chronolog/browser/domain` imports build from this copy
// (tools/cli/lib/page-derivation.ts). The files come from the public package.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePackageExport, type PackageManifest } from './package-exports.ts';

export function installKitSharedBrowser(kitDir: string, packageDir: string): void {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest & { name?: string; version?: string };
  if (pkg.name !== '@chronolog/browser') throw new Error(`Expected @chronolog/browser at ${packageDir}`);
  const viewer = resolvePackageExport(packageDir, pkg, 'viewer');
  const domain = resolvePackageExport(packageDir, pkg, 'domain');
  if (!viewer || !domain) throw new Error('@chronolog/browser must export ./viewer and ./domain; build the package first');
  const out = join(kitDir, 'chronolog-browser');
  mkdirSync(out, { recursive: true });
  copyFileSync(viewer, join(out, 'viewer.js'));
  copyFileSync(domain, join(out, 'domain.js'));
  copyFileSync(join(packageDir, 'dist/src/reducer.js'), join(out, 'reducer.js'));
  writeFileSync(join(out, 'package.json'), JSON.stringify({
    name: '@chronolog/browser',
    version: pkg.version,
    type: 'module',
    exports: { './viewer': './viewer.js', './domain': './domain.js' },
  }, null, 2) + '\n');
}
