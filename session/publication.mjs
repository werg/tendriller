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

/** Raw bytes per release-file upload request (base64 in JSON stays under the host's 8 MiB). */
export const RELEASE_UPLOAD_BYTES = 5 * 1024 * 1024;

/** A release's files as the page log keeps them: keyed by path. */
export const releaseFileRecord = files => Array.isArray(files)
  ? Object.fromEntries(files.map(({ path, hash, size, type }) => [path, { hash, size, type }]))
  : (files ?? {});

/**
 * Store the release files the page's host does not hold yet (`log/assets`). `request(path, init)`
 * is the page's host route (an agent's page API, or the page origin's `_tendril/` routes) taking
 * `'/log/assets'` and `{ method, body }` and answering parsed JSON; `files` and `assets` are
 * `preparePublication`'s. Returns how many files were uploaded.
 */
export async function uploadReleaseAssets(request, files, assets) {
  const types = new Map(files.map(f => [f.hash, f.type]));
  const { missing = [] } = await request('/log/assets', { method: 'POST', body: { have: assets.map(a => a.hash) } });
  const wanted = new Set(missing);
  let batch = [], bytes = 0, uploaded = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await request('/log/assets', { method: 'POST', body: { assets: batch } });
    uploaded += batch.length; batch = []; bytes = 0;
  };
  for (const asset of assets) {
    if (!wanted.has(asset.hash)) continue;
    const size = Math.floor(asset.bytes.length * 3 / 4);
    if (bytes + size > RELEASE_UPLOAD_BYTES) await flush();
    batch.push({ hash: asset.hash, bytes: asset.bytes, type: types.get(asset.hash) ?? 'application/octet-stream' });
    bytes += size;
  }
  await flush();
  return uploaded;
}

/**
 * Publish a prepared release (`preparePublication`'s `{ files, assets, treeRoot }`) on a page:
 * the host stores the files it does not hold yet, then the release is a `release` fact on the
 * page's log through `session` (the page's log session; needs `bind`), which the host serves once
 * it settles. Before the page has a log, a granted agent's release is the page's bootstrap release
 * (`log/bootstrap-release`), served until the log names one. `request` is as for
 * `uploadReleaseAssets`. Returns `{ branch, treeRoot, uploaded, version?, bootstrap? }`.
 */
export async function publishPageRelease({ request, session, files, assets, treeRoot, entry = 'index.html', branch }) {
  const uploaded = await uploadReleaseAssets(request, files, assets);
  const page = await request('/log/page');
  if (page?.logId === null || page?.logId === undefined) {
    const { version } = await request('/log/bootstrap-release', {
      method: 'POST', body: { ...(branch ? { branch } : {}), entry, files: files.map(({ path, hash, size, type }) => ({ path, hash, size, type })), treeRoot },
    });
    return { branch: branch ?? 'main', treeRoot, uploaded, version, bootstrap: true };
  }
  if (typeof session?.publishRelease !== 'function') {
    throw Object.assign(Error('This page has a log: publish through its session (start tendril agent run, or publish from the attached CLI).'), { code: 'OWNER_UNREACHABLE' });
  }
  await session.publishRelease({ branch: branch ?? 'main', treeRoot, entry, files: releaseFileRecord(files) });
  return { branch: branch ?? 'main', treeRoot, uploaded };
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

const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const ROUTE_KEY = /^(?:account:.{1,256}|pk:[0-9a-f]{64,4096}|invite:[0-9a-f]{32,64}|link:.{1,256})$/u;
const branchFailure = (code, message = code) => Object.assign(Error(message), { code });

/**
 * A branch read policy as the page log keeps it (`branch_policy`): `kind`, `owner` and `read`.
 * Who may publish a branch is the log's `bind` capability, so a write policy other than the
 * default is refused (`branch_write_policy_unported`); labels and descriptions are not kept.
 */
export function logBranchPolicy(policy) {
  if (policy === null) return null;
  if (!policy || typeof policy !== 'object') throw branchFailure('branch_policy_invalid', 'A branch policy is an object with a read rule.');
  const write = policy.write?.mode;
  if (write !== undefined && write !== 'publishers' && !(policy.kind === 'personal' && write === 'restricted'))
    throw branchFailure('branch_write_policy_unported', 'On the page log, whoever holds the bind capability publishes every branch; branch write rules are not available.');
  const read = policy.read ?? { mode: 'all' };
  return {
    ...(policy.kind === 'personal' ? { kind: 'personal' } : {}),
    ...(policy.owner ? { owner: policy.owner } : {}),
    read: Object.fromEntries(['mode', 'accounts', 'keys', 'links', 'groups', 'hidden'].filter(k => read[k] !== undefined).map(k => [k, read[k]])),
  };
}

/** The page log's branches: released branches, read policies, participant routes and the default branch. */
export function readLogBranches(app) {
  const routes = app.routes();
  const releases = app.releases();
  const policies = app.branchPolicies?.() ?? {};
  const names = [...new Set([...Object.keys(releases), ...Object.keys(policies)])].sort();
  return {
    defaultBranch: routes.default ?? 'main',
    branches: names.map(name => ({ name, ...(releases[name] ? { treeRoot: releases[name].treeRoot } : {}), policy: policies[name] ?? { read: { mode: 'all' } } })),
    routes: Object.fromEntries(Object.entries(routes).filter(([key]) => key !== 'default')),
  };
}

/**
 * The releases `branch` held on the page log, oldest first, as this device folded the log's
 * authority: `{ revision, treeRoot, entry, files, author }` each time its release register changed
 * (`revision` counts them; a withdrawal is not one). The last is the current release, unless it
 * was withdrawn since.
 */
export function logReleaseHistory(app, branch = 'main') {
  const view = app.session?.authority;
  if (!view) return [];
  const out = [];
  let last = null;
  for (let height = 1; height <= view.height; height++) {
    const release = view.at(height).registers.releases?.get(branch) ?? null;
    if (release !== null && (last === null || release.treeRoot !== last.treeRoot || release.entry !== last.entry || release.author !== last.author)) {
      out.push({ revision: out.length + 1, treeRoot: release.treeRoot, entry: release.entry, files: Object.fromEntries(Object.entries(release.files).map(([path, f]) => [path, { hash: f.hash, size: f.size, type: f.type }])), author: release.author });
    }
    last = release;
  }
  return out;
}

async function submitBranchFacts(app, assertions) {
  if (!app.can('admin')) throw branchFailure('branch_admin_required', 'Only a page administrator sets who reads a branch or where participants land.');
  const res = await app.session.submitAuthority(assertions);
  if (!res.ok) throw branchFailure(res.code ?? 'branch_rejected', `${res.code}: ${res.reason ?? ''}`);
  return res;
}

/**
 * Owner extensions for a page log's branches (`branches.*`), served by the page Worker and the
 * agent program: list them and a branch's release history, set a read policy, route a participant or the default, and restrict a
 * branch to one invite while routing it there in the same authority fact.
 */
export function branchExtensions(app) {
  const name = branch => { if (typeof branch !== 'string' || !BRANCH_NAME.test(branch)) throw branchFailure('branch_name_invalid'); return branch; };
  const methods = {
    'branches.list': async () => readLogBranches(app),
    'branches.history': async branch => logReleaseHistory(app, name(branch ?? 'main')),
    'branches.setPolicy': async (branch, policy) => {
      const value = logBranchPolicy(policy);
      await submitBranchFacts(app, [{ relation: 'branch_policy', branch: name(branch), policy: value }]);
      return { branch, policy: value };
    },
    'branches.route': async (key, branch) => {
      if (key !== 'default' && (typeof key !== 'string' || !ROUTE_KEY.test(key))) throw branchFailure('route_key_invalid', 'Route account:<id>, pk:<key>, invite:<id>, link:<id> or default.');
      await submitBranchFacts(app, [{ relation: 'route', key, branch: branch === null ? null : name(branch) }]);
      return { key, branch };
    },
    /** `{ branch, inviteId, restricted?, hidden? }`: route the invite to the branch, and restrict the branch's reads to it. */
    'branches.inviteRoute': async ({ branch, inviteId, restricted = false, hidden = false } = {}) => {
      if (typeof inviteId !== 'string' || !/^[0-9a-f]{32,64}$/u.test(inviteId)) throw branchFailure('invite_id_invalid');
      const token = `invite:${inviteId}`;
      const assertions = [{ relation: 'route', key: token, branch: name(branch) }];
      if (restricted || hidden) {
        const current = (app.branchPolicies?.() ?? {})[branch]?.read ?? { mode: 'all' };
        const read = { ...current, mode: 'restricted', links: [...new Set([...(current.links ?? []), token])], ...(hidden ? { hidden: true } : {}) };
        const prior = (app.branchPolicies?.() ?? {})[branch] ?? {};
        assertions.unshift({ relation: 'branch_policy', branch, policy: { ...prior, read } });
      }
      await submitBranchFacts(app, assertions);
      return { branch, readLinkToken: token, ...(restricted || hidden ? { restricted: true, hidden: Boolean(hidden) } : {}) };
    },
  };
  return { methods, access: { 'branches.list': 'read', 'branches.history': 'read', 'branches.setPolicy': 'write', 'branches.route': 'write', 'branches.inviteRoute': 'write' } };
}
