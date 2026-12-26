// Run published bytes in a separate local directory, without rebuilding a release.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { unpackTarGz } from '../contract/archive.ts';
import { extractVerifiedTarGz, writeVerifiedFileAtomic } from '../contract/release-verify.ts';
import { readPublishedManifest, verifyPublishedRelease } from './check-published-release.ts';
import { isDeploymentPath } from './deployment-bundle.ts';
import { requiredStorageSchema } from './storage-schema.ts';

/** A deployment holds the site, the engine, the runtime and the kit, unpacked. */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export interface PrepareDevHostReleaseOptions {
  release?: string;
  directory: string;
  artifacts?: string;
  manifestSha256?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

interface ReleaseManifestArtifact {
  role: string;
  file: string;
  sha256: string;
}

interface DevHostManifest {
  version: string;
  runtime: string;
  source_commit?: string;
  source_tree?: string;
  composition?: { id: string };
  artifacts: ReleaseManifestArtifact[];
}

export interface PreparedDevHostRelease {
  manifest: DevHostManifest;
  manifestSha256: string;
  directory: string;
  kitDirectory: string;
}

/** An optional artifact directory contains the same manifest and complete release assets. */
export async function prepareDevHostRelease({
  release,
  directory,
  artifacts,
  manifestSha256,
  fetcher = globalThis.fetch,
  signal,
}: PrepareDevHostReleaseOptions): Promise<PreparedDevHostRelease> {
  if (!release || !/^[a-f0-9]{40}$/.test(release)) throw Error('--release requires a full 40-character source commit SHA.');
  const base = `https://github.com/werg/tendriller/releases/download/source-${release}/`;
  const source: typeof fetch = artifacts ? async input => {
    const url = String(input);
    const name = url.slice(base.length);
    if (!url.startsWith(base) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw Error('Invalid local release asset request.');
    try { return new Response(await readFile(join(resolve(artifacts), name))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Response(null, { status: 404 });
      throw error;
    }
  } : fetcher;
  const bytes = await readPublishedManifest(release, { fetcher: source, signal });
  const hash = digest(bytes);
  if (manifestSha256 && hash !== manifestSha256) throw Error('This state directory belongs to a different release manifest. Use a new --state directory.');
  let manifest: DevHostManifest;
  try { manifest = JSON.parse(Buffer.from(bytes).toString('utf8')) as DevHostManifest; }
  catch { throw Error('The selected release manifest is not valid JSON. No local host was started.'); }
  const expected = {
    sourceCommit: release!,
    coreRelease: manifest.version,
    runtimeId: manifest.runtime,
    compositionId: manifest.composition?.id,
    manifestSha256: hash,
  };
  const contents = new Map<string, Uint8Array>();
  await verifyPublishedRelease(expected, {
    fetcher: source,
    signal,
    onVerified: (name, content) => {
      contents.set(name, content);
      writeVerifiedFileAtomic(join(directory, 'downloads', name), content);
    },
  });
  const deployment = manifest.artifacts.find(item => item.role === 'deployment');
  if (deployment?.file !== 'tendriller-deployment.tgz') {
    throw Error('This release has no sealed deployment. Select a source release that includes tendriller-deployment.tgz.');
  }
  const archive = contents.get(deployment.file);
  if (!archive) throw Error(`Missing verified deployment archive: ${deployment.file}`);
  const files = unpackTarGz(archive, { maxTotalBytes: MAX_UNPACKED_BYTES });
  if ([...files.keys()].some(path => !isDeploymentPath(path))) {
    throw Error('The deployment contains a path outside the public release graph.');
  }
  const expectedSchema = await requiredStorageSchema();
  const proof = JSON.parse(Buffer.from(files.get('dist/engine/provenance.json') ?? []).toString('utf8')) as {
    dirty?: boolean;
    source?: string;
    sourceTree?: string;
    storageSchemaRevision?: number;
    files?: Record<string, string>;
  };
  if (proof.dirty !== false || proof.source !== release || proof.sourceTree !== manifest.source_tree || proof.storageSchemaRevision !== expectedSchema) {
    throw Error(`Local hosting requires a clean matching engine with storage schema ${expectedSchema}. Use a compatible dev-host version for other schemas.`);
  }
  for (const [path, sha256] of Object.entries(proof.files ?? {})) {
    const content = files.get('dist/engine/' + path);
    if (!content || digest(content) !== sha256) throw Error(`The packed engine failed verification: ${path}`);
  }
  if (!files.has('dist/engine/self-host.json') || !files.has('dist/engine/self-host.mjs')) {
    throw Error('This release predates the self-hosted runtime that dev-host runs. Select a newer release, or run dev-host from a checkout of this one.');
  }
  for (const path of ['dist/engine/worker.mjs', 'dist/engine/testing-ratelimits.json', 'dist/engine/migrations/0001_accounts.sql', 'server/public/llms.txt']) {
    if (!files.has(path)) throw Error(`The sealed deployment is missing ${path}.`);
  }
  // Only our dedicated release child is replaced. D1, R2, device and browser state live elsewhere.
  const destination = join(resolve(directory), 'release');
  await mkdir(resolve(directory), { recursive: true });
  await rm(destination, { recursive: true, force: true });
  extractVerifiedTarGz(archive, destination, { expectedSha256: deployment.sha256, maxTotalBytes: MAX_UNPACKED_BYTES });
  const kit = manifest.artifacts.find(item => item.role === 'first-app');
  if (!kit) throw Error('This release is missing its first-app artifact.');
  const kitBytes = contents.get(kit.file);
  if (!kitBytes) throw Error(`Missing verified kit archive: ${kit.file}`);
  const kitDirectory = join(destination, 'first-app');
  extractVerifiedTarGz(kitBytes, kitDirectory, { expectedSha256: kit.sha256 });
  return { manifest, manifestSha256: hash, directory: destination, kitDirectory };
}
