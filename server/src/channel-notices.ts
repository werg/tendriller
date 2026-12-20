import { normalizeReleaseChannelSource } from '../../contract/release-channel.mjs';
import { readMcpAdvisories } from './mcp-log-session';
import type { Env } from './env';

type Notice = {
  id: string; title: string; audiences: string[]; revoked?: boolean; expiresAtMs?: number | null;
  provenance: 'channel-quorum';
};
type Cached = {
  source: { logId: string; viewName: string };
  cut: { cutTimeMs: number; viewRoot: string; authKind: 'quorum' };
  active: Notice[];
};

function configured(env: Env) {
  const logId = env.OFFICIAL_RELEASE_CHANNEL_LOG_ID?.trim();
  const logUrl = env.OFFICIAL_RELEASE_CHANNEL_LOG_URL?.trim();
  if (!logId && !logUrl) return null;
  return normalizeReleaseChannelSource({ logId, logUrl, viewName: env.OFFICIAL_RELEASE_CHANNEL_VIEW?.trim() || 'channel/production' });
}
const keyFor = (source: Cached['source']) => `service/release-notices/${source.logId}/${source.viewName}.json`;

/** Per isolate, per bucket: the cached cut, read from R2 at most once a minute (MCP `initialize` reads it). */
export const CHANNEL_NOTICES_TTL_MS = 60_000;
const held = new WeakMap<object, Map<string, { value: Cached | null; until: number }>>();
async function readCached(env: Env, key: string, now: number): Promise<Cached | null> {
  let byKey = held.get(env.FILES);
  if (!byKey) held.set(env.FILES, byKey = new Map());
  const hit = byKey.get(key);
  if (hit && hit.until > now) return hit.value;
  const value = (await (await env.FILES.get(key))?.json<Cached>()) ?? null;
  byKey.set(key, { value, until: now + CHANNEL_NOTICES_TTL_MS });
  return value;
}

// Only the scheduled job contacts the pinned log. A delayed job cannot overwrite a newer cut.
export async function refreshChannelNotices(env: Env, fetcher: typeof fetch = fetch) {
  const pin = configured(env);
  if (!pin) return;
  const snapshot = await readMcpAdvisories(pin, fetcher);
  const { cut } = snapshot;
  if (!cut || cut.auth.kind !== 'quorum' || snapshot.staleChannel || snapshot.lastError) return;
  const source = { logId: pin.logId, viewName: pin.viewName };
  const key = keyFor(source);
  const old = await env.FILES.get(key);
  if (old && (await old.json<Cached>()).cut.cutTimeMs >= cut.cutTimeMs) return;
  const active: Notice[] = [];
  for (const [name, bytes] of snapshot.ranges.get('advisory/') ?? []) {
    let item: Notice;
    try { item = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { continue; }
    if (!item || typeof item.id !== 'string' || name !== 'advisory/' + item.id || item.revoked ||
        typeof item.title !== 'string' || !Array.isArray(item.audiences)) continue;
    active.push({ ...item, provenance: 'channel-quorum' });
  }
  const value: Cached = { source, cut: { authKind: 'quorum', cutTimeMs: cut.cutTimeMs, viewRoot: cut.viewRoot }, active };
  await env.FILES.put(key, JSON.stringify(value), { onlyIf: old ? { etagMatches: old.etag } : { etagDoesNotMatch: '*' } });
  held.get(env.FILES)?.delete(key);
}

export async function channelNotices(env: Env, audiences: string[], now = Date.now()) {
  const pin = configured(env);
  if (!pin) return null;
  const value = await readCached(env, keyFor(pin), now);
  if (!value) return null;
  return { ...value, stale: now - value.cut.cutTimeMs > pin.expectedCadenceMs,
    active: value.active.filter(n => (n.expiresAtMs == null || n.expiresAtMs > now) && audiences.some(a => n.audiences.includes(a))) };
}
