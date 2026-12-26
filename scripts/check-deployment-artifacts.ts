// Check local deployment bytes against the independently prepared CI artifacts.
// This script has no network access and never deploys anything.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { platformRelease, verifyRestoredDeployment } from './deployment-bundle.ts';
import { packedArchive, sourceIdentity } from './release-composition.ts';
import { verifyRuntimeManifest, type RuntimeManifest } from './runtime-manifest.ts';

const json = <T = Record<string, unknown>>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const digest = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

export interface ExpectedDeploymentArtifacts {
  sourceCommit?: string;
  compositionId?: string;
  coreRelease?: string;
  runtimeId?: string;
  engineSha256?: string;
  starterSha256?: string;
  manifestSha256?: string;
  platformId?: string;
}

export interface VerifiedDeploymentArtifacts {
  sourceCommit: string;
  compositionId: string;
  coreRelease: string;
  runtimeId: string;
  platformId?: string;
}

export function verifyDeploymentArtifacts(root: string, expected: ExpectedDeploymentArtifacts): VerifiedDeploymentArtifacts {
  if (!/^[a-f0-9]{40}$/.test(expected.sourceCommit ?? '') ||
      (['compositionId', 'runtimeId', 'engineSha256', 'starterSha256'] as const).some(key => !/^[a-f0-9]{64}$/.test(expected[key] ?? '')) ||
      typeof expected.coreRelease !== 'string' || !expected.coreRelease) {
    throw Error('Deployment requires exact source, composition, release, runtime, engine and starter identities from the artifacts job.');
  }
  const sourceCommit = expected.sourceCommit as string;
  const compositionId = expected.compositionId as string;
  const coreRelease = expected.coreRelease;
  const runtimeId = expected.runtimeId as string;
  const engineSha256 = expected.engineSha256 as string;
  const starterSha256 = expected.starterSha256 as string;

  if (expected.manifestSha256) verifyRestoredDeployment(root, expected.manifestSha256);
  const identity = sourceIdentity(root);
  const proof = json<{ dirty: boolean; source: string; sourceTree: string; artifacts?: Array<{ file: string; sha256: string }> }>(join(root, 'dist/provenance.json'));
  if (identity.dirty || proof.dirty !== false || identity.source !== sourceCommit ||
      proof.source !== identity.source || proof.sourceTree !== identity.sourceTree) {
    throw Error('Deployment source/provenance must match the clean artifact-job checkpoint.');
  }
  if (json<{ version: string }>(join(root, 'package.json')).version !== coreRelease) {
    throw Error('Deployment package version does not match the artifact-job release.');
  }
  const runtime = verifyRuntimeManifest(json<RuntimeManifest>(join(root, 'dist/runtime/assets/manifest.json')));
  const servedRuntime = join(root, 'server/public/_tendril/runtime', runtimeId);
  if (runtime.id !== runtimeId || runtime.version !== coreRelease ||
      verifyRuntimeManifest(json<RuntimeManifest>(join(servedRuntime, 'manifest.json'))).id !== runtimeId) {
    throw Error('Deployment runtime does not match the artifact-job runtime.');
  }
  for (const asset of runtime.assets as Array<{ path: string; sha256: string }>) {
    if (digest(join(servedRuntime, asset.path)) !== asset.sha256) {
      throw Error(`Deployment runtime asset changed: ${asset.path}`);
    }
  }
  const file = `tendriller-engine-${coreRelease}.tgz`;
  if (proof.artifacts?.find(item => item.file === file)?.sha256 !== engineSha256 ||
      digest(join(root, 'dist', file)) !== engineSha256) {
    throw Error('Deployment engine bytes do not match the artifact-job composition.');
  }
  // Wrangler consumes the extracted Worker, not its archive. Anchor these
  // local files to the provenance inside the already verified public archive.
  const engine = packedArchive(join(root, 'dist', file)).json('provenance.json') as {
    dirty: boolean;
    source: string;
    sourceTree: string;
    files: Record<string, string>;
  };
  if (engine.dirty !== false || engine.source !== sourceCommit || engine.sourceTree !== identity.sourceTree ||
      !/^[a-f0-9]{64}$/.test(engine.files?.['worker.mjs'] ?? '')) {
    throw Error('Packed deployment engine lacks matching source and Worker provenance.');
  }
  for (const [path, hash] of Object.entries(engine.files)) {
    if (digest(join(root, 'dist/engine', path)) !== hash) {
      throw Error(`Deployment engine file changed after packaging: ${path}`);
    }
  }
  if (digest(join(root, 'server/public/downloads/tendriller-first-app.tgz')) !== starterSha256) {
    throw Error('Deployment starter bytes do not match the artifact-job composition.');
  }
  const platformPath = join(root, 'server/public/_tendril/platform-manifest.json');
  let platformId: string | null = null;
  if (existsSync(platformPath) || expected.platformId) {
    if (!existsSync(platformPath)) throw Error('Deployment is missing server/public/_tendril/platform-manifest.json.');
    const checked = platformRelease(root, {
      source_commit: sourceCommit,
      version: coreRelease,
      contract: runtime.contract,
      runtime: runtimeId,
    });
    if (expected.platformId && checked.manifestHash !== expected.platformId) {
      throw Error('Deployment platform manifest does not match the artifact-job platformId.');
    }
    platformId = checked.manifestHash;
  }
  return { sourceCommit, compositionId, coreRelease, runtimeId, ...(platformId ? { platformId } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const expected = Object.fromEntries(Object.entries({
    sourceCommit: 'SOURCE_COMMIT',
    compositionId: 'COMPOSITION_ID',
    coreRelease: 'CORE_RELEASE',
    runtimeId: 'RUNTIME_ID',
    engineSha256: 'ENGINE_SHA256',
    starterSha256: 'STARTER_SHA256',
    manifestSha256: 'MANIFEST_SHA256',
  }).map(([key, name]) => [key, process.env[`TENDRILLER_EXPECTED_${name}`]])) as ExpectedDeploymentArtifacts;
  const result = verifyDeploymentArtifacts(resolve(import.meta.dirname, '..'), expected);
  console.log(`Matched deployment artifacts to source ${result.sourceCommit} and composition ${result.compositionId}`);
}
