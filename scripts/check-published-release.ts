// Ordinary deployments may advertise only an already available exact release.
// Read-only public downloads: no API token, source fallback, upload or deployment.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RELEASE_DOWNLOAD_LIMITS, createReleaseDownloader, isExecutableAsset, readPublishedManifest } from '../contract/release-verify.ts';
import { verifyFirstAppProfiles, verifySeaManifest } from './release-composition.ts';

export { RELEASE_DOWNLOAD_LIMITS, readPublishedManifest };
const hash = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex');
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commit = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function fail(code: string, message: string): never {
  throw Object.assign(Error(message), { code });
}
const componentRoles = ['sdk', 'runtime', 'engine', 'tools', 'kit', 'session', 'starter'];
const requiredRoles = [...componentRoles, 'composition', 'first-app', 'core-provenance', 'tools-provenance', 'plugin'];

type DownloaderOptions = NonNullable<Parameters<typeof createReleaseDownloader>[1]>;

export interface ExpectedPublishedRelease {
  sourceCommit?: string;
  compositionId?: string;
  coreRelease?: string;
  runtimeId?: string;
  manifestSha256?: string;
}

export interface VerifyPublishedReleaseOptions {
  fetcher?: typeof fetch;
  limits?: DownloaderOptions['limits'];
  signal?: AbortSignal;
  onVerified?: DownloaderOptions['onVerified'];
  requireSea?: boolean;
}

interface ManifestArtifactItem {
  role: string;
  file: string;
  sha256: string;
  size: number;
  url: string;
}

interface PublishedManifest {
  format?: string;
  version?: string;
  contract?: string;
  source_commit?: string;
  source_tree?: string;
  runtime?: string;
  composition?: { id?: string; file?: string };
  first_app?: { file?: string; profile?: string };
  platform?: { manifestHash?: string };
  artifacts?: ManifestArtifactItem[];
  [key: string]: unknown;
}

interface CompositionManifest {
  id?: string;
  format?: string;
  version?: string;
  contract?: string;
  runtime?: string;
  core?: { source?: string; sourceTree?: string; dirty?: boolean };
  components?: Array<{ role: string; file: string; sha256: string; size: number }>;
  [key: string]: unknown;
}

function releaseDownload(base: string, options: DownloaderOptions = {}) {
  return createReleaseDownloader(base, options);
}

/** `requireSea`: the release must carry the single-file executables (the published releases do; older fixtures may not). */
export async function verifyPublishedRelease(
  expected: ExpectedPublishedRelease,
  { fetcher = globalThis.fetch, limits = RELEASE_DOWNLOAD_LIMITS, signal, onVerified, requireSea = false }: VerifyPublishedReleaseOptions = {},
): Promise<{
  sourceCommit: string;
  coreRelease: string;
  runtimeId: string;
  compositionId: string;
  artifacts: number;
  downloadedBytes: number;
}> {
  if (!commit(expected.sourceCommit) || !sha256(expected.compositionId) || !sha256(expected.runtimeId) ||
      !sha256(expected.manifestSha256) || typeof expected.coreRelease !== 'string' || expected.coreRelease.length > 64 ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expected.coreRelease)) {
    fail('release_expectation_invalid', 'Require the exact source, release, runtime, composition and manifest SHA-256 from the artifacts job.');
  }
  const sourceCommit = expected.sourceCommit;
  const compositionId = expected.compositionId;
  const runtimeId = expected.runtimeId;
  const coreRelease = expected.coreRelease;
  const base = `https://github.com/werg/tendriller/releases/download/source-${sourceCommit}`;
  const downloader = releaseDownload(base, { fetcher, limits, signal, onVerified });
  const { download } = downloader;
  function parse<T>(bytes: Uint8Array, file: string): T {
    try { return JSON.parse(Buffer.from(bytes).toString('utf8')) as T; }
    catch { fail('release_metadata_invalid', `Public release metadata ${file} is not valid JSON.`); }
  }
  const manifestBytes = await download('manifest.json', expected.manifestSha256, undefined, true);
  if (!manifestBytes) fail('release_metadata_invalid', 'Public release manifest download returned no bytes.');
  const manifest = parse<PublishedManifest>(manifestBytes, 'manifest.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('release_metadata_invalid', 'The public release manifest must be an object.');
  }
  if (manifest.format !== 'tendriller-core-release' || manifest.version !== coreRelease ||
      manifest.source_commit !== sourceCommit || !commit(manifest.source_tree) ||
      manifest.runtime !== runtimeId || manifest.composition?.id !== compositionId ||
      manifest.composition?.file !== 'composition.json' ||
      manifest.first_app?.file !== `tendriller-first-app-${coreRelease}.tgz` ||
      manifest.first_app?.profile !== 'universal') {
    fail('release_identity_mismatch', 'The public release manifest does not identify the exact prepared source/release/runtime/composition.');
  }
  const artifacts = manifest.artifacts;
  let seaRoles: string[] = [];
  try { seaRoles = verifySeaManifest(manifest, coreRelease, { require: requireSea }); }
  catch (error) { fail('release_metadata_invalid', error instanceof Error ? error.message : String(error)); }
  const requiredWithSea = [...requiredRoles, ...seaRoles];
  if (!Array.isArray(artifacts) || artifacts.length > limits.artifacts ||
      artifacts.some(item => !item || typeof item !== 'object' || Array.isArray(item)) ||
      requiredWithSea.some(role => artifacts.filter(item => item.role === role).length !== 1)) {
    fail('release_metadata_invalid', 'The public release must include every core, starter, companion and first-app artifact exactly once.');
  }
  const files = new Set<string>();
  const roles = new Set<string>();
  let declaredBytes = 0;
  let executableBytes = 0;
  for (const item of artifacts) {
    if (typeof item.file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(item.file) || files.has(item.file) ||
        typeof item.role !== 'string' || roles.has(item.role) || !sha256(item.sha256) ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > (isExecutableAsset(item.file) ? limits.executableBytes ?? limits.artifactBytes : limits.artifactBytes) || item.url !== `${base}/${item.file}`) {
      fail('release_metadata_invalid', 'Public release artifact names, URLs, hashes and sizes must be unique, canonical and bounded.');
    }
    if (isExecutableAsset(item.file)) executableBytes += item.size;
    else declaredBytes += item.size;
    files.add(item.file);
    roles.add(item.role);
  }
  if (declaredBytes > limits.totalBytes || executableBytes > (limits.executablesTotalBytes ?? limits.totalBytes)) {
    fail('release_size_limit', 'The public release exceeds the aggregate download bound.');
  }
  const byRole = (role: string): ManifestArtifactItem | undefined => artifacts.find(item => item.role === role);
  if (byRole('composition')?.file !== 'composition.json' || byRole('first-app')?.file !== manifest.first_app?.file) {
    fail('release_metadata_invalid', 'The public release points to different composition or first-app files.');
  }
  if (manifest.platform !== undefined) {
    const platformAsset = byRole('platform-manifest');
    if (!platformAsset || platformAsset.file !== 'platform-manifest.json' || platformAsset.sha256 !== manifest.platform?.manifestHash) {
      fail('release_identity_mismatch', 'The published platform manifest artifact does not match manifest.platform.');
    }
  }
  const compositionAsset = byRole('composition') as ManifestArtifactItem;
  const compositionBytes = await download(compositionAsset.file, compositionAsset.sha256, compositionAsset.size, true);
  if (!compositionBytes) fail('release_metadata_invalid', 'Public release composition download returned no bytes.');
  const composition = parse<CompositionManifest>(compositionBytes, compositionAsset.file);
  if (!composition || typeof composition !== 'object' || Array.isArray(composition)) {
    fail('release_metadata_invalid', 'The public release composition must be an object.');
  }
  const { id, ...body } = composition;
  if (id !== compositionId || hash(JSON.stringify(body)) !== id ||
      composition.format !== 'tendriller-release-composition-v1' || composition.version !== coreRelease ||
      composition.contract !== manifest.contract || composition.runtime !== runtimeId ||
      composition.core?.source !== sourceCommit || composition.core?.sourceTree !== manifest.source_tree || composition.core?.dirty !== false ||
      !Array.isArray(composition.components) || composition.components.length !== componentRoles.length ||
      composition.components.some(item => !item || typeof item !== 'object' || Array.isArray(item)) ||
      componentRoles.some(role => composition.components!.filter(item => item.role === role).length !== 1)) {
    fail('release_identity_mismatch', 'The published composition does not match the complete prepared release identity.');
  }
  try { verifyFirstAppProfiles(composition as Parameters<typeof verifyFirstAppProfiles>[0], manifest); }
  catch (error) { fail('release_identity_mismatch', error instanceof Error ? error.message : String(error)); }
  for (const item of composition.components) {
    const artifact = byRole(item.role);
    if (artifact?.file !== item.file || artifact.sha256 !== item.sha256 || artifact.size !== item.size) {
      fail('release_identity_mismatch', 'The published composition and release manifest bind different component bytes.');
    }
  }
  // Verify every referenced public asset, including the kit and all companion
  // packages. Merely publishing metadata cannot pass an incomplete release.
  for (const item of artifacts) if (item !== compositionAsset) await download(item.file, item.sha256, item.size);
  return {
    sourceCommit,
    coreRelease,
    runtimeId,
    compositionId,
    artifacts: artifacts.length,
    downloadedBytes: downloader.downloadedBytes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const expected = Object.fromEntries(Object.entries({
    sourceCommit: 'SOURCE_COMMIT',
    compositionId: 'COMPOSITION_ID',
    coreRelease: 'CORE_RELEASE',
    runtimeId: 'RUNTIME_ID',
    manifestSha256: 'MANIFEST_SHA256',
  }).map(([key, name]) => [key, process.env[`TENDRILLER_EXPECTED_${name}`]])) as ExpectedPublishedRelease;
  const result = await verifyPublishedRelease(expected, { requireSea: true });
  console.log(`Verified ${result.artifacts} public release assets for ${result.coreRelease}; source ${result.sourceCommit}; composition ${result.compositionId}`);
}
