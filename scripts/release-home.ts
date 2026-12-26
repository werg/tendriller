import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ContentAddressedStore, MemoryBytesStore, putBlobDag, encodeTreeNode } from '@chronolog/peer-session/kernel';
import { parsePlatformManifest } from '../contract/platform-manifest.ts';

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export interface HomeReleaseEntry {
  manifestHash: string;
  commitSha: string;
  version: string;
  treeRoot: string;
}

export interface PlatformReleaseEntry {
  sha256: string;
  commitSha: string;
  version: string;
  treeRoot: string;
}

interface HomeBundleManifest {
  sourceCommit: string;
  version: string;
  treeRoot: string;
  files?: Array<{ path: string; sha256: string; size: number }>;
}

async function collectCasNodes(cas: ContentAddressedStore, rootHash: string): Promise<Array<[string, string]>> {
  const nodes = new Map<string, string>();
  async function visit(id: string): Promise<void> {
    if (nodes.has(id)) return;
    const node = await cas.get(id);
    if (!node) throw Error(`Missing CAS node: ${id}`);
    for (const child of node.links) await visit(child);
    nodes.set(id, Buffer.from((await cas.getTransferBody(id))!.body).toString('base64'));
  }
  await visit(rootHash);
  return [...nodes];
}

// Publish the same tree buildHomeBundle committed. A release entry alone
// cannot supply the immutable nodes needed by another replica.
export async function homeNodes(entry: HomeReleaseEntry, folder: string = 'server/public/_tendril/home-bundle'): Promise<Array<[string, string]>> {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const root = await realpath(folder);
  const bytes = await readFile(join(root, 'manifest.json'));
  if (digest(bytes) !== entry.manifestHash) throw Error('Home manifest differs from the sealed candidate');
  const manifest = JSON.parse(bytes.toString('utf8')) as HomeBundleManifest;
  if (manifest.sourceCommit !== entry.commitSha || manifest.version !== entry.version ||
      manifest.treeRoot !== entry.treeRoot || !manifest.files?.length) throw Error('Wrong Home build');
  const entries: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const { path, sha256, size } of manifest.files) {
    if (typeof path !== 'string' || path.split('/').some(part => !part || part === '.' || part === '..') || entries[path]) {
      throw Error('Invalid Home file path');
    }
    const file = await realpath(join(root, path));
    if (!file.startsWith(root + sep)) throw Error('File outside Home bundle');
    const data = await readFile(file);
    if (data.length !== size || digest(data) !== sha256) throw Error('Home file differs from manifest');
    entries[path] = 'cas:sha256-' + (await putBlobDag(cas, data, 'public')).hash;
  }
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  const hash = await cas.put(tree.bytes, tree.links, 'public');
  if ('cas:sha256-' + hash !== entry.treeRoot) throw Error('Unexpected Home release tree');
  return collectCasNodes(cas, hash);
}

// Publish the canonical platform-manifest.json blob DAG into the release log's
// public CAS so CLI verifiers and browser extensions can fetch it directly from
// the Chronolog release log without trusting the host or requiring GitHub.
export async function platformNodes(entry: PlatformReleaseEntry, file: string = 'server/public/_tendril/platform-manifest.json'): Promise<Array<[string, string]>> {
  const bytes = await readFile(file);
  if (digest(bytes) !== entry.sha256) throw Error('Platform manifest differs from the sealed candidate');
  const { manifest } = parsePlatformManifest(bytes, { expectedSha256: entry.sha256 });
  if (manifest.sourceCommit !== entry.commitSha || manifest.version !== entry.version) {
    throw Error('Wrong platform manifest build');
  }
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const rootHash = (await putBlobDag(cas, bytes, 'public')).hash;
  if ('cas:sha256-' + rootHash !== entry.treeRoot) throw Error('Unexpected platform manifest CAS ref');
  return collectCasNodes(cas, rootHash);
}
