// The one definition of a code publication's files, shared by every publisher (the kit's
// publishPage, the pinned page build) and checked by the host (server/src/peer-publications.ts):
//
// - `files[].hash` is the SHA-256 of the file's bytes. The host stores and serves the file under
//   it, and every reader (the service worker, the immutable cache, peers recovering a pruned
//   release) verifies the bytes against it with a plain digest.
// - `treeRoot` is the chronolog-tree/v1 of the same bytes as Chronolog CAS blobs (`chronolog-blob`
//   DAG refs): the release as content-addressed data, which the CAS mirror serves and a
//   derivation names as its output.

const PAGE_RESERVED_ROOTS = ['_tendril', '_publications', '~*'];

/** Preserve an overlay's configuration while reserving the host API and branch routes. */
export function pagePublicationBinding(binding = { module: 'chronolog/publications', export: 'signedReleases' }) {
  const configured = binding.config?.reservedPathRoots ?? [];
  if (!Array.isArray(configured)) throw new TypeError('reservedPathRoots must be an array');
  if (PAGE_RESERVED_ROOTS.every(root => configured.includes(root))) return binding;
  return { ...binding, config: { ...binding.config, reservedPathRoots: [...new Set([...PAGE_RESERVED_ROOTS, ...configured])] } };
}

const TYPES = Object.freeze({
  html: 'text/html; charset=utf-8', mjs: 'text/javascript', js: 'text/javascript', json: 'application/json', wasm: 'application/wasm',
  css: 'text/css', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8',
});

/** The media type a publication serves `path` with. */
export const publicationType = path => TYPES[path.split('.').at(-1)] ?? 'application/octet-stream';

/** SHA-256 of `bytes` as lowercase hex: a publication file's `hash`. */
export async function publicationFileHash(bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

const base64 = bytes => {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/**
 * A release's files from `entries` (`[{ path, bytes, type? }]`): `files` (sorted by path, for the
 * `$publications` op), `assets` (unique `{ hash, bytes: base64 }` for the host upload), `treeRoot`
 * and its encoded `tree` node, and `blobs` (each file's bytes, to store as CAS blobs).
 */
export async function preparePublication(entries) {
  const { computeBlobDagHash, computeCasHash, encodeTreeNode } = await import('@chronolog/peer-session/kernel');
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = [], assets = new Map(), tree = {};
  for (const { path, bytes, type } of sorted) {
    const hash = await publicationFileHash(bytes);
    files.push({ path, hash, size: bytes.byteLength, type: type ?? publicationType(path) });
    if (!assets.has(hash)) assets.set(hash, { hash, bytes: base64(bytes) });
    tree[path] = `cas:sha256-${computeBlobDagHash(bytes)}`;
  }
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries: tree });
  return {
    files, assets: [...assets.values()], tree: node, blobs: sorted.map(entry => entry.bytes),
    treeRoot: `cas:sha256-${computeCasHash(node.bytes, node.links)}`,
  };
}

/**
 * Sign a host-seeded version (a browser-first page's deploy, a fork's copied app) on-log as a
 * `$publications` release. Every release names its treeRoot; the host keeps a seeded version's
 * (the deploy's signed one, or the tree it computed over a copy). `seeded` is
 * `{ version, entry, files, treeRoot }`.
 */
export async function publishSeededRelease(session, seeded, { operationId } = {}) {
  if (typeof seeded?.treeRoot !== 'string') throw Object.assign(Error('The seeded version names no treeRoot.'), { code: 'PUBLICATION_TREE_ROOT_REQUIRED' });
  return session.publishRelease({
    entry: seeded.entry || 'index.html',
    files: seeded.files.map(({ path, hash, size, type }) => ({ path, hash, size, type })),
    treeRoot: seeded.treeRoot,
    ...(operationId ? { operationId } : {}),
  });
}
