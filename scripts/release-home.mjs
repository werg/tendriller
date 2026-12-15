import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { putBlobDag, encodeTreeNode } from '@chronolog/peer-session/kernel';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Publish the same tree buildHomeBundle committed. A release entry alone
// cannot supply the immutable nodes needed by another replica.
export async function publishHomeTree(session, entry, folder = 'server/public/_tendril/home-bundle') {
  const root = await realpath(folder);
  const bytes = await readFile(join(root, 'manifest.json'));
  if (digest(bytes) !== entry.manifestHash) throw Error('Home manifest differs from the sealed candidate');
  const manifest = JSON.parse(bytes);
  if (manifest.sourceCommit !== entry.commitSha || manifest.version !== entry.version ||
      manifest.treeRoot !== entry.treeRoot || !manifest.files?.length) throw Error('Wrong Home build');
  const entries = Object.create(null);
  for (const { path, sha256, size } of manifest.files) {
    if (typeof path !== 'string' || path.split('/').some(part => !part || part === '.' || part === '..') || entries[path])
      throw Error('Invalid Home file path');
    const file = await realpath(join(root, path));
    if (!file.startsWith(root + sep)) throw Error('File outside Home bundle');
    const data = await readFile(file);
    if (data.length !== size || digest(data) !== sha256) throw Error('Home file differs from manifest');
    entries[path] = 'cas:sha256-' + (await putBlobDag(session.cas, data, 'public')).hash;
  }
  const tree = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  const hash = await session.cas.put(tree.bytes, tree.links, 'public');
  if ('cas:sha256-' + hash !== entry.treeRoot) throw Error('Unexpected Home release tree');
  await session.session.publishContent([hash]);
}
