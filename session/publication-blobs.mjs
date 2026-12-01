// Historical publication blob retention and Chronolog P2P recovery.
// When the host prunes older publication versions to save storage, retained
// SignedPublication manifests remain verifiable and any connected Chronolog peer
// that still holds a blob can serve its exact SHA-256 verified bytes over P2P.

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

// A file's `hash` is the SHA-256 of its bytes (`@tendriller/core/publication`).
const matchesHash = async (bytes, expectedHash) => (await sha256Hex(bytes)) === expectedHash;

const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u;

/**
 * Each path's CAS blob ref in a release (`$publications` record `{ files, treeRoot }`): what
 * peers address its bytes by. The tree node comes from the local CAS, else from `mirror` (a
 * `@chronolog/peer-session/mirror` client of the host's CAS mirror). Empty when unknown.
 */
export async function releaseBlobRefs(session, release, { mirror } = {}) {
  const root = CAS_REF.exec(release?.treeRoot ?? '')?.[1];
  if (!root) return new Map();
  const { ContentAddressedStore, MemoryBytesStore, decodeTreeNode } = await import('@chronolog/peer-session/kernel');
  let payload = (await session?.readCasPayload?.(root, 'public').catch(() => null))?.payload ?? null;
  // A session attached to the agent program (the CLI's `publication-recover`) has no CAS of its
  // own: read the tree node from the owner's (`cas.get`, `createSourceOwnerExtensions`), where
  // the release retainer keeps it after the host pruned the release.
  if (!payload && typeof session?.readCasPayload !== 'function' && typeof session?.extensions?.call === 'function') {
    const node = await session.extensions.call('cas.get', [root, 'public']).catch(() => null);
    payload = node?.bytes instanceof Uint8Array ? node.bytes : null;
  }
  if (!payload && typeof mirror?.fetchNode === 'function') {
    const node = await mirror.fetchNode(root).catch(() => null);
    if (node) {
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
      await cas.putRaw(root, node.bytes, 'public'); // verified against `root`
      payload = (await cas.get(root, 'public'))?.bytes ?? null;
    }
  }
  if (!payload) return new Map();
  try { return new Map(Object.entries(decodeTreeNode(payload).entries).filter(([, ref]) => CAS_REF.test(ref))); }
  catch { return new Map(); }
}

async function verifyAsset(file, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.size || !(await matchesHash(bytes, file.hash))) {
    throw Object.assign(new Error(`Publication asset verification failed for ${file.path ?? file.hash}`), {
      code: 'PUBLICATION_ASSET_INVALID',
    });
  }
}

function decodeBase64(value) {
  if (typeof value !== 'string') throw new TypeError('Expected base64 string');
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(value, 'base64'));
  const binary = atob(value);
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return decodeBase64(value);
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or base64 string');
}

function checkFile(file) {
  if (!file || typeof file !== 'object' || typeof file.hash !== 'string' || !HEX_SHA256.test(file.hash) ||
      !Number.isSafeInteger(file.size) || file.size < 0) {
    throw Object.assign(new Error('Invalid publication file descriptor'), { code: 'PUBLICATION_FILE_INVALID' });
  }
}

/**
 * Retain verified publication asset blobs in the local Chronolog session store
 * via the unified lazy public blob pipe (`session.content.put` + `pin`)
 * so connected peers can recover historical versions if the host later prunes them.
 */
export async function retainPublicationBlobs(session, assets, { pin = true, signal } = {}) {
  if (typeof session?.content?.put !== 'function') {
    return { supported: false, retained: 0, skipped: Array.isArray(assets) ? assets.length : 0 };
  }
  const seen = new Set();
  let retained = 0, skipped = 0;
  for (const asset of assets ?? []) {
    signal?.throwIfAborted();
    if (!asset || typeof asset.hash !== 'string' || !HEX_SHA256.test(asset.hash) || seen.has(asset.hash)) {
      skipped++;
      continue;
    }
    seen.add(asset.hash);
    const bytes = toBytes(asset.bytes);
    if (!(await matchesHash(bytes, asset.hash))) {
      throw Object.assign(new Error(`Publication asset hash mismatch for ${asset.hash}`), { code: 'PUBLICATION_HASH_MISMATCH' });
    }
    const info = await session.content.put(bytes, {
      visibility: 'public',
      ...(typeof asset.type === 'string' && asset.type.length > 0 ? { mediaType: asset.type } : {}),
      ...(signal === undefined ? {} : { signal }),
    });
    if (pin && typeof session.content.pin === 'function') {
      await session.content.pin(info).catch(() => {});
    }
    retained++;
  }
  return { supported: true, retained, skipped };
}

async function resolveHostBytes(fetchHost, file, signal) {
  if (typeof fetchHost !== 'function') return null;
  const result = await fetchHost(file, { signal });
  if (result === null || result === undefined) return null;
  if (typeof Response === 'function' && result instanceof Response) {
    if (result.status === 404 || result.status === 410) return null;
    if (!result.ok) {
      throw Object.assign(new Error(`Host asset fetch failed with HTTP ${result.status}`), {
        code: 'HOST_ASSET_FETCH_FAILED',
        status: result.status,
      });
    }
    return new Uint8Array(await result.arrayBuffer());
  }
  return toBytes(result);
}

/**
 * Fetch one verified publication asset: try the host first (when `fetchHost` is supplied), and
 * on 404/miss fall back to connected Chronolog peers by the file's CAS blob ref (`blob`, from
 * the release's treeRoot: `releaseBlobRefs`). Every byte returned is verified against the
 * file's SHA-256 `hash`.
 */
export async function recoverPublicationAsset(session, file, options = {}) {
  checkFile(file);
  const { fetchHost, signal, cache = true, seedFromHost = false, blob } = options;
  signal?.throwIfAborted();

  const hostBytes = await resolveHostBytes(fetchHost, file, signal);
  if (hostBytes !== null) {
    await verifyAsset(file, hostBytes);
    if (seedFromHost) {
      try {
        if (typeof session?.content?.put === 'function') {
          const info = await session.content.put(hostBytes, {
            visibility: 'public',
            ...(typeof file.type === 'string' && file.type.length > 0 ? { mediaType: file.type } : {}),
            ...(signal === undefined ? {} : { signal }),
          });
          if (typeof session.content.pin === 'function') await session.content.pin(info).catch(() => {});
        }
      } catch { /* Best-effort local seeding never blocks reads. */ }
    }
    return { source: 'host', bytes: hostBytes };
  }

  const blobHash = CAS_REF.exec(blob ?? '')?.[1];
  if (!blobHash || typeof session?.content?.get !== 'function') return null;
  const peerBytes = await session.content.get(blobHash, {
    expectedBytes: file.size,
    cache,
    ...(signal === undefined ? {} : { signal }),
  });
  if (peerBytes === null) return null;
  await verifyAsset(file, peerBytes);
  return { source: 'peer', bytes: peerBytes };
}

/**
 * Recover every file of a release (a `$publications` record `{ files, treeRoot }`), trying the
 * host first and falling back to connected Chronolog peers (addressed through `treeRoot`; pass
 * the host's CAS `mirror` when the tree node is not local) for files the host has pruned.
 */
export async function recoverPublication(session, release, options = {}) {
  const manifestFiles = release?.files;
  if (!Array.isArray(manifestFiles)) {
    throw Object.assign(new Error('Expected a $publications release with files'), { code: 'PUBLICATION_INVALID' });
  }
  const blobs = await releaseBlobRefs(session, release, options);
  const uniqueByHash = new Map();
  for (const file of manifestFiles) {
    checkFile(file);
    if (!uniqueByHash.has(file.hash)) uniqueByHash.set(file.hash, file);
  }

  const recoveredByHash = new Map();
  const missing = [];
  let fromHost = 0, fromPeers = 0;

  for (const [hash, file] of uniqueByHash) {
    options.signal?.throwIfAborted();
    const found = await recoverPublicationAsset(session, file, { ...options, blob: blobs.get(file.path) });
    if (found === null) {
      missing.push(file);
      continue;
    }
    recoveredByHash.set(hash, found);
    if (found.source === 'host') fromHost++;
    else fromPeers++;
  }

  const assets = new Map();
  for (const [hash, entry] of recoveredByHash) assets.set(hash, entry.bytes);

  const files = [];
  for (const file of manifestFiles) {
    const entry = recoveredByHash.get(file.hash);
    if (entry !== undefined) {
      files.push({
        path: file.path,
        hash: file.hash,
        size: file.size,
        type: file.type,
        source: entry.source,
        bytes: entry.bytes,
      });
    }
  }

  return {
    complete: missing.length === 0,
    assets,
    files,
    missing,
    fromHost,
    fromPeers,
  };
}

/** Every release `$publications` retains: each branch's current release and history, newest first. */
async function retainedReleases(session) {
  const view = (await session.query('$publications', {}))?.value ?? null;
  const out = new Map();
  for (const entry of Object.values(view?.branches ?? {})) {
    for (const release of [entry?.current, ...[...(entry?.history ?? [])].reverse()]) {
      if (release && typeof release.opId === 'string' && Array.isArray(release.files) && !out.has(release.opId)) out.set(release.opId, release);
    }
  }
  return [...out.values()];
}

/**
 * Keep every release `$publications` retains recoverable from this peer: each file as a pinned
 * public CAS blob and the release's `treeRoot` tree node in the local CAS, so `recoverPublication`
 * finds them after the host prunes a version (it keeps three). Run by the agent program, the
 * always-on peer. A file's bytes come from this peer's content (a session publish already put
 * them), else from `spool.read(sha256)`: the workspace's content-addressed copy of files it
 * published without a live session (deploy-time releases, `tendril page publish`). A release is
 * retained only when the files rebuild its signed `treeRoot` exactly; one still missing bytes
 * is retried on the next change or peer link.
 */
export function attachReleaseRetainer(session, { spool, mirror, signal, fileTimeoutMs = 15_000 } = {}) {
  if (!session || typeof session.content?.put !== 'function' || typeof session.query !== 'function' || !session.cas?.put) {
    return Object.freeze({ retainNow: async () => ({ retained: 0, pending: 0 }), close() {} });
  }
  const retained = new Set();
  let closed = false, running = null, again = false;
  const fileBytes = async (file, blobRef) => {
    // The local spool first: a deploy-time release's files are there, and asking peers for blobs
    // nobody holds would cost the per-file timeout for every file of the release.
    const spooled = await spool?.read?.(file.hash).catch(() => null);
    if (spooled && spooled.byteLength === file.size && await matchesHash(spooled, file.hash)) return spooled;
    const hash = CAS_REF.exec(blobRef ?? '')?.[1];
    if (!hash) return null;
    const timeout = AbortSignal.timeout(fileTimeoutMs);
    const fetched = await session.content.get(hash, { expectedBytes: file.size, cache: true,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(() => null);
    return fetched && await matchesHash(fetched, file.hash) ? fetched : null;
  };
  const retainOne = async release => {
    // The tree node from this peer, else the host's CAS mirror (it serves the served releases' trees).
    const refs = await releaseBlobRefs(session, release, mirror ? { mirror } : {});
    const entries = [];
    for (const file of release.files) {
      checkFile(file);
      const bytes = await fileBytes(file, refs.get(file.path));
      if (!bytes) return false;
      entries.push({ path: file.path, bytes, type: file.type });
    }
    const { preparePublication } = await import('./publication.mjs');
    const prepared = await preparePublication(entries);
    if (prepared.treeRoot !== release.treeRoot) return false;
    for (const bytes of prepared.blobs) {
      const info = await session.content.put(bytes, { visibility: 'public', ...(signal ? { signal } : {}) });
      if (typeof session.content.pin === 'function') await session.content.pin(info).catch(() => {});
    }
    await session.cas.put(prepared.tree.bytes, prepared.tree.links, 'public');
    for (const file of release.files) await spool?.remove?.(file.hash).catch(() => {});
    return true;
  };
  const pass = async () => {
    let count = 0, pending = 0;
    for (const release of await retainedReleases(session)) {
      if (closed || signal?.aborted) break;
      if (retained.has(release.opId)) continue;
      if (typeof release.treeRoot !== 'string' || !CAS_REF.test(release.treeRoot)) { retained.add(release.opId); continue; }
      if (await retainOne(release).catch(() => false)) { retained.add(release.opId); count++; } else pending++;
    }
    return { retained: count, pending };
  };
  const retainNow = () => {
    if (closed || signal?.aborted) return Promise.resolve({ retained: 0, pending: 0 });
    if (running) { again = true; return running; }
    running = pass().catch(() => ({ retained: 0, pending: 0 })).finally(() => {
      running = null;
      if (again && !closed) { again = false; void retainNow(); }
    });
    return running;
  };
  const offChange = typeof session.onChange === 'function' ? session.onChange(change => {
    const changed = change?.changedTopics;
    if (!Array.isArray(changed) || changed.includes('$publications')) void retainNow();
  }) : () => {};
  const offPeer = typeof session.onPeerLink === 'function' ? session.onPeerLink(ev => { if (ev?.type === 'connected') void retainNow(); }) : () => {};
  void retainNow();
  const close = () => { closed = true; offChange(); offPeer(); };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ retainNow, close });
}

function collectContentRefs(value, out, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectContentRefs(item, out, depth + 1);
    return;
  }
  if (value.profile === 'authored-content-v1' && typeof value.id === 'string' && HEX_SHA256.test(value.id)) {
    out.set(`priv:${value.id}`, value);
    return;
  }
  if (value.profile === 'chronolog-blob-v2' && typeof value.hash === 'string' && HEX_SHA256.test(value.hash)) {
    out.set(`pub:${value.hash}`, value);
    return;
  }
  for (const v of Object.values(value)) collectContentRefs(v, out, depth + 1);
}

/**
 * Proactively fetch and pin `session.content` references held in materialized application
 * topics (e.g. inside `tendril agent run`), so mobile or offline uploads remain recoverable
 * from the user's always-on agent after the uploader goes offline.
 *
 * Each change rescans only the topics it names. Pins are bounded: a reference that leaves
 * every topic is unpinned, and when pinned bytes exceed `maxBytes` the oldest pins are
 * released so `pruneCache` can evict them. Each scan fetches at most `maxRefsPerScan`
 * new references and schedules a follow-up scan for the rest.
 */
export function attachAgentContentPinner(session, {
  maxBytes = 128 * 1024 * 1024,
  maxRefsPerScan = 32,
  signal,
} = {}) {
  if (!session || typeof session.content?.get !== 'function' || typeof session.content?.pin !== 'function') {
    return Object.freeze({ scanNow: async () => ({ pinned: 0, unpinned: 0 }), close() {} });
  }
  const refsByTopic = new Map(); // topic -> Map<key, ref>
  const pinned = new Map(); // key -> { ref, bytes }, insertion order = pin age
  const unavailable = new Set(); // keys no peer could supply; retried on a new peer link
  const evicted = new Set(); // keys released over budget; never re-pinned while referenced
  let pinnedBytes = 0;
  let dirty = null; // null = every application topic
  let inFlight = null;
  let queued = false;
  let closed = false;

  const applicationTopics = () => Object.keys(session.topic?.('$reducers')?.topics ?? {}).filter(name => !name.startsWith('$'));
  const referenced = key => { for (const refs of refsByTopic.values()) if (refs.has(key)) return true; return false; };
  const unpin = async key => {
    const entry = pinned.get(key);
    if (!entry) return;
    pinned.delete(key);
    pinnedBytes -= entry.bytes;
    if (typeof session.content.unpin === 'function') await session.content.unpin(entry.ref).catch(() => {});
  };

  const scan = async () => {
    let pinnedCount = 0, unpinnedCount = 0, remaining = false;
    const topics = dirty === null ? applicationTopics() : [...dirty];
    if (dirty === null) for (const name of [...refsByTopic.keys()]) if (!topics.includes(name)) refsByTopic.delete(name);
    dirty = new Set();
    for (const name of topics) {
      const refs = new Map();
      collectContentRefs(session.topic?.(name), refs);
      if (refs.size > 0) refsByTopic.set(name, refs); else refsByTopic.delete(name);
    }
    for (const key of [...pinned.keys()]) {
      if (!referenced(key)) { await unpin(key); unpinnedCount++; }
    }
    for (const key of [...evicted]) if (!referenced(key)) evicted.delete(key);
    let processed = 0;
    outer: for (const refs of refsByTopic.values()) {
      for (const [key, ref] of refs) {
        if (closed || signal?.aborted) break outer;
        if (pinned.has(key) || unavailable.has(key) || evicted.has(key)) continue;
        if (processed >= maxRefsPerScan) { remaining = true; break outer; }
        processed++;
        const bytes = await session.content.get(ref, { cache: true, ...(signal ? { signal } : {}) }).catch(() => null);
        if (bytes === null) { unavailable.add(key); continue; }
        await session.content.pin(ref).catch(() => {});
        pinned.set(key, { ref, bytes: bytes.byteLength });
        pinnedBytes += bytes.byteLength;
        pinnedCount++;
      }
    }
    if (Number.isFinite(maxBytes) && maxBytes > 0) {
      for (const key of [...pinned.keys()]) {
        if (pinnedBytes <= maxBytes) break;
        await unpin(key);
        evicted.add(key);
        unpinnedCount++;
      }
      if (typeof session.content.pruneCache === 'function') await session.content.pruneCache({ maxBytes }).catch(() => {});
    }
    if (remaining) queued = true;
    return { pinned: pinnedCount, unpinned: unpinnedCount };
  };

  // A scan requested while one runs resolves after one follow-up scan that starts
  // later, so its caller always observes state at least as new as its request.
  const idle = { pinned: 0, unpinned: 0 };
  let followUp = null;
  const run = () => {
    inFlight = scan().catch(() => idle).finally(() => {
      inFlight = null;
      if (queued && !closed && !signal?.aborted) { queued = false; void scanNow(); }
    });
    return inFlight;
  };
  const scanNow = () => {
    if (closed || signal?.aborted) return Promise.resolve(idle);
    if (!inFlight) return run();
    followUp ??= inFlight.then(() => {
      followUp = null;
      if (closed || signal?.aborted) return idle;
      return inFlight ?? run();
    });
    return followUp;
  };

  const offChange = typeof session.onChange === 'function' ? session.onChange(change => {
    const changed = change?.changedTopics;
    if (!Array.isArray(changed) || changed.includes('$reducers')) dirty = null;
    else if (dirty !== null) for (const name of changed) if (!name.startsWith('$')) dirty.add(name);
    void scanNow();
  }) : () => {};
  const offPeer = typeof session.onPeerLink === 'function' ? session.onPeerLink(ev => {
    if (ev?.type !== 'connected') return;
    unavailable.clear();
    void scanNow();
  }) : () => {};
  void scanNow();

  const close = () => { closed = true; offChange(); offPeer(); };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ scanNow, close });
}
