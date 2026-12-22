import { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';
export { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';

/** @typedef {import('../contract/release-channel.mjs').ReleaseChannelSource} ReleaseChannelSource */
/** @typedef {import('@chronolog/peer-session').ChannelCutSnapshot} ChannelCutSnapshot */
/** @typedef {{ readonly fetcher?: typeof fetch, readonly signal?: AbortSignal, readonly store?: import('@chronolog/peer-session').BytesStore }} ReleaseChannelReadOptions */

const KEY = /^[a-z0-9][a-z0-9._:/-]{0,127}\*?$/u;
/** @param {string} code @param {string} message */
const error = (code, message) => Object.assign(new Error(message), { code });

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

/**
 * Read verified selective proofs. A cached cut still carries lastError and freshness diagnostics.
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
  const [{ ChannelFollowerPool }, host] = await Promise.all([
    import('@chronolog/peer-session'), connectReleaseChannel(pin, { fetcher, signal }),
  ]);
  let ownedStore;
  if (!store && typeof globalThis.indexedDB !== 'undefined') {
    const { IndexedDbBytesStore } = await import('@chronolog/peer-session/log-service');
    ownedStore = await IndexedDbBytesStore.open('tendriller-release-channels');
  }
  const pool = new ChannelFollowerPool({ store: store ?? ownedStore });
  let handle;
  try {
    handle = pool.follow({
      sourceLogId: pin.logId,
      sourceDomain: pin.domain,
      viewName: pin.viewName,
      authPolicy: pin.authPolicy,
      expectedCadenceMs: pin.expectedCadenceMs,
      mode: 'poll',
      keys,
      host,
    });
    const snapshot = await handle.checkNow();
    signal?.throwIfAborted();
    if (!snapshot.cut) throw error('RELEASE_CHANNEL_UNAVAILABLE', snapshot.lastError ?? 'The release channel has no verified cut.');
    return { ...snapshot, cut: snapshot.cut };
  } finally {
    handle?.release();
    await pool.close();
    if (ownedStore) await ownedStore.close();
  }
}

/**
 * @param {ReleaseChannelSource} source
 * @param {ReleaseChannelReadOptions & { readonly key?: string }} [options] `key` (exact) is required.
 * @returns {Promise<{ readonly entry: import('@chronolog/peer-session').ReleaseChannelEntry, readonly cut: import('@chronolog/peer-session').ExportedViewCut }>}
 */
export async function readVerifiedReleaseEntry(source, { key, ...options } = {}) {
  if (typeof key !== 'string' || key.endsWith('*')) throw error('RELEASE_CHANNEL_KEYS_INVALID', 'Select an exact release key.');
  const snapshot = await readVerifiedReleaseChannel(source, { ...options, keys: [key] });
  if (snapshot.lastError) throw error('RELEASE_CHANNEL_UNAVAILABLE', snapshot.lastError);
  if (snapshot.staleChannel) throw error('RELEASE_CHANNEL_STALE', 'The last verified cut is older than the configured publication cadence.');
  const bytes = snapshot.entries.get(key);
  if (!bytes) throw error('RELEASE_ENTRY_MISSING', `The verified cut has no entry for ${key}.`);
  const { parseReleaseChannelEntry } = await import('@chronolog/peer-session');
  const entry = parseReleaseChannelEntry(bytes);
  if (!entry) throw error('RELEASE_ENTRY_INVALID', `The verified entry for ${key} is malformed.`);
  return { entry, cut: snapshot.cut };
}
