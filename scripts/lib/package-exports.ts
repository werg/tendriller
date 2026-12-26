// Where a package's `exports` send an import, for the builds that bundle from a package directory.
import { join } from 'node:path';

export type ExportTarget = string | { types?: string; browser?: string; import?: string; default?: string } | null | undefined;

export interface PackageManifest {
  exports?: Record<string, ExportTarget>;
}

/** The file an `exports` entry gives an ES module importer; null for an entry with types only. */
export function exportFile(target: ExportTarget): string | null {
  return typeof target === 'string' ? target : target?.browser ?? target?.import ?? target?.default ?? null;
}

/**
 * The file of `pkg` (in `dir`) that `<name>/<subpath>` imports; null when the package does not export it.
 */
export function resolvePackageExport(dir: string, pkg: PackageManifest, subpath: string = ''): string | null {
  const key = subpath ? `./${subpath}` : '.';
  const exact = exportFile(pkg.exports?.[key]);
  if (exact) return join(dir, exact);
  for (const [pattern, target] of Object.entries(pkg.exports ?? {})) {
    if (!pattern.includes('*')) continue;
    const [prefix = '', suffix = ''] = pattern.split('*');
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const mapped = exportFile(target)?.replace('*', key.slice(prefix.length, suffix ? -suffix.length : undefined));
    if (mapped) return join(dir, mapped);
  }
  return null;
}
