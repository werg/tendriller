// Historical publication blob retention and recovery from the page log's content.
// When the host prunes older publication versions to save storage, the release
// records remain verifiable and the page log's content (this device's store, else the
// log service) still serves a retained blob's exact SHA-256 verified bytes.

import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { CasMirrorClient } from '@chronolog/peer-session/mirror';
import type { PublicationFile } from './publication.ts';

/** One file of a release, named by the SHA-256 of its bytes. */
export type PublicationFileDescriptor = PublicationFile;

/** A release record: files named by SHA-256, `treeRoot` naming their CAS blobs. */
export interface PublicationReleaseLike {
  readonly opId?: string;
  readonly files: readonly PublicationFileDescriptor[];
  readonly treeRoot?: string;
}

/** The host's CAS mirror (`createCasMirrorClient` from `@chronolog/peer-session/mirror`). */
export type PublicationTreeMirror = Pick<CasMirrorClient, 'fetchNode'>;

type Content = LogApplicationSession['content'];
type ContentStore = Awaited<ReturnType<Content['store']>>;

/** What retention and recovery use of a page log's session: whichever of its parts it has. */
export interface BlobCapableSession {
  readonly content?: Partial<Pick<Content, 'put' | 'get' | 'pin' | 'unpin'> & { readonly store: Pick<ContentStore, 'pruneCache'> | (() => Promise<Pick<ContentStore, 'pruneCache'>>) }>;
  /** The page log's CAS (`LogApplicationSession.cas`): where a release's tree node is read. */
  readonly cas?: { get(hash: string, partition?: 'public'): Promise<{ readonly bytes: Uint8Array } | null> };
  /** One captured view of the page log, released after each scan. */
  readView?(): Promise<{ readonly topics: readonly string[]; topic(name: string): unknown; release(): void | Promise<void> }>;
  onChange?(listener: (change: { readonly changedTopics?: readonly string[] }) => void): () => void;
  readonly status?: { readonly online?: boolean };
  onStatus?(listener: (status: { readonly online?: boolean }) => void): () => void;
}

export interface RetainPublicationBlobsResult {
  readonly supported: boolean;
  readonly retained: number;
  readonly skipped: number;
}

export interface RecoverPublicationAssetOptions {
  readonly fetchHost?: (file: PublicationFileDescriptor, options: { readonly signal?: AbortSignal }) => Promise<Response | Uint8Array | ArrayBuffer | string | null | undefined>;
  readonly cache?: boolean;
  readonly seedFromHost?: boolean;
  readonly signal?: AbortSignal;
  /** The file's CAS blob ref (from the release treeRoot): without it, no peer recovery. */
  readonly blob?: string;
}

export interface RecoveredPublicationAsset {
  readonly source: 'host' | 'peer';
  readonly bytes: Uint8Array;
}

export type RecoveredPublicationFile = PublicationFileDescriptor & RecoveredPublicationAsset;

export interface RecoverPublicationResult {
  readonly complete: boolean;
  readonly assets: ReadonlyMap<string, Uint8Array>;
  readonly files: readonly RecoveredPublicationFile[];
  readonly missing: readonly PublicationFileDescriptor[];
  readonly fromHost: number;
  readonly fromPeers: number;
}

/** A content reference held in a topic's state: private authored content, or a public blob. */
export type PinnableContentRef = Parameters<Content['pin']>[0];


interface ScanResult {
  readonly pinned: number;
  readonly unpinned: number;
}

const HEX_SHA256 = /^[0-9a-f]{64}$/u;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += (digest[i] ?? 0).toString(16).padStart(2, '0');
  return hex;
}

// A file's `hash` is the SHA-256 of its bytes (`@tendriller/core/publication`).
const matchesHash = async (bytes: Uint8Array, expectedHash: string): Promise<boolean> => (await sha256Hex(bytes)) === expectedHash;

const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u;

/**
 * Each path's CAS blob ref in a release (`{ files, treeRoot }`): what the page log's content
 * addresses its bytes by. The tree node comes from the session's CAS (`session.cas`), else from
 * `mirror` (a `@chronolog/peer-session/mirror` client of the host's CAS mirror). Empty when unknown.
 */
export async function releaseBlobRefs(
  session: BlobCapableSession | null | undefined,
  release: PublicationReleaseLike,
  { mirror }: { mirror?: PublicationTreeMirror } = {},
): Promise<Map<string, string>> {
  const root = CAS_REF.exec(release?.treeRoot ?? '')?.[1];
  if (!root) return new Map();
  const { ContentAddressedStore, MemoryBytesStore, decodeTreeNode } = await import('@chronolog/peer-session/kernel');
  let payload: Uint8Array | null = (await Promise.resolve(session?.cas?.get?.(root, 'public')).catch(() => null))?.bytes ?? null;
  if (!payload && typeof mirror?.fetchNode === 'function') {
    const node = await mirror.fetchNode(root).catch(() => null);
    if (node) {
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
      await cas.putRaw(root, node.bytes, 'public'); // verified against `root`
      payload = (await cas.get(root, 'public'))?.bytes ?? null;
    }
  }
  if (!payload) return new Map();
  try {
    return new Map(Object.entries(decodeTreeNode(payload).entries).filter(([, ref]) => CAS_REF.test(ref)));
  } catch {
    return new Map();
  }
}

async function verifyAsset(file: PublicationFileDescriptor, bytes: unknown): Promise<void> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.size || !(await matchesHash(bytes, file.hash))) {
    throw Object.assign(new Error(`Publication asset verification failed for ${file.path ?? file.hash}`), {
      code: 'PUBLICATION_ASSET_INVALID',
    });
  }
}

function decodeBase64(value: string): Uint8Array {
  if (typeof value !== 'string') throw new TypeError('Expected base64 string');
  if (typeof Buffer === 'function') return new Uint8Array(Buffer.from(value, 'base64'));
  const binary = atob(value);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return decodeBase64(value);
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or base64 string');
}

function checkFile(file: PublicationFileDescriptor): void {
  if (
    !file ||
    typeof file !== 'object' ||
    typeof file.hash !== 'string' ||
    !HEX_SHA256.test(file.hash) ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0
  ) {
    throw Object.assign(new Error('Invalid publication file descriptor'), { code: 'PUBLICATION_FILE_INVALID' });
  }
}

/** Run `fn` over `items` with at most `concurrency` in flight, preserving order. */
async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Retain verified publication asset blobs as the page log's content (`session.content.put` +
 * `pin`), so historical versions stay recoverable if the host later prunes them.
 */
export async function retainPublicationBlobs(
  session: BlobCapableSession | null | undefined,
  assets: readonly { readonly hash: string; readonly bytes: Uint8Array | ArrayBuffer | string; readonly type?: string }[],
  { pin = true, signal }: { pin?: boolean; signal?: AbortSignal } = {},
): Promise<RetainPublicationBlobsResult> {
  const content = session?.content;
  if (typeof content?.put !== 'function') {
    return { supported: false, retained: 0, skipped: Array.isArray(assets) ? assets.length : 0 };
  }
  const put = content.put.bind(content);
  const pinContent = typeof content.pin === 'function' ? content.pin.bind(content) : null;
  const seen = new Set<string>();
  const valid: { readonly hash: string; readonly bytes: Uint8Array | ArrayBuffer | string; readonly type?: string }[] = [];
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

async function resolveHostBytes(
  fetchHost: RecoverPublicationAssetOptions['fetchHost'],
  file: PublicationFileDescriptor,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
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
 */
export async function recoverPublicationAsset(
  session: BlobCapableSession | null | undefined,
  file: PublicationFileDescriptor,
  options: RecoverPublicationAssetOptions = {},
): Promise<RecoveredPublicationAsset | null> {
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
  const peerBytes = await session.content.get(
    { profile: 'chronolog-blob-v2', visibility: 'public', hash: blobHash, bytes: file.size, mediaType },
    {
      expectedBytes: file.size,
      cache,
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (peerBytes === null) return null;
  await verifyAsset(file, peerBytes);
  return { source: 'peer', bytes: peerBytes };
}

/**
 * Recover every file of a release (`{ files, treeRoot }`), trying the host first and falling
 * back to the page log's content (addressed through `treeRoot`; pass the host's CAS `mirror`
 * when the tree node is not local) for files the host has pruned.
 */
export async function recoverPublication(
  session: BlobCapableSession | null | undefined,
  release: PublicationReleaseLike,
  options: Omit<RecoverPublicationAssetOptions, 'blob'> & { readonly mirror?: PublicationTreeMirror } = {},
): Promise<RecoverPublicationResult> {
  const manifestFiles = release?.files;
  if (!Array.isArray(manifestFiles)) {
    throw Object.assign(new Error('Expected a release with files'), { code: 'PUBLICATION_INVALID' });
  }
  const blobs = await releaseBlobRefs(session, release, options);
  const uniqueByHash = new Map<string, PublicationFileDescriptor>();
  for (const file of manifestFiles) {
    checkFile(file);
    if (!uniqueByHash.has(file.hash)) uniqueByHash.set(file.hash, file);
  }

  const recoveredByHash = new Map<string, RecoveredPublicationAsset>();
  const missing: PublicationFileDescriptor[] = [];
  let fromHost = 0;
  let fromPeers = 0;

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

  const assets = new Map<string, Uint8Array>();
  for (const [hash, entry] of recoveredByHash) assets.set(hash, entry.bytes);

  const files: RecoveredPublicationFile[] = [];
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

function collectContentRefs(value: unknown, out: Map<string, PinnableContentRef>, depth = 0): void {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectContentRefs(item, out, depth + 1);
    return;
  }
  const { profile, id, hash } = value as { readonly profile?: unknown; readonly id?: unknown; readonly hash?: unknown };
  if (profile === 'authored-content-v1' && typeof id === 'string' && HEX_SHA256.test(id)) {
    out.set(`priv:${id}`, value as PinnableContentRef);
    return;
  }
  if (profile === 'chronolog-blob-v2' && typeof hash === 'string' && HEX_SHA256.test(hash)) {
    out.set(`pub:${hash}`, value as PinnableContentRef);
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
 */
export function attachAgentContentPinner(
  session: BlobCapableSession | null | undefined,
  {
    maxBytes = 128 * 1024 * 1024,
    maxRefsPerScan = 32,
    signal,
  }: { maxBytes?: number; maxRefsPerScan?: number; signal?: AbortSignal } = {},
): Readonly<{ scanNow(): Promise<ScanResult>; close(): void }> {
  if (
    !session ||
    typeof session.content?.get !== 'function' ||
    typeof session.content?.pin !== 'function' ||
    typeof session.readView !== 'function'
  ) {
    return Object.freeze({ scanNow: async () => ({ pinned: 0, unpinned: 0 }), close() {} });
  }
  const content = session.content as Pick<Required<NonNullable<BlobCapableSession['content']>>, 'get' | 'pin'> &
    NonNullable<BlobCapableSession['content']>;
  const sessionWithView = session as BlobCapableSession & Required<Pick<BlobCapableSession, 'readView'>>;
  const refsByTopic = new Map<string, Map<string, PinnableContentRef>>(); // topic -> Map<key, ref>
  const pinned = new Map<string, { ref: PinnableContentRef; bytes: number }>(); // key -> { ref, bytes }, insertion order = pin age
  const unavailable = new Set<string>(); // keys the log service could not supply; retried when back online
  const evicted = new Set<string>(); // keys released over budget; never re-pinned while referenced
  let pinnedBytes = 0;
  let dirty: Set<string> | null = null; // null = every application topic
  let inFlight: Promise<ScanResult> | null = null;
  let queued = false;
  let closed = false;

  const referenced = (key: string): boolean => {
    for (const refs of refsByTopic.values()) if (refs.has(key)) return true;
    return false;
  };
  const unpin = async (key: string): Promise<void> => {
    const entry = pinned.get(key);
    if (!entry) return;
    pinned.delete(key);
    pinnedBytes -= entry.bytes;
    if (typeof content.unpin === 'function') await content.unpin(entry.ref).catch(() => {});
  };

  const scan = async (): Promise<ScanResult> => {
    let pinnedCount = 0;
    let unpinnedCount = 0;
    let remaining = false;
    const view = await sessionWithView.readView();
    try {
      const topics = dirty === null ? [...view.topics] : [...dirty].filter((name) => view.topics.includes(name));
      if (dirty === null) for (const name of [...refsByTopic.keys()]) if (!topics.includes(name)) refsByTopic.delete(name);
      dirty = new Set();
      for (const name of topics) {
        const refs = new Map<string, PinnableContentRef>();
        collectContentRefs(view.topic(name), refs);
        if (refs.size > 0) refsByTopic.set(name, refs);
        else refsByTopic.delete(name);
      }
    } finally {
      await view.release();
    }
    for (const key of [...pinned.keys()]) {
      if (!referenced(key)) {
        await unpin(key);
        unpinnedCount++;
      }
    }
    for (const key of [...evicted]) if (!referenced(key)) evicted.delete(key);
    let processed = 0;
    outer: for (const refs of refsByTopic.values()) {
      for (const [key, ref] of refs) {
        if (closed || signal?.aborted) break outer;
        if (pinned.has(key) || unavailable.has(key) || evicted.has(key)) continue;
        if (processed >= maxRefsPerScan) {
          remaining = true;
          break outer;
        }
        processed++;
        const bytes = await content.get(ref, { cache: true, ...(signal ? { signal } : {}) }).catch(() => null);
        if (bytes === null) {
          unavailable.add(key);
          continue;
        }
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
      const rawStore = content.store;
      const store = typeof rawStore === 'function' ? await rawStore.call(content) : rawStore;
      await store?.pruneCache({ maxBytes }).catch(() => {});
    }
    if (remaining) queued = true;
    return { pinned: pinnedCount, unpinned: unpinnedCount };
  };

  // A scan requested while one runs resolves after one follow-up scan that starts
  // later, so its caller always observes state at least as new as its request.
  const idle: ScanResult = { pinned: 0, unpinned: 0 };
  let followUp: Promise<ScanResult> | null = null;
  const run = (): Promise<ScanResult> => {
    inFlight = scan().catch(() => idle).finally(() => {
      inFlight = null;
      if (queued && !closed && !signal?.aborted) {
        queued = false;
        void scanNow();
      }
    });
    return inFlight;
  };
  const scanNow = (): Promise<ScanResult> => {
    if (closed || signal?.aborted) return Promise.resolve(idle);
    if (!inFlight) return run();
    followUp ??= inFlight.then(() => {
      followUp = null;
      if (closed || signal?.aborted) return idle;
      return inFlight ?? run();
    });
    return followUp;
  };

  const offChange = typeof session.onChange === 'function'
    ? session.onChange((change) => {
        const changed = change?.changedTopics;
        if (!Array.isArray(changed)) dirty = null;
        else if (dirty !== null) for (const name of changed) dirty.add(name);
        void scanNow();
      })
    : () => {};
  let online = session.status?.online === true;
  const offPeer = typeof session.onStatus === 'function'
    ? session.onStatus((status) => {
        const now = status?.online === true;
        if (now && !online) {
          unavailable.clear();
          void scanNow();
        }
        online = now;
      })
    : () => {};
  void scanNow();

  const close = (): void => {
    closed = true;
    offChange();
    offPeer();
  };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ scanNow, close });
}
