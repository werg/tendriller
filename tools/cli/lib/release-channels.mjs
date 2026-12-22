import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function workspaceReleaseChannel(workspace, env = process.env) {
  const logId = env.TENDRIL_RELEASE_CHANNEL_LOG_ID;
  const logUrl = env.TENDRIL_RELEASE_CHANNEL_URL;
  if (logId || logUrl) {
    if (!logId || !logUrl) throw Object.assign(new Error('Set both TENDRIL_RELEASE_CHANNEL_LOG_ID and TENDRIL_RELEASE_CHANNEL_URL.'), { code: 'release_channel_config' });
    return { logId, logUrl };
  }
  const source = workspace?.config?.releaseChannel ?? null;
  if (source !== null && (typeof source !== 'object' || typeof source.logId !== 'string' || typeof source.logUrl !== 'string')) {
    throw Object.assign(new Error('Set releaseChannel.logId and releaseChannel.logUrl in the workspace configuration.'), { code: 'release_channel_config' });
  }
  return source;
}

function cacheDirectory(workspace) {
  return workspace?.paths?.agent ?? join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'tendriller');
}

async function withReleaseStore(workspace, store, action) {
  if (store) return action(store);
  const dir = cacheDirectory(workspace);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { NativeBytesStore } = await import('@chronolog/peer-session/native');
  const bytes = await NativeBytesStore.open(join(dir, 'release-channels.sqlite'));
  try {
    return await action(bytes);
  } finally {
    await bytes.close();
  }
}

/**
 * Keep the last authenticated cut on disk so a later command detects an older reply.
 * @param {any} source
 * @param {{ workspace?: any, keys?: any, fetcher?: any, signal?: AbortSignal, store?: any }} [options]
 */
export async function readWorkspaceReleaseChannel(source, { workspace, keys, fetcher, signal, store } = {}) {
  const { readVerifiedReleaseChannel } = await import('@tendriller/core/upstream');
  return withReleaseStore(workspace, store, bytes => readVerifiedReleaseChannel(source, { keys, fetcher, signal, store: bytes }));
}

async function replaceAdvisoryCache(path, cache) {
  const tmp = path + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(cache) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export function sameAdvisorySource(cache, source) {
  return cache?.source?.logId === source?.logId &&
    cache?.source?.viewName === (source?.viewName ?? 'channel/production') &&
    (cache?.source?.domain ?? 'release') === (source?.domain ?? 'release') &&
    cache?.source?.authPolicy === (source?.authPolicy ?? 'quorum');
}

const advisoryCachePath = workspace => join(cacheDirectory(workspace), 'channel-advisories.json');
export const RELEASE_ADVISORY_ID = /^[A-Za-z0-9._-]{1,64}$/u;

export async function readReleaseAdvisoryCache(workspace, source = workspaceReleaseChannel(workspace)) {
  if (!source) return null;
  try {
    const cache = JSON.parse(await readFile(advisoryCachePath(workspace), 'utf8'));
    return sameAdvisorySource(cache, source) ? cache : null;
  } catch {
    return null;
  }
}

/** A channel acknowledgement belongs to this source and this local cache. */
export async function acknowledgeReleaseAdvisory(workspace, id) {
  if (typeof id !== 'string' || !RELEASE_ADVISORY_ID.test(id)) {
    throw Object.assign(new Error('Supply a release advisory ID.'), { code: 'invalid_release_advisory_id', exit: 64 });
  }
  const source = workspaceReleaseChannel(workspace);
  const unknown = () => Object.assign(new Error('Read this release advisory before acknowledging it.'), { code: 'release_advisory_unknown' });
  if (!source) throw unknown();
  return withReleaseStore(workspace, null, async () => {
    const cache = await readReleaseAdvisoryCache(workspace, source);
    if (!Array.isArray(cache?.advisories) || !cache.advisories.some(item => item?.id === id)) throw unknown();
    const held = Array.isArray(cache.acknowledged) ? cache.acknowledged : [];
    const acknowledged = [...new Set([...held, id])];
    await replaceAdvisoryCache(advisoryCachePath(workspace), { ...cache, acknowledged });
    return { scope: 'release-channel', id, acknowledged: true, source: cache.source };
  });
}

/**
 * Cache the selected, authenticated advisory leaves for offline commands and hooks.
 * @param {any} workspace
 * @param {{ fetcher?: any, signal?: AbortSignal, store?: any, now?: any }} [options]
 */
export async function refreshReleaseAdvisories(workspace, { fetcher = globalThis.fetch, signal, store, now = Date.now() } = {}) {
  const source = workspaceReleaseChannel(workspace);
  if (!source) return null;
  const { normalizeReleaseChannelSource, readVerifiedReleaseChannel } = await import('@tendriller/core/upstream');
  const pin = normalizeReleaseChannelSource(source);
  const { logId, viewName, domain, authPolicy, expectedCadenceMs } = pin;
  const descriptor = { logId, viewName, domain, authPolicy, expectedCadenceMs };
  const path = advisoryCachePath(workspace);
  await mkdir(cacheDirectory(workspace), { recursive: true, mode: 0o700 });
  return withReleaseStore(workspace, store, async bytes => {
    const held = await readReleaseAdvisoryCache(workspace, pin);
    const stale = (cutTimeMs, reason) => [{
      alias: 'release', viewName, ageMs: cutTimeMs == null ? 0 : Math.max(0, now - cutTimeMs), reason,
    }];
    let snapshot;
    try {
      snapshot = await readVerifiedReleaseChannel(pin, { keys: ['advisory/*'], fetcher, signal, store: bytes });
    } catch (error) {
      // A disconnected service cannot replace the last authenticated advisories.
      if (signal?.aborted) return held;
      if (error?.code !== 'RELEASE_CHANNEL_UNAVAILABLE') throw error;
      const cache = { source: descriptor, cut: held?.cut ?? null, advisories: held?.advisories ?? [],
        acknowledged: held?.acknowledged ?? [], staleChannels: stale(held?.cut?.cutTimeMs, 'unavailable') };
      await replaceAdvisoryCache(path, cache);
      return cache;
    }
    const advisories = [];
    for (const [key, body] of snapshot.ranges.get('advisory/') ?? []) {
      try {
        const entry = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
        if (typeof entry?.id === 'string' && RELEASE_ADVISORY_ID.test(entry.id) && key === 'advisory/' + entry.id) {
          advisories.push({ ...entry, channel: viewName });
        }
      } catch { /* an invalid advisory leaf has no meaning */ }
    }
    const cache = {
      source: descriptor,
      cut: { authKind: snapshot.cut.auth.kind, cutTimeMs: snapshot.cut.cutTimeMs, viewRoot: snapshot.cut.viewRoot },
      advisories,
      acknowledged: held?.acknowledged ?? [],
      staleChannels: snapshot.staleChannel || snapshot.lastError ? stale(snapshot.cut.cutTimeMs, snapshot.lastError ? 'unavailable' : 'cadence') : [],
    };
    await replaceAdvisoryCache(path, cache);
    return cache;
  });
}
