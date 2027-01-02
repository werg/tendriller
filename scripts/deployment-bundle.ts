// Seal and restore the bytes consumed by Wrangler; never rebuild during promotion.
import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeBlobDagHash } from '@chronolog/peer-session/kernel';
import { parsePlatformManifest } from '../contract/platform-manifest.ts';
import { packArchive } from './archive-metadata.ts';
import { verifyReleaseArtifacts, type ReleaseArtifact, type ReleaseManifest } from './release-composition.ts';
import { linkBuiltPackages } from './lib/link-packages.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

// The only paths a sealed deployment contains. runtime-release.json and webcat-site.json are
// gitignored build outputs that source-bundled Workers import.
const paths = ['dist/engine', 'dist/runtime', 'dist/sdk', 'dist/kit', 'dist/tools', 'server/public', 'server/src/runtime-release.json', 'server/src/webcat-site.json'];
// The shell runner's Worker (dist/shell) has an archive of its own: who runs the service on their own machine has no use for
// it, and it would take the deployment past the size that released CLIs accept of one artifact.
const SHELL = { role: 'shell', file: 'tendriller-shell.tgz', path: 'dist/shell' } as const;
/** Whether an archive entry belongs to the sealed deployment: one of `paths` or inside one. */
export const isDeploymentPath = (path: string): boolean => !path.split('/').includes('..') &&
  paths.some(prefix => path === prefix || path.startsWith(prefix + '/'));
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
// The served runtime holds most of the built one again. Each such file goes into the archive once, as
// served; this list, inside the archive, says which the build's directory gets back on unpacking.
const MIRRORED = 'dist/runtime/mirrored.json';
const BUILT = 'dist/runtime/assets';
const served = (runtime: string): string => 'server/public/_tendril/runtime/' + runtime;
interface Mirrored { runtime: string; files: string[] }

/** Records the built runtime files that the served runtime `runtime` holds byte for byte. */
export function listMirrored(root: string, runtime: string): void {
  const files: string[] = [];
  const walk = (under: string): void => {
    for (const entry of readdirSync(join(root, BUILT, under), { withFileTypes: true })) {
      const file = under ? under + '/' + entry.name : entry.name;
      const copy = join(root, served(runtime), file);
      if (entry.isDirectory()) walk(file);
      else if (existsSync(copy) && readFileSync(copy).equals(readFileSync(join(root, BUILT, file)))) files.push(file);
    }
  };
  if (existsSync(join(root, BUILT))) walk('');
  mkdirSync(dirname(join(root, MIRRORED)), { recursive: true });
  writeFileSync(join(root, MIRRORED), JSON.stringify({ runtime, files: files.sort() }) + '\n');
}

function mirrored(root: string): Mirrored {
  const list = json<Mirrored>(join(root, MIRRORED));
  if (!/^[a-f0-9]{64}$/u.test(list.runtime) || !list.files.every(file => isDeploymentPath(BUILT + '/' + file))) {
    throw Error('Invalid list of mirrored runtime files.');
  }
  return list;
}

/** Gives the build's runtime directory the files the archive carries only as served. */
export function restoreMirrored(root: string): void {
  const { runtime, files } = mirrored(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, BUILT, file)), { recursive: true });
    copyFileSync(join(root, served(runtime), file), join(root, BUILT, file));
  }
}

export const packDeployment = (root: string, file: string, exclude: string[] = []): void =>
  packArchive(file, root, paths, { exclude: [...exclude, ...mirrored(root).files.map(path => BUILT + '/' + path)] });

function previousRuntimePaths(root: string, current: string): string[] {
  const prefix = 'server/public/_tendril/runtime';
  const directory = join(root, prefix);
  return existsSync(directory)
    ? readdirSync(directory).filter(name => /^[a-f0-9]{64}$/.test(name) && name !== current).map(name => prefix + '/' + name)
    : [];
}

const json = <T = Record<string, unknown>>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

export type DeploymentArtifactRecord = ReleaseArtifact;

export interface DeploymentManifest extends ReleaseManifest {
  os?: ReturnType<typeof osInventory>;
  home?: { treeRoot: string; manifestHash: string };
  platform?: { treeRoot: string; manifestHash: string; fileCount: number };
  [key: string]: unknown;
}

function homeRelease(root: string, manifest: { source_commit: string; version: string }): { treeRoot: string; manifestHash: string } {
  const bytes = readFileSync(join(root, 'server/public/_tendril/home-bundle/manifest.json'));
  const home = JSON.parse(bytes.toString('utf8')) as { format?: string; sourceCommit?: string; version?: string; treeRoot?: string };
  if (home.format !== 'tendriller-home-bundle/v1' || home.sourceCommit !== manifest.source_commit ||
      home.version !== manifest.version || !home.treeRoot || !/^cas:sha256-[a-f0-9]{64}$/u.test(home.treeRoot)) {
    throw Error('Home bundle must match the release source and version');
  }
  return { treeRoot: home.treeRoot, manifestHash: hash(bytes) };
}

/** Map a served platform URL path to its built file under `server/public/`. */
export function platformFileDiskPath(root: string, runtimeId: string, urlPath: string): string {
  const pub = join(root, 'server/public');
  if (urlPath === '/verify/') return join(pub, 'verify/index.html');
  if (urlPath.startsWith('/_tendril/sdk/')) {
    return join(pub, '_tendril/runtime', runtimeId, 'sdk', urlPath.slice('/_tendril/sdk/'.length));
  }
  return join(pub, urlPath.slice(1));
}

export function platformRelease(
  root: string,
  manifest: { source_commit: string; version: string; contract: string | number; runtime: string },
): { treeRoot: string; manifestHash: string; fileCount: number; bytes: Buffer } {
  const bytes = readFileSync(join(root, 'server/public/_tendril/platform-manifest.json'));
  const { manifest: platform, sha256: manifestHash } = parsePlatformManifest(bytes);
  if (platform.sourceCommit !== manifest.source_commit || platform.version !== manifest.version ||
      platform.contract !== manifest.contract || platform.runtimeId !== manifest.runtime) {
    throw Error('Platform manifest must match the release source, version, contract and runtime');
  }
  const runtimeReleasePath = join(root, 'server/src/runtime-release.json');
  if (existsSync(runtimeReleasePath)) {
    const runtimeRelease = json<{ platformId?: string }>(runtimeReleasePath);
    if (runtimeRelease.platformId && runtimeRelease.platformId !== manifestHash) {
      throw Error('Platform manifest hash differs from server/src/runtime-release.json');
    }
  }
  for (const [urlPath, expected] of Object.entries(platform.files)) {
    const file = platformFileDiskPath(root, platform.runtimeId, urlPath);
    const data = readFileSync(file);
    if (data.length !== expected.size || hash(data) !== expected.sha256) {
      throw Error(`Platform file differs from platform-manifest.json: ${urlPath}`);
    }
  }
  return {
    treeRoot: `cas:sha256-${computeBlobDagHash(bytes)}`,
    manifestHash,
    fileCount: Object.keys(platform.files).length,
    bytes,
  };
}

// Record npm integrity from the qualified lockfile, including external archives
// that are intentionally absent in the promotion job.
export function osInventory(root: string): {
  archives: Array<{ name: string; version: string; integrity: string }>;
  images: { default: string };
  builds: string[];
  nixCatalogue: string;
} {
  const { packages } = json<{
    packages: Record<string, { devDependencies?: Record<string, string>; version?: string; integrity?: string; resolved?: string }>;
  }>(join(root, 'package-lock.json'));
  const rootPkg = packages[''];
  const pins = rootPkg?.devDependencies ?? {};
  const names = Object.keys(pins).filter(name => /^@chronolog\/wasm-os(?:-|$)/u.test(name)).sort();
  if (!names.includes('@chronolog/wasm-os')) throw Error('Missing OS package');
  const archives = names.map(name => {
    const { version, integrity, resolved } = packages['node_modules/' + name] ?? {};
    const pin = pins[name];
    const matchesFile = resolved === pin;
    const matchesNpm = version === pin && typeof resolved === 'string' && /^https:\/\/registry\.npmjs\.org\//u.test(resolved);
    if (!version || !integrity || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(integrity) || !resolved || (!matchesFile && !matchesNpm)) {
      throw Error('Invalid OS archive pin for ' + name);
    }
    return { name, version, integrity };
  });
  const { osImages, osImageBuilds, nixCatalogue } = json<{ osImages?: string[]; osImageBuilds?: string[]; nixCatalogue?: string[] }>(join(root, 'server/src/runtime-release.json'));
  if (!Array.isArray(osImages) || osImages.length !== 1 || !Array.isArray(osImageBuilds) || !osImageBuilds.length ||
      !Array.isArray(nixCatalogue) || nixCatalogue.length !== 1 || ![...osImages, ...osImageBuilds, ...nixCatalogue].every(value => /^[0-9a-f]{64}$/u.test(value))) {
    throw Error('Invalid OS image roots');
  }
  const defaultImage = osImages[0];
  const defaultCatalogue = nixCatalogue[0];
  if (!defaultImage || !defaultCatalogue) throw Error('Invalid OS image roots');
  return { archives, images: { default: defaultImage }, builds: osImageBuilds, nixCatalogue: defaultCatalogue };
}

export function sealDeployment(root: string): DeploymentManifest {
  const manifest = json<DeploymentManifest>(join(root, 'dist/manifest.json'));
  verifyReleaseArtifacts(root, manifest);
  manifest.os = osInventory(root);
  manifest.home = homeRelease(root, manifest);
  const platform = platformRelease(root, manifest);
  manifest.platform = { treeRoot: platform.treeRoot, manifestHash: platform.manifestHash, fileCount: platform.fileCount };
  writeFileSync(join(root, 'dist/platform-manifest.json'), platform.bytes);
  manifest.artifacts.push({
    role: 'platform-manifest',
    file: 'platform-manifest.json',
    size: platform.bytes.length,
    sha256: platform.manifestHash,
    url: `https://github.com/werg/tendriller/releases/download/source-${manifest.source_commit}/platform-manifest.json`,
    type: 'application/json',
  });
  const seal = (role: string, file: string): void => {
    const bytes = readFileSync(join(root, 'dist', file));
    manifest.artifacts.push({ role, file, size: bytes.length, sha256: hash(bytes),
      url: `https://github.com/werg/tendriller/releases/download/source-${manifest.source_commit}/${file}`, type: 'application/gzip' });
  };
  packArchive(join(root, 'dist', SHELL.file), root, [SHELL.path]);
  seal(SHELL.role, SHELL.file);
  const file = 'tendriller-deployment.tgz';
  // Development may retain previous immutable runtimes. Deploy only this
  // qualified graph; older published runtimes are retained independently in R2.
  listMirrored(root, manifest.runtime);
  packDeployment(root, join(root, 'dist', file), previousRuntimePaths(root, manifest.runtime));
  seal('deployment', file);
  writeFileSync(join(root, 'dist/manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(root, 'dist/SHA256SUMS'), manifest.artifacts.map(item => `${item.sha256}  ${item.file}\n`).join(''));
  return manifest;
}

export function verifyDeploymentBundle(root: string, expectedHash: string | undefined): { deployment: DeploymentArtifactRecord; shell: DeploymentArtifactRecord } {
  const manifestBytes = readFileSync(join(root, 'dist/manifest.json'));
  if (hash(manifestBytes) !== expectedHash) throw Error('Deployment manifest SHA-256 mismatch.');
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as DeploymentManifest;
  verifyReleaseArtifacts(root, manifest);
  const deployment = manifest.artifacts.find(item => item.role === 'deployment'), shell = manifest.artifacts.find(item => item.role === SHELL.role);
  if (deployment?.file !== 'tendriller-deployment.tgz' || shell?.file !== SHELL.file) throw Error('Missing sealed deployment artifact.');
  return { deployment, shell };
}

/** Unpacks an archive of the release over `under`, the paths it may hold. */
function restore(root: string, artifact: DeploymentArtifactRecord, under: readonly string[], holds: (path: string) => boolean): void {
  // The verified archive was generated locally from these fixed roots. Refuse
  // links and any path outside them before extracting even authenticated bytes.
  const archive = join(root, 'dist', artifact.file);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  if (entries.some(path => !holds(path))) throw Error('Deployment archive contains an unexpected path.');
  const listing = execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8' }).trim().split('\n');
  if (listing.some(line => !line[0] || !['-', 'd'].includes(line[0]))) throw Error('Deployment archive contains a link or special file.');
  for (const path of under) rmSync(join(root, path), { recursive: true, force: true });
  execFileSync('tar', ['-xzf', archive, '-C', root]);
}

export function restoreDeployment(root: string, expectedHash: string | undefined): void {
  const { deployment, shell } = verifyDeploymentBundle(root, expectedHash);
  restore(root, deployment, paths, isDeploymentPath);
  restore(root, shell, [SHELL.path], path => !path.split('/').includes('..') && (path === SHELL.path || path.startsWith(SHELL.path + '/')));
  restoreMirrored(root);
  linkBuiltPackages(root);
}

export function verifyRestoredDeployment(root: string, expectedHash: string | undefined): void {
  const { deployment, shell } = verifyDeploymentBundle(root, expectedHash);
  const manifest = json<DeploymentManifest>(join(root, 'dist/manifest.json'));
  if (!isDeepStrictEqual(manifest.os, osInventory(root))) throw Error('Restored OS differs from the release inventory.');
  const home = homeRelease(root, manifest);
  if (home.treeRoot !== manifest.home?.treeRoot || home.manifestHash !== manifest.home?.manifestHash) {
    throw Error('Restored Home bundle differs from its release entry.');
  }
  const platform = platformRelease(root, manifest);
  if (platform.treeRoot !== manifest.platform?.treeRoot || platform.manifestHash !== manifest.platform?.manifestHash) {
    throw Error('Restored platform manifest differs from its release entry.');
  }
  const scratch = ownedTempDir('tendriller-deployment-');
  try {
    const file = join(scratch, 'deployment.tgz');
    packDeployment(root, file);
    if (hash(readFileSync(file)) !== deployment.sha256) throw Error('Restored deployment bytes differ from the qualified bundle.');
    packArchive(file, root, [SHELL.path]);
    if (hash(readFileSync(file)) !== shell.sha256) throw Error('Restored shell runner bytes differ from the qualified bundle.');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  restoreDeployment(resolve(import.meta.dirname, '..'), process.env.TENDRILLER_EXPECTED_MANIFEST_SHA256);
}
