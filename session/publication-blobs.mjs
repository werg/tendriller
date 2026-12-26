// Historical publication blob retention and recovery from the page log's content.
// When the host prunes older publication versions to save storage, the release
// records remain verifiable and the page log's content (this device's store, else the
// log service) still serves a retained blob's exact SHA-256 verified bytes.

/** @typedef {import('./publication-blobs-types.mjs').PublicationFileDescriptor} PublicationFileDescriptor */
/** @typedef {import('./publication-blobs-types.mjs').PublicationReleaseLike} PublicationReleaseLike */
/** @typedef {import('./publication-blobs-types.mjs').PublicationTreeMirror} PublicationTreeMirror */
/** @typedef {import('./publication-blobs-types.mjs').BlobCapableSession} BlobCapableSession */
/** @typedef {import('./publication-blobs-types.mjs').RetainPublicationBlobsResult} RetainPublicationBlobsResult */
/** @typedef {import('./publication-blobs-types.mjs').RecoverPublicationAssetOptions} RecoverPublicationAssetOptions */
/** @typedef {import('./publication-blobs-types.mjs').RecoveredPublicationAsset} RecoveredPublicationAsset */
/** @typedef {import('./publication-blobs-types.mjs').RecoveredPublicationFile} RecoveredPublicationFile */
/** @typedef {import('./publication-blobs-types.mjs').RecoverPublicationResult} RecoverPublicationResult */
/** @typedef {import('./publication-blobs-types.mjs').PinnableContentRef} PinnableContentRef */

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

async function sha256Hex(/** @type {Uint8Array} */ bytes) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (bytes)));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
  return hex;
}

// A file's `hash` is the SHA-256 of its bytes (`@tendriller/core/publication`).
const matchesHash = async (/** @type {Uint8Array} */ bytes, /** @type {string} */ expectedHash) => (await sha256Hex(bytes)) === expectedHash;

const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u;

/**
 * Each path's CAS blob ref in a release (`{ files, treeRoot }`): what the page log's content
 * addresses its bytes by. The tree node comes from the session's CAS (`session.cas`), else from
 * `mirror` (a `@chronolog/peer-session/mirror` client of the host's CAS mirror). Empty when unknown.
 * @param {BlobCapableSession | null | undefined} session
 * @param {PublicationReleaseLike} release
 * @param {{ mirror?: PublicationTreeMirror }} [options]
 * @returns {Promise<Map<string, string>>}
 */
export async function releaseBlobRefs(session, release, { mirror } = {}) {
  const root = CAS_REF.exec(release?.treeRoot ?? '')?.[1];
  if (!root) return new Map();
  const { ContentAddressedStore, MemoryBytesStore, decodeTreeNode } = await import('@chronolog/peer-session/kernel');
  let payload = (await Promise.resolve(session?.cas?.get?.(root, 'public')).catch(() => null))?.bytes ?? null;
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

/** @param {PublicationFileDescriptor} file @param {unknown} bytes */
async function verifyAsset(file, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.size || !(await matchesHash(bytes, file.hash))) {
    throw Object.assign(new Error(`Publication asset verification failed for ${file.path ?? file.hash}`), {
      code: 'PUBLICATION_ASSET_INVALID',
    });
  }
}

/** @param {string} value */
function decodeBase64(value) {
  if (typeof value !== 'string') throw new TypeError('Expected base64 string');
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(value, 'base64'));
  const binary = atob(value);
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

/** @param {unknown} value */
function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return decodeBase64(value);
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or base64 string');
}

/** @param {PublicationFileDescriptor} file */
function checkFile(file) {
  if (!file || typeof file !== 'object' || typeof file.hash !== 'string' || !HEX_SHA256.test(file.hash) ||
      !Number.isSafeInteger(file.size) || file.size < 0) {
    throw Object.assign(new Error('Invalid publication file descriptor'), { code: 'PUBLICATION_FILE_INVALID' });
  }
}

/**
 * Run `fn` over `items` with at most `concurrency` in flight, preserving order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Retain verified publication asset blobs as the page log's content (`session.content.put` +
 * `pin`), so historical versions stay recoverable if the host later prunes them.
 * @param {BlobCapableSession | null | undefined} session
 * @param {readonly { readonly hash: string, readonly bytes: Uint8Array | ArrayBuffer | string, readonly type?: string }[]} assets
 * @param {{ pin?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<RetainPublicationBlobsResult>}
 */
export async function retainPublicationBlobs(session, assets, { pin = true, signal } = {}) {
  const content = session?.content;
  if (typeof content?.put !== 'function') {
    return { supported: false, retained: 0, skipped: Array.isArray(assets) ? assets.length : 0 };
  }
  const put = content.put.bind(content);
  const pinContent = typeof content.pin === 'function' ? content.pin.bind(content) : null;
  const seen = new Set();
  const valid = [];
  let skipped = 0;
  for (const asset of assets ?? []) {
    signal?.throwIfAborted();
    if (!asset || typeof asset.hash !== 'string' || !HEX_SHA256.test(asset.hash) || seen.has(asset.hash)) {
      skipped++;
      continue;
    }
    seen.add(asset.hash);
    valid.push(asset);
  }
  await mapBounded(valid, 6, async asset => {
    signal?.throwIfAborted();
    const bytes = toBytes(asset.bytes);
    if (!(await matchesHash(bytes, asset.hash))) {
      throw Object.assign(new Error(`Publication asset hash mismatch for ${asset.hash}`), { code: 'PUBLICATION_HASH_MISMATCH' });
    }
    const info = await put(bytes, {
      visibility: 'public',
      ...(typeof asset.type === 'string' && asset.type.length > 0 ? { mediaType: asset.type } : {}),
      ...(signal === undefined ? {} : { signal }),
    });
    if (pin && pinContent) {
      await pinContent(info).catch(() => {});
    }
  });
  return { supported: true, retained: valid.length, skipped };
}

/**
 * @param {RecoverPublicationAssetOptions['fetchHost']} fetchHost
 * @param {PublicationFileDescriptor} file @param {AbortSignal} [signal]
 */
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
 * on 404/miss fall back to the page log's content by the file's CAS blob ref (`blob`, from the
 * release's treeRoot: `releaseBlobRefs`). Every byte returned is verified against the file's
 * SHA-256 `hash`.
 * @param {BlobCapableSession | null | undefined} session
 * @param {PublicationFileDescriptor} file
 * @param {RecoverPublicationAssetOptions} [options]
 * @returns {Promise<RecoveredPublicationAsset | null>}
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
  const mediaType = typeof file.type === 'string' && file.type.length > 0 ? file.type : 'application/octet-stream';
  const peerBytes = await session.content.get({ profile: 'chronolog-blob-v2', visibility: 'public', hash: blobHash, bytes: file.size, mediaType }, {
    expectedBytes: file.size,
    cache,
    ...(signal === undefined ? {} : { signal }),
  });
  if (peerBytes === null) return null;
  await verifyAsset(file, peerBytes);
  return { source: 'peer', bytes: peerBytes };
}

/**
 * Recover every file of a release (`{ files, treeRoot }`), trying the host first and falling
 * back to the page log's content (addressed through `treeRoot`; pass the host's CAS `mirror`
 * when the tree node is not local) for files the host has pruned.
 * @param {BlobCapableSession | null | undefined} session
 * @param {PublicationReleaseLike} release
 * @param {Omit<RecoverPublicationAssetOptions, 'blob'> & { readonly mirror?: PublicationTreeMirror }} [options]
 * @returns {Promise<RecoverPublicationResult>}
 */
export async function recoverPublication(session, release, options = {}) {
  const manifestFiles = release?.files;
  if (!Array.isArray(manifestFiles)) {
    throw Object.assign(new Error('Expected a release with files'), { code: 'PUBLICATION_INVALID' });
  }
  const blobs = await releaseBlobRefs(session, release, options);
  const uniqueByHash = new Map();
  for (const file of manifestFiles) {
    checkFile(file);
    if (!uniqueByHash.has(file.hash)) uniqueByHash.set(file.hash, file);
  }

  /** @type {Map<string, RecoveredPublicationAsset>} */
  const recoveredByHash = new Map();
  /** @type {PublicationFileDescriptor[]} */
  const missing = [];
  let fromHost = 0, fromPeers = 0;

  const uniqueEntries = [...uniqueByHash.entries()];
  const fetched = await mapBounded(uniqueEntries, 6, async ([hash, file]) => {
    options.signal?.throwIfAborted();
    return { hash, file, found: await recoverPublicationAsset(session, file, { ...options, blob: blobs.get(file.path) }) };
  });
  for (const { hash, file, found } of fetched) {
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

/** @param {unknown} value @param {Map<string, PinnableContentRef>} out */
function collectContentRefs(value, out, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectContentRefs(item, out, depth + 1);
    return;
  }
  const { profile, id, hash } = /** @type {{ readonly profile?: unknown, readonly id?: unknown, readonly hash?: unknown }} */ (value);
  if (profile === 'authored-content-v1' && typeof id === 'string' && HEX_SHA256.test(id)) {
    out.set(`priv:${id}`, /** @type {PinnableContentRef} */ (value));
    return;
  }
  if (profile === 'chronolog-blob-v2' && typeof hash === 'string' && HEX_SHA256.test(hash)) {
    out.set(`pub:${hash}`, /** @type {PinnableContentRef} */ (value));
    return;
  }
  for (const v of Object.values(value)) collectContentRefs(v, out, depth + 1);
}

/**
 * Proactively fetch and pin `session.content` references held in materialized application
 * topics (e.g. inside `tendril agent run`), so mobile or offline uploads remain recoverable
 * from the user's always-on agent after the uploader goes offline.
 *
 * Each scan reads one captured view of the page log (`session.readView()`); a change rescans
 * only the topics it names, and coming back online retries references the log service could not
 * supply. Pins are bounded: a reference that leaves every topic is unpinned, and when pinned bytes
 * exceed `maxBytes` the oldest pins are released (and `pruneCache` evicts them where the content
 * store offers it). Each scan fetches at most `maxRefsPerScan` new references and schedules a
 * follow-up scan for the rest.
 * @param {BlobCapableSession | null | undefined} session
 * @param {{ maxBytes?: number, maxRefsPerScan?: number, signal?: AbortSignal }} [options]
 * @returns {Readonly<{ scanNow(): Promise<{ readonly pinned: number, readonly unpinned: number }>, close(): void }>}
 */
export function attachAgentContentPinner(session, {
  maxBytes = 128 * 1024 * 1024,
  maxRefsPerScan = 32,
  signal,
} = {}) {
  if (!session || typeof session.content?.get !== 'function' || typeof session.content?.pin !== 'function' || typeof session.readView !== 'function') {
    return Object.freeze({ scanNow: async () => ({ pinned: 0, unpinned: 0 }), close() {} });
  }
  const content = /** @type {Pick<Required<NonNullable<BlobCapableSession['content']>>, 'get' | 'pin'> & NonNullable<BlobCapableSession['content']>} */ (session.content);
  /** @type {Map<string, Map<string, PinnableContentRef>>} */
  const refsByTopic = new Map(); // topic -> Map<key, ref>
  /** @type {Map<string, { ref: PinnableContentRef, bytes: number }>} */
  const pinned = new Map(); // key -> { ref, bytes }, insertion order = pin age
  /** @type {Set<string>} */
  const unavailable = new Set(); // keys the log service could not supply; retried when back online
  /** @type {Set<string>} */
  const evicted = new Set(); // keys released over budget; never re-pinned while referenced
  let pinnedBytes = 0;
  /** @type {Set<string> | null} */
  let dirty = null; // null = every application topic
  /** @typedef {{ readonly pinned: number, readonly unpinned: number }} ScanResult */
  /** @type {Promise<ScanResult> | null} */
  let inFlight = null;
  let queued = false;
  let closed = false;

  const referenced = (/** @type {string} */ key) => { for (const refs of refsByTopic.values()) if (refs.has(key)) return true; return false; };
  const unpin = async (/** @type {string} */ key) => {
    const entry = pinned.get(key);
    if (!entry) return;
    pinned.delete(key);
    pinnedBytes -= entry.bytes;
    if (typeof content.unpin === 'function') await content.unpin(entry.ref).catch(() => {});
  };

  const scan = async () => {
    let pinnedCount = 0, unpinnedCount = 0, remaining = false;
    const view = await /** @type {Required<BlobCapableSession>} */ (session).readView();
    try {
      const topics = dirty === null ? [...view.topics] : [...dirty].filter(name => view.topics.includes(name));
      if (dirty === null) for (const name of [...refsByTopic.keys()]) if (!topics.includes(name)) refsByTopic.delete(name);
      dirty = new Set();
      for (const name of topics) {
        const refs = new Map();
        collectContentRefs(view.topic(name), refs);
        if (refs.size > 0) refsByTopic.set(name, refs); else refsByTopic.delete(name);
      }
    } finally { await view.release(); }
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
        const bytes = await content.get(ref, { cache: true, ...(signal ? { signal } : {}) }).catch(() => null);
        if (bytes === null) { unavailable.add(key); continue; }
        await content.pin(ref).catch(() => {});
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
      const rawStore = /** @type {unknown} */ (content.store);
      const store = /** @type {typeof content.store} */ (typeof rawStore === 'function' ? await rawStore.call(content) : rawStore);
      await store?.pruneCache({ maxBytes }).catch(() => {});
    }
    if (remaining) queued = true;
    return { pinned: pinnedCount, unpinned: unpinnedCount };
  };

  // A scan requested while one runs resolves after one follow-up scan that starts
  // later, so its caller always observes state at least as new as its request.
  const idle = { pinned: 0, unpinned: 0 };
  let /** @type {Promise<ScanResult> | null} */ followUp = null;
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
    if (!Array.isArray(changed)) dirty = null;
    else if (dirty !== null) for (const name of changed) dirty.add(name);
    void scanNow();
  }) : () => {};
  let online = session.status?.online === true;
  const offPeer = typeof session.onStatus === 'function' ? session.onStatus(status => {
    const now = status?.online === true;
    if (now && !online) { unavailable.clear(); void scanNow(); }
    online = now;
  }) : () => {};
  void scanNow();

  const close = () => { closed = true; offChange(); offPeer(); };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ scanNow, close });
}
