import { normalizeReleaseChannelSource } from './release-channel.ts';
import type { ReleaseChannelSource } from './release-channel.ts';
import type { BytesStore } from '@chronolog/peer-session';
import type { OpenLogApplicationOptions } from '@chronolog/peer-session/log-service';

export { normalizeReleaseChannelSource } from './release-channel.ts';
export type { ReleaseChannelSource } from './release-channel.ts';

export interface ReleaseChannelReadOptions {
  readonly fetcher?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly store?: BytesStore;
  readonly sandbox?: OpenLogApplicationOptions['sandbox'];
  readonly now?: () => number;
}

/** A parsed release channel entry from `chronolog/release-channel`. */
export interface ReleaseChannelEntry {
  readonly key?: string;
  readonly version?: string;
  readonly seq?: number;
  readonly commitSha?: string;
  readonly publishedAtMs?: number;
  readonly security?: string;
  readonly revoked?: boolean;
  readonly reason?: string;
  readonly pkgRef?: string;
  readonly treeRoot?: string;
  readonly ref?: string;
  readonly sha256?: string;
  readonly urls?: readonly string[];
  readonly [k: string]: unknown;
}

export interface ReleaseChannelCut {
  readonly logId: string;
  readonly domain: string;
  readonly viewName: string;
  readonly cutTimeMs: number;
  readonly viewRoot: string;
  readonly auth: { readonly kind: 'quorum' | 'notary' | 'any'; readonly authoritySeq?: number };
}

export interface ChannelCutSnapshot {
  readonly cut: ReleaseChannelCut | null;
  readonly entries: ReadonlyMap<string, Uint8Array>;
  readonly ranges: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>;
  readonly staleChannel: boolean;
  readonly lastError: string | null;
}

const KEY = /^(?:\*|[a-z0-9][a-z0-9._:/-]{0,127}\*?)$/u;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const error = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/** Parse a UTF-8 JSON-encoded release channel entry. */
export function parseReleaseChannelEntry(raw: Uint8Array | ReleaseChannelEntry | null | undefined): ReleaseChannelEntry | null {
  if (!raw) return null;
  let value: unknown;
  if (raw instanceof Uint8Array) {
    try { value = JSON.parse(textDecoder.decode(raw)); } catch { return null; }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    value = raw;
  } else {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.version !== 'string' || !entry.version) return null;
  if (typeof entry.seq !== 'number' || !Number.isSafeInteger(entry.seq) || entry.seq < 1) return null;
  if (typeof entry.publishedAtMs !== 'number' || !Number.isFinite(entry.publishedAtMs)) return null;
  return entry as ReleaseChannelEntry;
}

export async function connectReleaseChannel(
  source: ReleaseChannelSource,
  { fetcher = globalThis.fetch, signal }: Pick<ReleaseChannelReadOptions, 'fetcher' | 'signal'> = {},
) {
  const { connectLogService } = await import('@chronolog/peer-session/log-service');
  return connectLogService(source.logUrl, {
    fetch: async (input, init = {}) => {
      const response = await fetcher(input, {
        ...init,
        signal: signal && init.signal ? AbortSignal.any([signal, init.signal]) : (signal ?? init.signal),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual',
      });
      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel();
        throw new TypeError('Release channel request redirected.');
      }
      return response;
    },
    signals: false,
  });
}

const matchesKey = (key: string, patterns: readonly string[]): boolean =>
  patterns.some(p => (p.endsWith('*') ? key.startsWith(p.slice(0, -1)) : key === p));

/**
 * Read verified release entries from a Chronolog 0.4.0 release-channel log (`chronolog/release-channel`).
 */
export async function readVerifiedReleaseChannel(
  source: ReleaseChannelSource,
  { keys, fetcher = globalThis.fetch, signal, store, sandbox, now }: ReleaseChannelReadOptions & { readonly keys?: readonly string[] } = {},
): Promise<ChannelCutSnapshot & { readonly cut: NonNullable<ChannelCutSnapshot['cut']> }> {
  const pin = normalizeReleaseChannelSource(source);
  if (!pin) throw error('RELEASE_CHANNEL_REQUIRED', 'Configure a trusted release channel before requesting a cut.');
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every(key => typeof key === 'string' && KEY.test(key))) {
    throw error('RELEASE_CHANNEL_KEYS_INVALID', 'Select one or more exact release keys or prefixes.');
  }
  const [{ LogApplicationSession, MemoryBytesStore, createLogIdentity }, host] = await Promise.all([
    import('@chronolog/peer-session/log-service'),
    connectReleaseChannel(pin, { fetcher, signal }),
  ]);
  const cutKey = `tendriller/release-channel-cut/${pin.logId}/${pin.viewName}`;
  const persisted = store
    ? await store.get(cutKey).then(b => (b ? (JSON.parse(textDecoder.decode(b)) as { cutTimeMs?: unknown } | null) : null)).catch(() => null)
    : null;
  const genesis = await host.genesisOf(pin.logId).catch(cause => {
    if (signal?.aborted) throw cause;
    throw Object.assign(error('RELEASE_CHANNEL_UNAVAILABLE', cause instanceof Error ? cause.message : 'Release channel is unavailable.'), { cause });
  });
  signal?.throwIfAborted();
  if (!genesis || genesis.logId !== pin.logId) {
    throw error('RELEASE_CHANNEL_UNAVAILABLE', 'Release channel genesis does not match pinned log ID.');
  }
  const app = await LogApplicationSession.open({
    genesis,
    identity: createLogIdentity(),
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    ...(sandbox ? { sandbox } : {}),
    ...(now ? { now } : {}),
  });
  try {
    await app.sync();
    await app.caughtUp();
    signal?.throwIfAborted();
    const res = (await app.query('releases', { kind: 'stream', stream: pin.viewName })) as {
      readonly entries?: readonly (readonly [string, unknown])[];
    } | null;
    const entries = new Map<string, Uint8Array>();
    const ranges = new Map<string, Map<string, Uint8Array>>();
    for (const pattern of keys) {
      if (pattern.endsWith('*')) ranges.set(pattern.slice(0, -1), new Map());
    }
    for (const [k, v] of res?.entries ?? []) {
      if (typeof k !== 'string' || !matchesKey(k, keys)) continue;
      const encoded = textEncoder.encode(JSON.stringify(v));
      entries.set(k, encoded);
      for (const [prefix, bucket] of ranges) {
        if (k.startsWith(prefix)) bucket.set(k, encoded);
      }
    }
    const finality = app.session.finality(pin.domain);
    const cutTimeMs = finality.finalThroughMs ?? Date.now();
    if (persisted && typeof persisted.cutTimeMs === 'number' && cutTimeMs < persisted.cutTimeMs) {
      throw error('RELEASE_CHANNEL_ROLLBACK', `Release channel cut (${cutTimeMs}) is older than the previously verified cut (${persisted.cutTimeMs}).`);
    }
    if (store && typeof cutTimeMs === 'number') {
      await store.put(cutKey, textEncoder.encode(JSON.stringify({ cutTimeMs }))).catch(() => {});
    }
    const staleChannel = typeof pin.expectedCadenceMs === 'number' && pin.expectedCadenceMs > 0
      && finality.finalThroughMs !== null && Date.now() - finality.finalThroughMs > pin.expectedCadenceMs;
    const viewRoot = String(cutTimeMs);
    const cut: ReleaseChannelCut = {
      logId: pin.logId,
      domain: pin.domain,
      viewName: pin.viewName,
      cutTimeMs,
      viewRoot,
      auth: { kind: String(pin.authPolicy) === 'notary' ? 'notary' : 'quorum' },
    };
    return { cut, entries, ranges, staleChannel, lastError: null };
  } finally {
    await app.close().catch(() => {});
  }
}

export async function readVerifiedReleaseEntry(
  source: ReleaseChannelSource,
  { key, ...options }: ReleaseChannelReadOptions & { readonly key?: string } = {},
): Promise<{ readonly entry: ReleaseChannelEntry; readonly cut: ReleaseChannelCut }> {
  if (typeof key !== 'string' || key.endsWith('*')) throw error('RELEASE_CHANNEL_KEYS_INVALID', 'Select an exact release key.');
  const snapshot = await readVerifiedReleaseChannel(source, { ...options, keys: [key] });
  if (snapshot.lastError) throw error('RELEASE_CHANNEL_UNAVAILABLE', snapshot.lastError);
  if (snapshot.staleChannel) throw error('RELEASE_CHANNEL_STALE', 'The last verified cut is older than the configured publication cadence.');
  const bytes = snapshot.entries.get(key);
  if (!bytes) throw error('RELEASE_ENTRY_MISSING', `The verified cut has no entry for ${key}.`);
  const entry = parseReleaseChannelEntry(bytes);
  if (!entry) throw error('RELEASE_ENTRY_INVALID', `The verified entry for ${key} is malformed.`);
  return { entry, cut: snapshot.cut };
}

const CAS_REF_RE = /^cas:sha256-([0-9a-f]{64})$/u;
const MAX_RELEASE_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_RELEASE_CONTENT_NODES = 1024;

/**
 * Fetch and hash-verify a public blob DAG (such as `platform-manifest.json`) stored in a
 * Chronolog release log's CAS (`getContent`).
 */
export async function readVerifiedReleaseContent(
  source: ReleaseChannelSource,
  ref: string,
  { fetcher = globalThis.fetch, signal, maxBytes = MAX_RELEASE_CONTENT_BYTES }: Pick<ReleaseChannelReadOptions, 'fetcher' | 'signal'> & { readonly maxBytes?: number } = {},
): Promise<Uint8Array> {
  const pin = normalizeReleaseChannelSource(source);
  if (!pin) throw error('RELEASE_CHANNEL_REQUIRED', 'Configure a trusted release channel before fetching release content.');
  const match = CAS_REF_RE.exec(String(ref ?? ''));
  const rootHash = match?.[1];
  if (!rootHash) throw error('RELEASE_CONTENT_REF_INVALID', 'Release content requires a cas:sha256-<hex> reference.');
  const [{ ContentAddressedStore, MemoryBytesStore, readBlobDag }, { publicNames }, host] = await Promise.all([
    import('@chronolog/peer-session/kernel'),
    import('@chronolog/peer-session'),
    connectReleaseChannel(pin, { fetcher, signal }),
  ]);
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const seen = new Set<string>();
  const queue = new Set<string>([rootHash]);
  let totalBytes = 0;
  let totalNodes = 0;
  while (queue.size) {
    signal?.throwIfAborted();
    if (totalNodes + queue.size > MAX_RELEASE_CONTENT_NODES) {
      throw error('RELEASE_CONTENT_TOO_LARGE', 'Release content DAG exceeds the node budget.');
    }
    const hashes = [...queue].slice(0, 64);
    const wanted = new Set(hashes);
    const { nodes } = await host.getContent(pin.logId, publicNames(hashes)).catch(cause => {
      if (signal?.aborted) throw cause;
      throw Object.assign(error('RELEASE_CONTENT_UNAVAILABLE', cause instanceof Error ? cause.message : 'Release content is unavailable.'), { cause });
    });
    const accepted = nodes
      .filter(node => node.partition === 'public' && wanted.delete(node.hash))
      .map(node => ({ hash: node.hash, bytes: node.encoded, partition: 'public' as const }));
    if (!accepted.length) throw error('RELEASE_CONTENT_MISSING', `Release log does not hold public content ${ref}.`);
    totalNodes += accepted.length;
    totalBytes += accepted.reduce((n, node) => n + node.bytes.byteLength, 0);
    if (totalBytes > maxBytes) throw error('RELEASE_CONTENT_TOO_LARGE', 'Release content exceeds the byte budget.');
    try {
      await cas.putManyVerified(accepted);
    } catch (cause) {
      throw Object.assign(error('RELEASE_CONTENT_MISMATCH', 'Release content failed CAS hash verification.'), { cause });
    }
    for (const { hash } of accepted) {
      queue.delete(hash);
      seen.add(hash);
      const stored = await cas.get(hash, 'public');
      for (const link of stored?.links ?? []) {
        if (!seen.has(link)) queue.add(link);
      }
    }
  }
  const bytes = await readBlobDag(cas, rootHash, 'public', { maxBytes });
  if (!bytes) throw error('RELEASE_CONTENT_MISSING', `Release content ${ref} could not be decoded.`);
  return bytes;
}
