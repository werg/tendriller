import { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';
export { normalizeReleaseChannelSource } from '../contract/release-channel.mjs';

const KEY = /^[a-z0-9][a-z0-9._:/-]{0,127}\*?$/u;
const error = (code, message) => Object.assign(new Error(message), { code });

export async function connectReleaseChannel(source, /** @type {{ fetcher?: typeof fetch, signal?: AbortSignal }} */ { fetcher = globalThis.fetch, signal } = {}) {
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

/** Read verified selective proofs. A cached cut still carries lastError and freshness diagnostics. */
export async function readVerifiedReleaseChannel(source, /** @type {{ keys?: any, fetcher?: typeof fetch, signal?: AbortSignal, store?: any }} */ { keys, fetcher = globalThis.fetch, signal, store } = {}) {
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
    return snapshot;
  } finally {
    handle?.release();
    await pool.close();
    if (ownedStore) await ownedStore.close();
  }
}

export async function readVerifiedReleaseEntry(source, /** @type {{ key?: any, [key: string]: any }} */ { key, ...options } = {}) {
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
