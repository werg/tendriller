// The Chronolog archives a test world or release kit installs:
// - when package.json pins an exact npm version (the default), deterministically pack
//   node_modules/@chronolog/<name> once into node_modules/.cache/chronolog-archives/
// - when package.json pins a local `file:` tarball, return that tarball directly.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packArchive } from '../archive-metadata.mjs';
import { ownedTempDir } from './owned-temp-dir.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const NAMES = [['session', 'peer-session'], ['pack', 'pack']];
const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

function packInstalledPackage(root, name, expectedVersion = null) {
  const pkgDir = join(root, 'node_modules/@chronolog', name);
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  if (expectedVersion && pkgJson.version !== expectedVersion) return null;
  const provPath = join(pkgDir, 'provenance.json');
  const provKey = existsSync(provPath)
    ? createHash('sha256').update(readFileSync(provPath)).digest('hex').slice(0, 12)
    : 'noprov';
  const cacheDir = join(root, 'node_modules/.cache/chronolog-archives');
  const outFile = join(cacheDir, `chronolog-${name}-${pkgJson.version}-${provKey}.tgz`);
  if (existsSync(outFile)) return outFile;
  mkdirSync(cacheDir, { recursive: true });
  const stage = ownedTempDir(`chronolog-pack-${name}-`);
  try {
    cpSync(pkgDir, join(stage, 'package'), { recursive: true, dereference: true });
    const tmpFile = `${outFile}.${process.pid}.tmp`;
    packArchive(tmpFile, stage, ['package']);
    // Atomic move into cache so parallel test workers never see a partial tarball.
    try { cpSync(tmpFile, outFile, { force: false, errorOnExist: true }); } catch {}
    rmSync(tmpFile, { force: true });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return outFile;
}

export function chronologArchives(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const specs = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
  const out = {};
  for (const [role, name] of NAMES) {
    const spec = specs[`@chronolog/${name}`];
    const candidates = [];
    if (typeof spec === 'string' && spec.startsWith('file:')) {
      candidates.push(join(root, spec.slice('file:'.length)));
    } else if (typeof spec === 'string' && EXACT_NPM_VERSION.test(spec)) {
      const packed = packInstalledPackage(root, name, spec);
      if (packed) {
        out[role] = packed;
        continue;
      }
      const distArchive = join(root, 'dist', `chronolog-${name}-${spec}.tgz`);
      if (existsSync(distArchive)) {
        out[role] = distArchive;
        continue;
      }
      const shared = packInstalledPackage(REPO_ROOT, name, spec);
      if (shared) {
        out[role] = shared;
        continue;
      }
      candidates.push(distArchive);
    }
    const provenance = join(root, 'node_modules/@chronolog', name, 'provenance.json');
    if (existsSync(provenance)) {
      const { source, dirty } = JSON.parse(readFileSync(provenance, 'utf8'));
      if (source) candidates.push(
        join(root, 'test/artifacts', `chronolog-${name}-${source.slice(0, 8)}${dirty ? '-dirty' : ''}.tgz`),
        join(root, 'test/artifacts', `chronolog-${name}-${source.slice(0, 8)}-dirty.tgz`),
        join(root, 'dist', `chronolog-${name}-${source}.tgz`));
    }
    out[role] = candidates.find(path => existsSync(path));
    if (!out[role]) throw Error(`No archive for @chronolog/${name} (looked in ${candidates.join(', ') || 'node_modules/@chronolog/' + name})`);
  }
  return out;
}
