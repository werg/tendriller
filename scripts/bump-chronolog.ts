/**
 * Bump Tendriller's pinned Chronolog tarballs from either:
 *   - published npm releases (`--from-npm <version>`), or
 *   - a local Chronolog checkout (`--from-local <chronolog-dir>`).
 *
 * Keeps `test/artifacts/`, `package.json`, and `package-lock.json` consistent and
 * verifies `scripts/session-pin.ts` (provenance + sha512 lockfile integrity).
 *
 * Usage:
 *   npm run bump:chronolog -- --from-npm 0.2.0 --prune
 *   npm run bump:chronolog -- --from-local ../chronolog --allow-dirty --prune
 *   npm run bump:chronolog -- --from-local ../chronolog --release --prune
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { readLockedSessionArchive, readSessionPin, validateSessionProvenance } from './session-pin.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

export type ChronologPackageKey = 'peer-session' | 'pack';

export interface ChronologPackageSpec {
  readonly npmName: string;
  readonly prefix: string;
  readonly buildScript: string;
  readonly localOutDir: string;
  readonly provenanceFormat: string;
  readonly requireProfile: string | null;
  readonly requireZeroNativeBuild: boolean;
  readonly requireNativeRtcExport: boolean;
}

export interface RetiredPackageSpec {
  readonly npmName: string;
  readonly prefix: string;
}

export interface PackageMetadata {
  name?: string;
  version?: string;
  exports?: Record<string, string | { import?: string; default?: string }>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface ChronologProvenance {
  format?: string;
  repository?: string;
  source: string;
  sourceTree: string;
  dirty?: boolean;
  profile?: string;
  zeroNativeBuild?: boolean;
  [key: string]: unknown;
}

export interface TarballMetadata {
  metadata: PackageMetadata;
  provenance: ChronologProvenance;
  files: Map<string, Buffer>;
}

export interface BumpChronologOptions {
  targetDir: string;
  fromNpm?: string | null;
  fromLocal?: string | null;
  packages?: ChronologPackageKey[];
  artifactRelDir?: string;
  allowDirty?: boolean;
  release?: boolean;
  skipBuild?: boolean;
  noInstall?: boolean;
  prune?: boolean;
  dryRun?: boolean;
  registry?: string | null;
  log?: (line: string) => void;
}

export interface PinnedPackageResult {
  pkgKey: ChronologPackageKey;
  npmName: string;
  version: string | undefined;
  pinValue: string;
  source: string;
  dirty: boolean | undefined;
}

export interface BumpChronologResult {
  source: string | null;
  dirty: boolean;
  pinned: PinnedPackageResult[];
  pruned: string[];
  retired: string[];
  dryRun: boolean;
}

const DEFAULT_PACKAGES: ChronologPackageKey[] = ['peer-session', 'pack'];

/**
 * Packages this bump pinned before Chronolog stopped shipping them: pruning drops their dependency,
 * lock entry, installed copy and tarballs. Other @chronolog/* packages (Chronolog OS's wasm-os
 * family) are pinned elsewhere and never touched.
 */
export const RETIRED_PACKAGES: readonly RetiredPackageSpec[] = Object.freeze([
  // Chronolog 5449a66e: ML-DSA-65 and the record codec are @chronolog/peer-session/signing
  Object.freeze({ npmName: '@chronolog/authority', prefix: 'chronolog-authority-' }),
]);

export const PACKAGE_SPECS: Readonly<Record<ChronologPackageKey, ChronologPackageSpec>> = Object.freeze({
  'peer-session': Object.freeze({
    npmName: '@chronolog/peer-session',
    prefix: 'chronolog-peer-session-',
    buildScript: 'tools/package-peer-session.mjs',
    localOutDir: 'artifacts/peer-session',
    provenanceFormat: 'chronolog-peer-session-package/v3',
    requireProfile: 'chronolog-interpretation-v1',
    requireZeroNativeBuild: true,
    requireNativeRtcExport: true,
  }),
  pack: Object.freeze({
    npmName: '@chronolog/pack',
    prefix: 'chronolog-pack-',
    buildScript: 'tools/package-pack.mjs',
    localOutDir: 'artifacts/pack',
    provenanceFormat: 'chronolog-pack-package/v1',
    requireProfile: null,
    requireZeroNativeBuild: false,
    requireNativeRtcExport: false,
  }),
});

export function readTarballEntries(bytes: Uint8Array): Map<string, Buffer> {
  const tar = gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 });
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return files;
    const text = (start: number, end: number) => header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '');
    const octal = (value: string) => {
      assert(/^[0-7]+$/.test(value.trim()), 'INVALID_TAR_NUMBER');
      return parseInt(value.trim(), 8);
    };
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(sum, octal(text(148, 156)), 'INVALID_TAR_CHECKSUM');
    const size = octal(text(124, 136));
    const name = [text(345, 500), text(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    const type = text(156, 157);
    offset += 512;
    assert(offset + size <= tar.length, 'TRUNCATED_TAR');
    if (type === '' || type === '0') {
      assert(!files.has(name), `DUPLICATE_TAR_ENTRY:${name}`);
      files.set(name, tar.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / 512) * 512;
  }
  throw new Error('TRUNCATED_TAR');
}

export function readTarballMetadata(tarballPath: string): TarballMetadata {
  const bytes = readFileSync(tarballPath);
  const files = readTarballEntries(bytes);
  const pkgBytes = files.get('package/package.json');
  const provBytes = files.get('package/provenance.json');
  assert(pkgBytes, `TARBALL_MISSING_PACKAGE_JSON:${tarballPath}`);
  assert(provBytes, `TARBALL_MISSING_PROVENANCE:${tarballPath}`);
  return {
    metadata: JSON.parse(pkgBytes.toString('utf8')) as PackageMetadata,
    provenance: JSON.parse(provBytes.toString('utf8')) as ChronologProvenance,
    files,
  };
}

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

export function validateChronologTarball(
  pkgKey: ChronologPackageKey,
  tarballPath: string,
  { allowDirty = false }: { allowDirty?: boolean } = {},
): { metadata: PackageMetadata; provenance: ChronologProvenance } {
  const spec = PACKAGE_SPECS[pkgKey];
  assert(spec, `UNKNOWN_CHRONOLOG_PACKAGE:${pkgKey}`);
  const { metadata, provenance, files } = readTarballMetadata(tarballPath);
  assert.equal(metadata.name, spec.npmName, `UNEXPECTED_PACKAGE_NAME:${metadata.name}`);
  assert.equal(provenance.format, spec.provenanceFormat, `INVALID_PROVENANCE_FORMAT:${provenance.format}`);
  assert.equal(provenance.repository, 'werg/chronolog', `INVALID_PROVENANCE_REPOSITORY:${provenance.repository}`);
  assert.match(provenance.source, /^[a-f0-9]{40}$/, 'INVALID_PROVENANCE_SOURCE');
  assert.match(provenance.sourceTree, /^[a-f0-9]{40}$/, 'INVALID_PROVENANCE_TREE');
  if (!allowDirty) {
    assert.equal(provenance.dirty, false, `DIRTY_CHRONOLOG_TARBALL:${pkgKey}`);
    // A local build without --release is a clean snapshot, `0.2.3-g<sha>`: a prerelease, which no
    // `>=0.2.0` range accepts. The bump installs with --legacy-peer-deps and passes, but CI's `npm ci`
    // fails ERESOLVE on @chronolog/wasm-os's peer of @chronolog/peer-session (seen on every pin
    // committed from a snapshot). A pin to commit is a release: --release, or --from-npm.
    assert(RELEASE_VERSION.test(metadata.version ?? ''), `RELEASE_VERSION_REQUIRED:${pkgKey}@${metadata.version} (build with --release, or use --from-npm)`);
  }
  if (spec.requireProfile) {
    assert.equal(provenance.profile, spec.requireProfile, `INVALID_PROVENANCE_PROFILE:${provenance.profile}`);
  }
  if (spec.requireZeroNativeBuild) {
    assert.equal(provenance.zeroNativeBuild, true, 'ZERO_NATIVE_BUILD_REQUIRED');
  }
  if (spec.requireNativeRtcExport) {
    const entry = metadata.exports?.['./webrtc-native'];
    const nativeEntry = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
    assert(
      typeof nativeEntry === 'string' &&
      nativeEntry.startsWith('./') &&
      !nativeEntry.split('/').includes('..') &&
      files.has(`package/${nativeEntry.slice(2)}`),
      'NATIVE_RTC_EXPORT_REQUIRED',
    );
  }
  if (!allowDirty && pkgKey === 'peer-session') {
    validateSessionProvenance(provenance);
  }
  return { metadata, provenance };
}

export function canonicalTarballName(pkgKey: ChronologPackageKey, provenance: Pick<ChronologProvenance, 'source' | 'dirty'>): string {
  const spec = PACKAGE_SPECS[pkgKey];
  assert(spec, `UNKNOWN_CHRONOLOG_PACKAGE:${pkgKey}`);
  const shortSha = provenance.source.slice(0, 8);
  return `${spec.prefix}${shortSha}${provenance.dirty ? '-dirty' : ''}.tgz`;
}

function npmCommand(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function latestTarballIn(dir: string, prefix: string): string {
  const files = readdirSync(dir).filter(f => f.startsWith(prefix) && f.endsWith('.tgz'));
  assert(files.length > 0, `NO_TARBALL_FOUND:${dir}`);
  const withTime = files.map(f => ({ path: join(dir, f), mtimeMs: statSync(join(dir, f)).mtimeMs }));
  withTime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const latest = withTime[0];
  assert(latest, `NO_TARBALL_FOUND:${dir}`);
  return latest.path;
}

function fetchFromNpm(
  pkgKey: ChronologPackageKey,
  version: string,
  tempDir: string,
  { registry }: { registry?: string | null } = {},
): string {
  const spec = PACKAGE_SPECS[pkgKey];
  const args = ['pack', `${spec.npmName}@${version}`, '--pack-destination', tempDir];
  if (registry) args.push('--registry', registry);
  const out = execFileSync(npmCommand(), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const filename = out.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
  assert(filename && filename.endsWith('.tgz'), `NPM_PACK_FAILED:${spec.npmName}@${version}`);
  return join(tempDir, filename);
}

function resolveFromLocal(
  pkgKey: ChronologPackageKey,
  chronologDir: string,
  { allowDirty = false, release = false, skipBuild = false }: { allowDirty?: boolean; release?: boolean; skipBuild?: boolean } = {},
): string {
  const spec = PACKAGE_SPECS[pkgKey];
  const outAbs = join(chronologDir, spec.localOutDir);
  if (!skipBuild) {
    const buildFlags = release ? ['--release'] : (allowDirty ? ['--allow-dirty'] : []);
    execFileSync(process.execPath, [spec.buildScript, ...buildFlags, '--output', spec.localOutDir], {
      cwd: chronologDir,
      stdio: 'inherit',
    });
  }
  return latestTarballIn(outAbs, spec.prefix);
}

export function bumpChronologPins(options: BumpChronologOptions): BumpChronologResult {
  const {
    targetDir,
    fromNpm = null,
    fromLocal = null,
    packages = DEFAULT_PACKAGES,
    artifactRelDir = 'test/artifacts',
    allowDirty = false,
    release = false,
    skipBuild = false,
    noInstall = false,
    prune = false,
    dryRun = false,
    registry = null,
    log = (line: string) => process.stdout.write(`${line}\n`),
  } = options;

  assert(Boolean(fromNpm) !== Boolean(fromLocal), 'Provide exactly one of --from-npm <version> or --from-local <dir>');
  assert(!(release && allowDirty), 'Cannot combine --release and --allow-dirty');
  assert(!(fromNpm && allowDirty), 'Cannot combine --from-npm and --allow-dirty (published npm tarballs must be clean)');

  const resolvedTarget = resolve(targetDir);
  const targetPkgPath = join(resolvedTarget, 'package.json');
  const targetPkg = JSON.parse(readFileSync(targetPkgPath, 'utf8')) as PackageMetadata;
  const artifactAbsDir = join(resolvedTarget, artifactRelDir);
  const tempDir = fromNpm ? ownedTempDir('tendriller-bump-chronolog-') : null;

  interface StagedPin extends PinnedPackageResult {
    sourceTarball: string;
    destAbs: string;
    destName: string;
  }

  const results: StagedPin[] = [];
  try {
    for (const pkgKey of packages) {
      const spec = PACKAGE_SPECS[pkgKey];
      assert(spec, `UNKNOWN_CHRONOLOG_PACKAGE:${pkgKey}`);

      const sourceTarball = fromNpm && tempDir
        ? fetchFromNpm(pkgKey, fromNpm, tempDir, { registry })
        : resolveFromLocal(pkgKey, resolve(fromLocal!), {
            allowDirty,
            release,
            skipBuild: skipBuild || dryRun,
          });

      const effectiveAllowDirty = Boolean(fromLocal && !release && allowDirty);
      const { metadata, provenance } = validateChronologTarball(pkgKey, sourceTarball, {
        allowDirty: effectiveAllowDirty,
      });

      const destName = canonicalTarballName(pkgKey, provenance);
      const destAbs = join(artifactAbsDir, destName);
      const pinValue = `file:${relative(resolvedTarget, destAbs).replaceAll('\\', '/')}`;

      results.push({
        pkgKey,
        npmName: spec.npmName,
        version: metadata.version,
        source: provenance.source,
        dirty: provenance.dirty,
        sourceTarball,
        destAbs,
        destName,
        pinValue,
      });
    }

    // Verify all packages came from the same Chronolog source commit when bumping together.
    const uniqueSources = new Set(results.map(r => r.source));
    assert.equal(
      uniqueSources.size,
      1,
      `CHRONOLOG_SOURCE_MISMATCH:${results.map(r => `${r.pkgKey}=${r.source.slice(0, 8)}`).join(',')}`,
    );

    if (!dryRun) {
      mkdirSync(artifactAbsDir, { recursive: true });
    }

    const pruned: string[] = [];
    // Pruning drops the packages this bump used to pin (RETIRED_PACKAGES): dependency, lock entry, tarballs
    const retired: string[] = [];
    if (prune) {
      for (const { npmName } of RETIRED_PACKAGES) {
        let had = false;
        for (const field of ['dependencies', 'devDependencies'] as const) {
          const deps = targetPkg[field];
          if (!deps || !Object.hasOwn(deps, npmName)) continue;
          delete deps[npmName];
          had = true;
        }
        if (had) { retired.push(npmName); log(`${dryRun ? '[dry-run] ' : ''}dropped ${npmName}, which Chronolog no longer ships`); }
      }
      if (!dryRun) {
        for (const { prefix } of RETIRED_PACKAGES) {
          for (const existing of readdirSync(artifactAbsDir)) {
            if (!existing.startsWith(prefix) || !existing.endsWith('.tgz')) continue;
            unlinkSync(join(artifactAbsDir, existing));
            pruned.push(join(artifactRelDir, existing));
            log(`  pruned ${join(artifactRelDir, existing)}`);
          }
        }
      }
    }
    for (const item of results) {
      const spec = PACKAGE_SPECS[item.pkgKey];
      if (prune && !dryRun) {
        for (const existing of readdirSync(artifactAbsDir)) {
          if (existing.startsWith(spec.prefix) && existing.endsWith('.tgz') && existing !== item.destName) {
            unlinkSync(join(artifactAbsDir, existing));
            pruned.push(join(artifactRelDir, existing));
            log(`  pruned ${join(artifactRelDir, existing)}`);
          }
        }
      }
      if (!dryRun) {
        copyFileSync(item.sourceTarball, item.destAbs);
      }
      if (targetPkg.dependencies && Object.hasOwn(targetPkg.dependencies, item.npmName)) {
        targetPkg.dependencies[item.npmName] = item.pinValue;
      } else {
        targetPkg.devDependencies ??= {};
        targetPkg.devDependencies[item.npmName] = item.pinValue;
      }
      log(`${dryRun ? '[dry-run] ' : ''}pinned ${item.npmName}@${item.version} -> ${item.pinValue}`);
    }

    if (!dryRun) {
      writeFileSync(targetPkgPath, `${JSON.stringify(targetPkg, null, 2)}\n`, 'utf8');
      if (!noInstall) {
        const lockPath = join(resolvedTarget, 'package-lock.json');
        try {
          const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { packages?: Record<string, unknown> };
          if (lock?.packages && typeof lock.packages === 'object') {
            let stripped = false;
            for (const name of [...results.map(item => item.npmName), ...retired]) {
              if (Object.hasOwn(lock.packages, `node_modules/${name}`)) {
                delete lock.packages[`node_modules/${name}`];
                stripped = true;
              }
            }
            if (stripped) writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
          }
        } catch {}
        for (const name of [...results.map(item => item.npmName), ...retired]) {
          rmSync(join(resolvedTarget, 'node_modules', ...name.split('/')), { recursive: true, force: true });
        }
        log(`Refreshing package-lock.json & node_modules in ${resolvedTarget}...`);
        execFileSync(npmCommand(), ['install', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], {
          cwd: resolvedTarget,
          stdio: 'inherit',
        });
        if (packages.includes('peer-session')) {
          const lockedPin = readLockedSessionArchive(resolvedTarget);
          log(`Verified lockfile sha512 & archive pin (${lockedPin.sha256.slice(0, 12)}...)`);
          if (!allowDirty) {
            const sessionPin = readSessionPin(resolvedTarget);
            log(`Verified session-pin provenance (source=${sessionPin.source})`);
          }
        }
      }
    }

    return {
      source: results[0]?.source ?? null,
      dirty: results.some(r => r.dirty),
      pinned: results.map(({ pkgKey, npmName, version, pinValue, source, dirty }) => ({
        pkgKey,
        npmName,
        version,
        pinValue,
        source,
        dirty,
      })),
      pruned,
      retired,
      dryRun,
    };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'from-npm': { type: 'string' },
      'from-local': { type: 'string' },
      packages: { type: 'string', default: DEFAULT_PACKAGES.join(',') },
      'artifact-dir': { type: 'string', default: 'test/artifacts' },
      target: { type: 'string', default: resolve(import.meta.dirname, '..') },
      registry: { type: 'string' },
      'allow-dirty': { type: 'boolean', default: false },
      release: { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
      'no-install': { type: 'boolean', default: false },
      prune: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help || (!values['from-npm'] && !values['from-local'])) {
    process.stderr.write(
      'Usage:\n' +
      '  node scripts/bump-chronolog.ts --from-npm <version> [--prune] [--dry-run] [--no-install]\n' +
      '  node scripts/bump-chronolog.ts --from-local <chronolog-dir> [--allow-dirty|--release] [--skip-build] [--prune] [--dry-run] [--no-install]\n',
    );
    process.exit(values.help ? 0 : 1);
  }

  bumpChronologPins({
    targetDir: values.target,
    fromNpm: values['from-npm'] ?? null,
    fromLocal: values['from-local'] ?? null,
    packages: values.packages.split(',').map(s => s.trim()).filter(Boolean) as ChronologPackageKey[],
    artifactRelDir: values['artifact-dir'],
    registry: values.registry ?? null,
    allowDirty: values['allow-dirty'],
    release: values.release,
    skipBuild: values['skip-build'],
    noInstall: values['no-install'],
    prune: values.prune,
    dryRun: values['dry-run'],
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
