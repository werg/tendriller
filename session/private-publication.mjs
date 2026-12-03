// Private releases of a private page: a key group's encrypted `chronolog.publications.<group>`.
//
// A private release is an ordinary Chronolog release (`chronolog/publications:signedReleases`,
// bound there with `config: { contentGroup }`) whose files are that group's private content:
//
// - every file is `content.put(bytes, { visibility: 'private', group, deduplicate: true })`:
//   convergent ciphertext chunks plus an `chronolog-enc-blob/v1` manifest, public-partition CAS
//   nodes no one without the group's epoch key can read. `files[].content` names it.
// - `treeRoot` is the release as a `chronolog-tree/v1` of path -> `cas:sha256-<content id>`;
//   members rebuild it from `files` (paths are names, so the tree node is never stored publicly).
// - `tendril-release.json` (one more private file) carries what the boot shell needs beside the
//   files: the CSS list, the private template params and the host retention key.
// - the host keeps the ciphertext only because public `$publications` names its manifests in a
//   `retain` set under an opaque random key (no paths, branch names or plaintext); the agent
//   program's release retainer keeps every retained release recoverable from peers.
//
// Epoch keys never leave the session that holds them (the page Worker, the agent program).

export const PRIVATE_RELEASE_META = 'tendril-release.json';
export const PRIVATE_RELEASE_META_FORMAT = 'tendriller-private-release/v1';
/** Files at most this big are opened with the release; larger ones on demand (`readFile`). */
export const EAGER_FILE_BYTES = 512 * 1024;

const HEX32 = /^[0-9a-f]{64}$/u;
const fail = (code, message) => Object.assign(new Error(message), { code });

export async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

const groupOf = group => {
  if (group === undefined || group === null || group === '' || group === 'default') return 'default';
  if (typeof group === 'string' && HEX32.test(group)) return group;
  throw fail('private_release_group_invalid', `Private release group "${group}" must be "default" or a 64-hex key group id.`);
};
const contentGroupOf = content => (content && typeof content.group === 'string' ? content.group : 'default');

/** `chronolog-tree/v1` root of a private release's files (path -> its content manifest). */
export async function privateReleaseTreeRoot(files) {
  const { computeCasHash, encodeTreeNode } = await import('@chronolog/peer-session/kernel');
  const entries = {};
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!file?.content || !HEX32.test(file.content.id ?? '')) throw fail('private_release_invalid', `File ${file?.path} names no private content.`);
    entries[file.path] = `cas:sha256-${file.content.id}`;
  }
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  return `cas:sha256-${computeCasHash(node.bytes, node.links)}`;
}

/** The CAS roots (content manifest ids) a host keeps for `release`: what `retain` names. */
export function privateReleaseRoots(release) {
  return [...new Set((release?.files ?? []).map(f => f?.content?.id).filter(id => typeof id === 'string' && HEX32.test(id)))].sort();
}

function typeOf(path) {
  const ext = path.split('.').at(-1);
  return ({ html: 'text/html; charset=utf-8', mjs: 'text/javascript', js: 'text/javascript', json: 'application/json', wasm: 'application/wasm',
    css: 'text/css', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8' })[ext] ?? 'application/octet-stream';
}

/**
 * Encrypt `files` (`[{ path, bytes, type? }]`) as `group`'s private content in `session` and
 * return the `chronolog.publications.<group>` publish input plus the host retention request.
 * `retainKey` keeps the branch's retention slot across releases (a fresh random one otherwise).
 */
export async function preparePrivateRelease(session, { files, entry, css = [], params = {}, group = 'default', branch, derivation, runtime, signer, retainKey, expectedRevision, signal } = {}) {
  const resolvedGroup = groupOf(group);
  if (typeof session?.content?.put !== 'function') throw fail('private_release_session_required', 'Sealing a private release needs a session that holds the group key.');
  if (!Array.isArray(files) || files.length === 0) throw fail('private_release_invalid', 'A private release needs files.');
  // A private log created without an epoch-0 key starts the default group's chain here.
  if (resolvedGroup === 'default' && typeof session.rotateEpoch === 'function' && await Promise.resolve(session.currentEpoch?.('default')) < 0) await session.rotateEpoch();
  const key = typeof retainKey === 'string' && HEX32.test(retainKey) ? retainKey : await sha256Hex(crypto.getRandomValues(new Uint8Array(32)));
  const meta = { format: PRIVATE_RELEASE_META_FORMAT, css: css.filter(c => typeof c === 'string'), params: params ?? {}, retainKey: key };
  const all = [...files.filter(f => f.path !== PRIVATE_RELEASE_META), { path: PRIVATE_RELEASE_META, bytes: new TextEncoder().encode(JSON.stringify(meta)), type: 'application/json' }];
  const out = [];
  for (const file of all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    signal?.throwIfAborted();
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const type = file.type ?? typeOf(file.path);
    const content = await session.content.put(bytes, { visibility: 'private', deduplicate: true, mediaType: type, ...(resolvedGroup === 'default' ? {} : { group: resolvedGroup }) });
    out.push({ path: file.path, hash: await sha256Hex(bytes), size: bytes.byteLength, type, content });
  }
  const treeRoot = await privateReleaseTreeRoot(out);
  let provenance = null;
  if (derivation) {
    const claimSigner = signer ?? session.device?.identity;
    if (!claimSigner?.privateKey) throw fail('private_release_signer_required', 'Signing private release derivation provenance requires a signing identity.');
    const { publicationProvenance } = await import('@chronolog/peer-session/kernel');
    provenance = await publicationProvenance({ derivation, treeRoot, runtime: runtime ?? 'external' }, claimSigner);
  }
  const input = {
    action: 'publish',
    ...(branch ? { branch } : {}),
    entry,
    files: out,
    ...(provenance ?? { treeRoot }),
    ...(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0 ? { expectedRevision } : {}),
  };
  return { input, retain: { key, roots: privateReleaseRoots(input) } };
}

/**
 * The ciphertext CAS nodes of `roots` (content manifests and their chunks) from `session`, each
 * `{ hash, bytes }` (encoded node), every node before its links: what a CAS mirror that retains
 * them takes (`createCasMirrorClient(...).pushSubgraph`).
 */
export async function privateReleaseNodes(session, roots) {
  const { encodeCasNode } = await import('@chronolog/peer-session/kernel');
  const get = typeof session?.cas?.get === 'function'
    ? hash => session.cas.get(hash, 'public')
    : hash => session.extensions.call('cas.get', [hash, 'public']);
  const out = [], seen = new Set(), stack = [...roots].reverse();
  while (stack.length > 0) {
    const hash = stack.pop();
    if (seen.has(hash)) continue;
    seen.add(hash);
    const node = await get(hash);
    if (!node) throw fail('private_content_missing', `CAS node ${hash} of a private release is missing locally.`);
    const bytes = node.bytes instanceof Uint8Array ? node.bytes : new Uint8Array(node.bytes);
    const links = Array.isArray(node.links) ? node.links : [];
    out.push({ hash, bytes: encodeCasNode(bytes, links) });
    for (const link of [...links].reverse()) if (!seen.has(link)) stack.push(link);
  }
  return out;
}

/** Upload `nodes` (in order) to a CAS mirror client in bounded batches. */
export async function uploadPrivateReleaseNodes(mirror, nodes, { maxBatchBytes = 6 * 1024 * 1024, maxBatchNodes = 200 } = {}) {
  let batch = [], size = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    if (!await mirror.pushSubgraph(batch[0].hash, batch)) throw fail('private_release_upload_failed', 'The host refused the private release ciphertext.');
    batch = []; size = 0;
  };
  for (const node of nodes) {
    if (batch.length > 0 && (batch.length >= maxBatchNodes || size + node.bytes.byteLength > maxBatchBytes)) await flush();
    batch.push(node); size += node.bytes.byteLength;
  }
  await flush();
}

/** The retention key a private release keeps in its metadata file, or null. */
async function previousRetainKey(session, release) {
  if (!release) return null;
  const metaFile = release.files.find(f => f.path === PRIVATE_RELEASE_META);
  if (!metaFile?.content) throw fail('private_release_metadata_missing', 'The selected private release has no retention metadata.');
  const bytes = await session.content.get(metaFile.content, { expectedBytes: metaFile.size });
  const meta = bytes instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(bytes)) : null;
  if (!HEX32.test(meta?.retainKey ?? '')) throw fail('private_release_metadata_invalid', 'The selected private release has an invalid retention key.');
  return meta.retainKey;
}

async function retainRelease(session, key, roots) {
  const submitted = await session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    updates: [{ topic: '$publications', input: { action: 'retain', key, roots } }],
  });
  const result = await submitted.materialized();
  if (result.outcome !== 'accepted') {
    throw fail(result.rejectionCode ?? 'private_retain_rejected', `Retention rejected (${result.rejectionCode ?? result.outcome})`);
  }
  return submitted.id;
}

/**
 * Upload ciphertext before selecting a release. Use a separate retention slot while uploading
 * so rejected candidates cannot displace the current release or its history.
 */
export async function publishPrivateRelease(session, { files, entry, css = [], params = {}, group = 'default', branch = 'main', derivation, runtime, signer, mirror, operationId, retainKey: requestedRetainKey } = {}) {
  if (requestedRetainKey !== undefined && !HEX32.test(requestedRetainKey)) throw fail('private_release_retention_invalid', 'A retained publication intent needs a 64-hex retention key.');
  const resolvedGroup = groupOf(group);
  const { privatePublicationsTopic } = await import('@chronolog/peer-session');
  const topic = privatePublicationsTopic(resolvedGroup);
  const previous = (await session.query(topic, { branch }))?.value ?? null;
  const prevRev = previous?.revision ?? 0;
  const retainKey = await previousRetainKey(session, previous?.current) ?? requestedRetainKey;
  const { input, retain } = await preparePrivateRelease(session, { files, entry, css, params, group: resolvedGroup, branch, derivation, runtime, signer, retainKey, expectedRevision: prevRev });
  const sameRelease = previous?.current?.treeRoot === input.treeRoot
    && previous.current.entry === input.entry && (previous.current.derivation ?? undefined) === (input.derivation ?? undefined);
  const remembered = sameRelease
    ? (await session.query('$publications', {}))?.value?.retained?.[retain.key]?.sets?.at(-1)
    : null;
  const alreadyRetained = remembered?.length === retain.roots.length
    && retain.roots.every((root, index) => root === remembered[index]);
  const stagingKey = mirror && !alreadyRetained
    ? (retainKey ? await sha256Hex(crypto.getRandomValues(new Uint8Array(32))) : retain.key)
    : null;
  let releaseMayBeCurrent = sameRelease;
  let retentionFinalized = false;
  let stagingOpId = null;
  try {
    if (stagingKey) {
      stagingOpId = await retainRelease(session, stagingKey, retain.roots);
    }
    if (mirror) await uploadPrivateReleaseNodes(mirror, await privateReleaseNodes(session, retain.roots));
    let opId = previous?.current?.opId;
    if (!sameRelease) {
      releaseMayBeCurrent = true;
      const op = await session.submit({
        ...(operationId ? { operationId } : {}),
        awaitMaterialized: true,
        updates: [{ topic, input }],
      });
      const outcome = await op.materialized();
      if (outcome.outcome !== 'accepted') {
        releaseMayBeCurrent = false;
        throw fail(outcome.rejectionCode ?? 'private_publication_rejected', `Private release rejected (${outcome.rejectionCode ?? outcome.outcome})`);
      }
      opId = op.id;
    }
    let retainOpId = null;
    if (!alreadyRetained) {
      retainOpId = stagingKey === retain.key ? stagingOpId : await retainRelease(session, retain.key, retain.roots);
    }
    retentionFinalized = true;
    return { opId, retainOpId, revision: prevRev + Number(!sameRelease), treeRoot: input.treeRoot, retainKey: retain.key, roots: retain.roots, group: resolvedGroup, branch };
  } finally {
    // If activation may have succeeded but permanent retention failed, leave the ciphertext
    // retained. No selected release should depend on a successful cleanup.
    if (stagingKey && (!releaseMayBeCurrent || (retentionFinalized && stagingKey !== retain.key))) {
      await retainRelease(session, stagingKey, null).catch(() => {});
    }
  }
}

/**
 * Re-encrypt every current private release of `group` under the group's current epoch (after a
 * member removal rotated it: the removed member holds the old epoch's key, so the release it
 * could read stays readable to it, but this one is not). Returns the republished branches.
 */
export async function republishPrivateReleases(session, { group = 'default', mirror } = {}) {
  const { privatePublicationsTopic } = await import('@chronolog/peer-session');
  const state = (await session.query(privatePublicationsTopic(group), {}))?.value ?? null;
  const epoch = await Promise.resolve(session.currentEpoch?.(group));
  const out = [];
  for (const [branch, entry] of Object.entries(state?.branches ?? {})) {
    const release = entry?.current;
    if (!release || !Array.isArray(release.files)) continue;
    if (Number.isSafeInteger(epoch) && release.files.every(f => f.content?.epoch === epoch)) continue;
    const opened = await openPrivateRelease(session, release, { eagerBytes: Infinity });
    const files = [...opened.files.entries()].map(([path, file]) => ({ path, bytes: file.bytes, type: file.type }));
    out.push(await publishPrivateRelease(session, { files, entry: opened.entry, css: opened.css, params: opened.params, group, branch, mirror }));
  }
  return out;
}

/**
 * Open `release` (a `chronolog.publications.<group>` record) in a session holding its group key:
 * checks its `treeRoot` against its files, reads every file up to `EAGER_FILE_BYTES` (and the
 * meta file), each verified by its SHA-256, and reads larger files on demand.
 */
export async function openPrivateRelease(session, release, { signal, eagerBytes = EAGER_FILE_BYTES } = {}) {
  if (!release || !Array.isArray(release.files) || typeof release.entry !== 'string') throw fail('private_release_invalid', 'Expected a private release with files.');
  if (release.treeRoot !== await privateReleaseTreeRoot(release.files)) throw fail('private_release_tree_mismatch', 'The release files do not rebuild its treeRoot.');
  const byPath = new Map(release.files.map(f => [f.path, f]));
  const cache = new Map();
  const readFile = async path => {
    if (cache.has(path)) return cache.get(path);
    const file = byPath.get(path);
    if (!file) return null;
    const bytes = await session.content.get(file.content, { expectedBytes: file.size, cache: true, ...(signal ? { signal } : {}) });
    if (!(bytes instanceof Uint8Array)) throw fail('private_content_missing', `Private file ${path} is not available yet.`);
    if (bytes.byteLength !== file.size || await sha256Hex(bytes) !== file.hash) throw fail('private_content_mismatch', `Private file ${path} failed its integrity check.`);
    const entry = { bytes, type: file.type, sha256: file.hash };
    cache.set(path, entry);
    return entry;
  };
  const files = new Map();
  const eagerList = release.files.filter(file => file.path === PRIVATE_RELEASE_META || file.path === release.entry || file.path === 'app.html' || file.size <= eagerBytes);
  const concurrency = Math.max(1, Math.min(4, eagerList.length));
  let idx = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (idx < eagerList.length) {
      const file = eagerList[idx++];
      files.set(file.path, await readFile(file.path));
    }
  }));
  let meta = {};
  const metaEntry = files.get(PRIVATE_RELEASE_META);
  if (metaEntry) {
    try { meta = JSON.parse(new TextDecoder().decode(metaEntry.bytes)); } catch { throw fail('private_release_invalid', 'Unreadable private release metadata.'); }
    files.delete(PRIVATE_RELEASE_META);
    for (const path of Array.isArray(meta.css) ? meta.css : []) {
      if (!files.has(path) && byPath.has(path)) files.set(path, await readFile(path));
    }
  }
  return {
    treeRoot: release.treeRoot,
    group: contentGroupOf(release.files[0]?.content),
    entry: release.entry,
    css: Array.isArray(meta.css) ? meta.css : [],
    params: meta.params && typeof meta.params === 'object' ? meta.params : {},
    retainKey: typeof meta.retainKey === 'string' ? meta.retainKey : null,
    files,
    lazy: release.files.filter(f => f.path !== PRIVATE_RELEASE_META && !files.has(f.path)).map(f => ({ path: f.path, size: f.size, type: f.type })),
    readFile,
  };
}

/**
 * Collect decrypted `chronolog.publications.<group>` states across every key group the session
 * actually holds keys for (`default` plus any subgroups).
 *
 * A provisional snapshot adopted before on-log admission can carry encrypted publication metadata
 * for groups this device does not hold keys for yet; skipping groups where `hasKey(group)` is
 * false keeps the encrypted boot shell waiting for admission/key delivery instead of failing
 * immediately with `CONTENT_KEY_MISSING`.
 */
export async function collectDecryptedPublications(session) {
  const { privatePublicationsTopic } = await import('@chronolog/peer-session');
  const groups = new Set(['default']);
  if (typeof session?.groups?.list === 'function') {
    const listed = await Promise.resolve(session.groups.list()).catch(() => []);
    for (const g of listed ?? []) if (typeof g === 'string') groups.add(g);
  }
  const publicationsByGroup = {};
  for (const group of groups) {
    if (typeof session?.groups?.hasKey === 'function') {
      const held = await Promise.resolve(session.groups.hasKey(group)).catch(() => false);
      if (!held) continue;
    }
    const state = await Promise.resolve(session?.topic?.(privatePublicationsTopic(group))).catch(() => null);
    if (state && typeof state === 'object' && state.branches && Object.keys(state.branches).length > 0) {
      publicationsByGroup[group] = state;
    }
  }
  return publicationsByGroup;
}

/**
 * Pick the private release this participant sees, from every group's decrypted
 * `chronolog.publications.<group>` state the session holds (`{ [group]: state }`):
 * 1. an explicit `#~<branch>` fragment;
 * 2. a route for `pk:<selfPublicKey>` (a non-default group's first);
 * 3. the newest release of a non-default group (members of a confidential group land on it);
 * 4. the default group's default branch.
 */
export function resolveEncryptedBranch({ publicationsByGroup, selfPublicKey, fragmentBranch }) {
  const candidates = [];
  for (const [group, state] of Object.entries(publicationsByGroup ?? {})) {
    if (!state || typeof state !== 'object') continue;
    const branches = state.branches && typeof state.branches === 'object' ? state.branches : {};
    const routes = state.routes && typeof state.routes === 'object' ? state.routes : {};
    const defaultBranch = typeof state.defaultBranch === 'string' ? state.defaultBranch : 'main';
    for (const [name, entry] of Object.entries(branches)) {
      if (entry?.current && Array.isArray(entry.current.files)) {
        candidates.push({ group, branch: name, isDefaultGroup: group === 'default', isDefaultBranch: name === defaultBranch, record: entry.current, routes });
      }
    }
  }
  if (candidates.length === 0) return null;
  const available = candidates.map(c => ({ group: c.group, branch: c.branch }));
  if (fragmentBranch) {
    const exact = candidates.find(c => c.branch === fragmentBranch);
    if (exact) return { ...exact, available };
  }
  if (selfPublicKey) {
    const routeKey = `pk:${selfPublicKey}`;
    const routed = candidates.find(c => !c.isDefaultGroup && c.routes[routeKey] === c.branch)
      ?? candidates.find(c => c.routes[routeKey] === c.branch);
    if (routed) return { ...routed, available };
  }
  const subgroup = candidates.filter(c => !c.isDefaultGroup).sort((a, b) => (b.record.timestampMs ?? 0) - (a.record.timestampMs ?? 0))[0];
  const def = candidates.find(c => c.isDefaultGroup && c.isDefaultBranch) ?? candidates[0];
  return { ...(subgroup ?? def), available };
}

/** Every group this session holds a key for (`default` first). */
function heldGroups(session) {
  const out = new Set(['default']);
  for (const g of session.groups?.list?.() ?? []) if (typeof g === 'string' && HEX32.test(g)) out.add(g);
  return [...out];
}

/**
 * The always-on peer's duties for private releases (run by the agent program):
 * - keep every retained private release of every group it holds recoverable from this peer: each
 *   file's content is fetched and pinned, so a member still reads a release the host dropped;
 * - after a group's epoch rotates (a member removal rotates it), republish the group's current
 *   releases under the new epoch (`republishPrivateReleases`) and upload them to `mirror`, so a
 *   removed member cannot open the next release.
 */
export function attachPrivateReleaseKeeper(session, { mirror, signal, report } = {}) {
  if (!session || typeof session.content?.get !== 'function' || typeof session.query !== 'function') {
    return Object.freeze({ keepNow: async () => ({ pinned: 0, unpinned: 0, republished: 0 }), close() {} });
  }
  const pinned = new Map();
  let closed = false, running = null, again = false;
  const pass = async () => {
    const { privatePublicationsTopic } = await import('@chronolog/peer-session');
    let pinnedCount = 0, unpinnedCount = 0, republished = 0;
    let enumerated = true;
    const wanted = new Set();
    for (const group of heldGroups(session)) {
      if (closed || signal?.aborted) break;
      let state;
      try { state = (await session.query(privatePublicationsTopic(group), {}))?.value; }
      catch (error) {
        enumerated = false;
        report?.({ privateReleaseQueryFailed: String(error?.message ?? error) });
        continue;
      }
      const epoch = Number(session.groups?.currentEpoch?.(group) ?? session.currentEpoch?.(group));
      const hasKey = Number.isSafeInteger(epoch) && epoch >= 0 && (session.groups?.hasKey?.(group, epoch) ?? true);
      let stale = false;
      for (const entry of Object.values(state?.branches ?? {})) {
        if (hasKey && entry?.current?.files?.some(f => f?.content && f.content.epoch < epoch)) stale = true;
        for (const release of [entry?.current, ...(Array.isArray(entry?.history) ? entry.history : [])]) {
          for (const file of release?.files ?? []) {
            const ref = file?.content;
            if (!ref?.id) continue;
            wanted.add(ref.id);
            if (pinned.has(ref.id)) continue;
            const bytes = await session.content.get(ref, { cache: true, expectedBytes: file.size, ...(signal ? { signal } : {}) }).catch(() => null);
            if (!(bytes instanceof Uint8Array)) continue;
            if (typeof session.content.pin !== 'function') continue;
            try { await session.content.pin(ref); }
            catch (error) { report?.({ privateReleasePinFailed: String(error?.message ?? error) }); continue; }
            pinned.set(ref.id, ref); pinnedCount++;
          }
        }
      }
      if (stale) {
        try {
          const out = await republishPrivateReleases(session, { group, ...(mirror ? { mirror } : {}) });
          republished += out.length;
          if (out.length) report?.({ privateReleasesRepublished: out.map(r => ({ group: r.group, branch: r.branch, treeRoot: r.treeRoot })) });
        } catch (error) {
          report?.({ privateReleaseRepublishFailed: String(error?.code ?? error?.message ?? error).slice(0, 120) });
        }
      }
    }
    if (enumerated && !closed && !signal?.aborted) {
      for (const [id, ref] of [...pinned.entries()]) {
        if (wanted.has(id)) continue;
        if (typeof session.content.unpin !== 'function') continue;
        try { await session.content.unpin(ref); }
        catch (error) { report?.({ privateReleaseUnpinFailed: String(error?.message ?? error) }); continue; }
        pinned.delete(id);
        unpinnedCount++;
      }
    }
    return { pinned: pinnedCount, unpinned: unpinnedCount, republished };
  };
  const keepNow = () => {
    if (closed || signal?.aborted) return Promise.resolve({ pinned: 0, unpinned: 0, republished: 0 });
    if (running) { again = true; return running; }
    running = pass().catch(() => ({ pinned: 0, unpinned: 0, republished: 0 })).finally(() => {
      running = null;
      if (again && !closed) { again = false; void keepNow(); }
    });
    return running;
  };
  const offChange = typeof session.onChange === 'function' ? session.onChange(change => {
    const changed = change?.changedTopics;
    if (!Array.isArray(changed) || changed.some(t => t === '$keys' || String(t).startsWith('chronolog.publications.'))) void keepNow();
  }) : () => {};
  const offPeer = typeof session.onPeerLink === 'function' ? session.onPeerLink(ev => { if (ev?.type === 'connected') void keepNow(); }) : () => {};
  void keepNow();
  const close = () => { closed = true; offChange(); offPeer(); };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ keepNow, close });
}
