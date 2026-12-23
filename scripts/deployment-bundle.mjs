// Seal and restore the bytes consumed by Wrangler; never rebuild during promotion.
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packArchive } from './archive-metadata.mjs';
import { verifyReleaseArtifacts } from './release-composition.mjs';
import { ownedTempDir } from './lib/owned-temp-dir.mjs';

// The only paths a sealed deployment contains. runtime-release.json is a gitignored
// build output that source-bundled Workers import.
const paths = ['dist/engine', 'dist/runtime', 'dist/sdk', 'dist/kit', 'dist/tools', 'server/public', 'server/src/runtime-release.json'];
/** Whether an archive entry belongs to the sealed deployment: one of `paths` or inside one. */
export const isDeploymentPath = path => !path.split('/').includes('..') &&
  paths.some(prefix => path === prefix || path.startsWith(prefix + '/'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pack = (root, file, exclude = []) => packArchive(file, root, paths, { exclude });
function previousRuntimePaths(root, current) {
  const prefix = 'server/public/_tendril/runtime', directory = join(root, prefix);
  return existsSync(directory) ? readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name) && name !== current)
    .map(name => prefix + '/' + name) : [];
}
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function homeRelease(root, manifest) {
  const bytes = readFileSync(join(root, 'server/public/_tendril/home-bundle/manifest.json'));
  const home = JSON.parse(bytes);
  if (home.format !== 'tendriller-home-bundle/v1' || home.sourceCommit !== manifest.source_commit ||
      home.version !== manifest.version || !/^cas:sha256-[a-f0-9]{64}$/u.test(home.treeRoot))
    throw Error('Home bundle must match the release source and version');
  return { treeRoot: home.treeRoot, manifestHash: hash(bytes) };
}

// Record npm integrity from the qualified lockfile, including external archives
// that are intentionally absent in the promotion job.
export function osInventory(root) {
  const { packages } = json(join(root, 'package-lock.json'));
  const pins = packages[''].devDependencies;
  const names = Object.keys(pins).filter(name => /^@chronolog\/wasm-os(?:-|$)/u.test(name)).sort();
  if (!names.includes('@chronolog/wasm-os')) throw Error('Missing OS package');
  const archives = names.map(name => {
    const { version, integrity, resolved } = packages['node_modules/' + name] ?? {};
    if (!version || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(integrity) || !resolved || resolved !== pins[name])
      throw Error('Invalid OS archive pin for ' + name);
    return { name, version, integrity };
  });
  const { osImages, osImageBuilds, nixCatalogue } = json(join(root, 'server/src/runtime-release.json'));
  if (!Array.isArray(osImages) || osImages.length !== 2 || !Array.isArray(osImageBuilds) || !osImageBuilds.length ||
      !Array.isArray(nixCatalogue) || nixCatalogue.length !== 1 || ![...osImages, ...osImageBuilds, ...nixCatalogue].every(value => /^[0-9a-f]{64}$/u.test(value))) throw Error('Invalid OS image roots');
  return { archives, images: { default: osImages[0], 'wasm-eh-v1': osImages[1] }, builds: osImageBuilds, nixCatalogue: nixCatalogue[0] };
}

export function sealDeployment(root) {
  const manifest = json(join(root, 'dist/manifest.json'));
  verifyReleaseArtifacts(root, manifest);
  manifest.os = osInventory(root);
  manifest.home = homeRelease(root, manifest);
  const file = 'tendriller-deployment.tgz';
  // Development may retain previous immutable runtimes. Deploy only this
  // qualified graph; older published runtimes are retained independently in R2.
  pack(root, join(root, 'dist', file), previousRuntimePaths(root, manifest.runtime));
  const bytes = readFileSync(join(root, 'dist', file));
  manifest.artifacts.push({ role: 'deployment', file, size: bytes.length, sha256: hash(bytes),
    url: `https://github.com/werg/tendriller/releases/download/source-${manifest.source_commit}/${file}`, type: 'application/gzip' });
  writeFileSync(join(root, 'dist/manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(root, 'dist/SHA256SUMS'), manifest.artifacts.map(item => `${item.sha256}  ${item.file}\n`).join(''));
  return manifest;
}

export function verifyDeploymentBundle(root, expectedHash) {
  const manifestBytes = readFileSync(join(root, 'dist/manifest.json'));
  if (hash(manifestBytes) !== expectedHash) throw Error('Deployment manifest SHA-256 mismatch.');
  const manifest = JSON.parse(manifestBytes);
  verifyReleaseArtifacts(root, manifest);
  const artifact = manifest.artifacts.find(item => item.role === 'deployment');
  if (!artifact || artifact.file !== 'tendriller-deployment.tgz') throw Error('Missing sealed deployment artifact.');
  return artifact;
}

export function restoreDeployment(root, expectedHash) {
  const artifact = verifyDeploymentBundle(root, expectedHash);
  // The verified archive was generated locally from these fixed roots. Refuse
  // links and any path outside them before extracting even authenticated bytes.
  const archive = join(root, 'dist', artifact.file);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  if (entries.some(path => !isDeploymentPath(path)))
    throw Error('Deployment archive contains an unexpected path.');
  const listing = execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8' }).trim().split('\n');
  if (listing.some(line => !['-', 'd'].includes(line[0]))) throw Error('Deployment archive contains a link or special file.');
  for (const path of paths) rmSync(join(root, path), { recursive: true, force: true });
  execFileSync('tar', ['-xzf', archive, '-C', root]);
  // Mirror scripts/build.mjs: link @tendriller/kit into repo node_modules so direct browser tests
  // of docs/tutorial/ templates resolve `@tendriller/kit/*` after restoring the sealed bundle.
  const kitDir = join(root, 'dist/kit');
  if (existsSync(join(root, 'node_modules')) && existsSync(kitDir)) {
    const scopeDir = join(root, 'node_modules/@tendriller');
    const kitLink = join(scopeDir, 'kit');
    mkdirSync(scopeDir, { recursive: true });
    try { if (lstatSync(kitLink)) rmSync(kitLink, { recursive: true, force: true }); } catch {}
    symlinkSync(kitDir, kitLink, 'dir');
  }
}

export function verifyRestoredDeployment(root, expectedHash) {
  const artifact = verifyDeploymentBundle(root, expectedHash);
  const manifest = json(join(root, 'dist/manifest.json'));
  if (!isDeepStrictEqual(manifest.os, osInventory(root))) throw Error('Restored OS differs from the release inventory.');
  const home = homeRelease(root, manifest);
  if (home.treeRoot !== manifest.home?.treeRoot || home.manifestHash !== manifest.home?.manifestHash)
    throw Error('Restored Home bundle differs from its release entry.');
  const scratch = ownedTempDir('tendriller-deployment-');
  try {
    const file = join(scratch, 'deployment.tgz');
    pack(root, file);
    if (hash(readFileSync(file)) !== artifact.sha256) throw Error('Restored deployment bytes differ from the qualified bundle.');
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  restoreDeployment(resolve(import.meta.dirname, '..'), process.env.TENDRILLER_EXPECTED_MANIFEST_SHA256);
}
