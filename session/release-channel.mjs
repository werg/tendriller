import { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';
export { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';

/** @typedef {import('../contract/release-channel.mjs').ReleaseChannelSource} ReleaseChannelSource */
/** @typedef {{ readonly fetcher?: typeof fetch, readonly signal?: AbortSignal, readonly store?: import('@chronolog/peer-session').BytesStore }} ReleaseChannelReadOptions */
/**
 * A parsed release channel entry from `chronolog/release-channel`.
 * @typedef {{
 *   readonly key?: string,
 *   readonly version?: string,
 *   readonly seq?: number,
 *   readonly commitSha?: string,
 *   readonly publishedAtMs?: number,
 *   readonly security?: string,
 *   readonly revoked?: boolean,
 *   readonly reason?: string,
 *   readonly pkgRef?: string,
 *   readonly treeRoot?: string,
 *   readonly ref?: string,
 *   readonly sha256?: string,
 *   readonly urls?: readonly string[],
 *   readonly [k: string]: unknown,
 * }} ReleaseChannelEntry
 */
/**
 * @typedef {{
 *   readonly logId: string,
 *   readonly domain: string,
 *   readonly viewName: string,
 *   readonly cutTimeMs: number,
 *   readonly viewRoot: string,
 *   readonly auth: { readonly kind: 'quorum' | 'notary' | 'any', readonly authoritySeq?: number },
 * }} ReleaseChannelCut
 */
/**
 * @typedef {{
 *   readonly cut: ReleaseChannelCut | null,
 *   readonly entries: ReadonlyMap<string, Uint8Array>,
 *   readonly ranges: ReadonlyMap<string, ReadonlyMap<string, Uint8Array>>,
 *   readonly staleChannel: boolean,
 *   readonly lastError: string | null,
 * }} ChannelCutSnapshot
 */

const KEY = /^[a-z0-9][a-z0-9._:/-]{0,127}\*?$/u;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
/** @param {string} code @param {string} message */
const error = (code, message) => Object.assign(new Error(message), { code });

/**
 * Parse a UTF-8 JSON-encoded release channel entry.
 * @param {Uint8Array | ReleaseChannelEntry | null | undefined} raw
 * @returns {ReleaseChannelEntry | null}
 */
export function parseReleaseChannelEntry(raw) {
  if (!raw) return null;
  let value;
  if (raw instanceof Uint8Array) {
    try { value = JSON.parse(textDecoder.decode(raw)); } catch { return null; }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    value = raw;
  } else {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return /** @type {ReleaseChannelEntry} */ (value);
}

/**
 * @param {ReleaseChannelSource} source
 * @param {Pick<ReleaseChannelReadOptions, 'fetcher' | 'signal'>} [options]
 */
export async function connectReleaseChannel(source, { fetcher = globalThis.fetch, signal } = {}) {
  const { connectLogService } = await import('@chronolog/peer-session/log-service');
  return connectLogService(source.logUrl, {
    fetch: (input, init = {}) => fetcher(input, {
      ...init,
      signal: signal && init.signal ? AbortSignal.any([signal, init.signal]) : (signal ?? init.signal),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    }),
    signals: false,
  });
}

/** @param {string} key @param {readonly string[]} patterns */
const matchesKey = (key, patterns) => patterns.some(p => (p.endsWith('*') ? key.startsWith(p.slice(0, -1)) : key === p));

/**
 * Read verified release entries from a Chronolog 0.4.0 release-channel log (`chronolog/release-channel`).
 * @param {ReleaseChannelSource} source
 * @param {ReleaseChannelReadOptions & { readonly keys?: readonly string[] }} [options] `keys` (exact, or a prefix ending in `*`) are required.
 * @returns {Promise<ChannelCutSnapshot & { readonly cut: NonNullable<ChannelCutSnapshot['cut']> }>}
 */
export async function readVerifiedReleaseChannel(source, { keys, fetcher = globalThis.fetch, signal, store } = {}) {
  const pin = normalizeReleaseChannelSource(source);
  if (!pin) throw error('RELEASE_CHANNEL_REQUIRED', 'Configure a trusted release channel before requesting a cut.');
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every(key => typeof key === 'string' && KEY.test(key))) {
    throw error('RELEASE_CHANNEL_KEYS_INVALID', 'Select one or more exact release keys or prefixes.');
  }
  const [{ LogApplicationSession, MemoryBytesStore, createLogIdentity }, host] = await Promise.all([
    import('@chronolog/peer-session/log-service'), connectReleaseChannel(pin, { fetcher, signal }),
  ]);
  let ownedStore;
  if (!store && typeof globalThis.indexedDB !== 'undefined') {
    const { IndexedDbBytesStore } = await import('@chronolog/peer-session/log-service');
    ownedStore = await IndexedDbBytesStore.open('tendriller-release-channels');
  }
  const genesis = await host.genesisOf(pin.logId);
  signal?.throwIfAborted();
  if (!genesis || genesis.logId !== pin.logId) {
    if (ownedStore) await ownedStore.close();
    throw error('RELEASE_CHANNEL_UNAVAILABLE', 'Release channel genesis does not match pinned log ID.');
  }
  const app = await LogApplicationSession.open({
    genesis,
    identity: createLogIdentity(),
    host,
    store: store ?? ownedStore ?? new MemoryBytesStore(),
    syncIntervalMs: 0,
  });
  try {
    await app.sync();
    signal?.throwIfAborted();
    const res = /** @type {{ readonly entries?: readonly (readonly [string, unknown])[] } | null} */ (
      await app.query('releases', { kind: 'stream', stream: pin.viewName }).catch(() => null)
    );
    /** @type {Map<string, Uint8Array>} */
    const entries = new Map();
    /** @type {Map<string, Map<string, Uint8Array>>} */
    const ranges = new Map();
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
    const staleChannel = typeof pin.expectedCadenceMs === 'number' && pin.expectedCadenceMs > 0
      && finality.finalThroughMs !== null && Date.now() - finality.finalThroughMs > pin.expectedCadenceMs;
    const viewRoot = finality.finalThroughMs !== null ? String(finality.finalThroughMs) : '';
    /** @type {ReleaseChannelCut} */
    const cut = {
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
    if (ownedStore) await ownedStore.close();
  }
}

/**
 * @param {ReleaseChannelSource} source
 * @param {ReleaseChannelReadOptions & { readonly key?: string }} [options] `key` (exact) is required.
 * @returns {Promise<{ readonly entry: ReleaseChannelEntry, readonly cut: ReleaseChannelCut }>}
 */
export async function readVerifiedReleaseEntry(source, { key, ...options } = {}) {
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
