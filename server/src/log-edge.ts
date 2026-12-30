import { decodeCompactBlobQuery, decodeCompactContentQuery, decodeLogValue, encodeCompactBlobQuery, encodeCompactContentQuery, encodeLogWire } from '@chronolog/peer-session/log-service';
import type { CacheContext } from './immutable-cache';
import { CHRONOLOG_PROTOCOL } from './log-authority';
import { TtlCache } from './isolate-cache';
import { sha256Hex } from './ids';
const PULL_CACHE = 'tendriller-notary-pulls-v1';

// Only the default anonymous boot requests share a response: with the pictures beside the checkpoints,
// or without. The page router validates each incoming link before this cache is consulted.
function bootKey(base: string, pageId: string, logId: string, gz: boolean, pictures: boolean): Request {
  const kind = `v1${pictures ? '-pictures' : ''}${gz ? '-gz' : ''}`;
  return new Request(new URL(`/_tendril/_log-boots/${kind}/${encodeURIComponent(pageId)}/${encodeURIComponent(logId)}`, base));
}

/** A page's Worker asks for the pictures with its first read, worded as Chronolog's client words it. */
const bootArgs = (logId: string): string => encodeLogWire([{ logId, pictures: true, cursors: {} }]);

/**
 * What a new device without an account asks a public page's log for first, relative to the page's
 * base and worded as Chronolog's client words it. The document asks for it while the page's code is
 * still loading (inject.ts), and the Worker takes that answer (docs/tutorial/shared/helpers/page-worker.ts).
 */
export const firstLogRead = (logId: string): string =>
  `_tendril/log/boot?protocol=${CHRONOLOG_PROTOCOL}&a=${encodeURIComponent(bootArgs(logId))}`;

/**
 * What the log service answered, read here. It compresses a large answer itself: one made in this
 * isolate is still compressed as it will be sent, one that came through a subrequest isn't. (A plain
 * answer starts with its length, never with gzip's two bytes.)
 */
export async function readLogAnswer(res: Response): Promise<unknown> {
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  }
  return decodeLogValue(bytes);
}

/** Share immutable content across open rooms only after validating the complete query. */
async function pullKey(base: string, pageId: string, pageKey: string, url: URL, accept: string, publicLogId: string | null, gz = false): Promise<Request | null> {
  const isContent = url.pathname.endsWith('/getContent');
  const isBlob = url.pathname.endsWith('/getBlob');
  const enc = gz ? '-gz' : '';
  if (url.pathname.endsWith('/boot')) {
    if (!publicLogId) return null;
    const args = url.searchParams.get('a');
    const logId = publicLogId;
    const pictures = args === bootArgs(logId);
    if (!pictures && args !== encodeLogWire([{ logId }]) && args !== encodeLogWire([{ logId, cursors: {} }])) return null;
    return bootKey(base, pageId, logId, gz, pictures);
  }
  if (isBlob) {
    if (publicLogId !== null) {
      const parsed = decodeCompactBlobQuery(url);
      // A bundle's address may name no log: the hash says all of what it holds. Another log's is not kept
      if (!parsed || (parsed.logId !== null && parsed.logId !== publicLogId)) return null;
      const qs = encodeCompactBlobQuery('public', parsed.hash, {
        mediaType: parsed.mediaType,
        ...(parsed.encoding !== undefined ? { encoding: parsed.encoding } : {}),
      });
      return new Request(new URL(`/_tendril/_public-cas/v2/getBlob?${qs}`, base));
    }
    return new Request(new URL(`/_tendril/_log-pulls/v1/${encodeURIComponent(pageId)}/${await sha256Hex(pageKey)}/getBlob${url.search}`, base));
  }
  if (isContent && !accept.includes('application/cbor')) return null;
  const op = isContent ? `getContent-cbor${enc}` : `pullAfter${enc}`;
  if (isContent && publicLogId !== null) {
    const args = decodeCompactContentQuery(url);
    if (!args || args[0] !== publicLogId) return null;
    const qs = encodeCompactContentQuery('public', args[1], args[2]);
    return new Request(new URL(`/_tendril/_public-cas/v2/${op}?${qs}`, base));
  }
  return new Request(new URL(`/_tendril/_log-pulls/v1/${encodeURIComponent(pageId)}/${await sha256Hex(pageKey)}/${op}${url.search}`, base));
}

/**
 * An answer from the edge cache, given on as it is stored. One that was kept compressed still says so:
 * without `manual` the Worker compresses it a second time, and the reader undoes only one.
 */
function fromCache(hit: Response): Response {
  return hit.headers.has('content-encoding') ? new Response(hit.body, { status: hit.status, headers: hit.headers, encodeBody: 'manual' }) : hit;
}

/** Drop the edge-cached public cold-start `boot` entry for this page after a write lands. */
export async function invalidateLogBoot(base: string, pageId: string, logId: string | null): Promise<void> {
  if (!logId) return;
  try {
    const keys = [false, true].flatMap(gz => [false, true].map(pictures => bootKey(base, pageId, logId, gz, pictures)));
    for (const key of keys) fills.delete(key.url);
    const cache = await caches.open(PULL_CACHE);
    await Promise.all(keys.map(key => cache.delete(key)));
  } catch { /* best-effort edge invalidation */ }
}

// Wait only on this request's own timers. A Worker cannot safely await a
// different request's I/O. The map holds no bodies, credentials or promises.
// A failed or evicted fill falls back to the ordinary handler.
const fills = new Map<string, { startedAt: number }>();
const maxFills = 512;

// A change wakes many replicas for the same tiny, immutable CAS objects.
// Retain only completed bytes. Each request owns its own stream and timers.
const recent = new TtlCache<{ bytes: Uint8Array; headers: [string, string][] }>(5_000, 0, 128);
function completed(id: string) {
  const hit = recent.peek(id);
  if (!hit) return undefined;
  const encoded = hit.headers.some(([k]) => k.toLowerCase() === 'content-encoding');
  return new Response(hit.bytes.slice(), { headers: hit.headers, ...(encoded ? { encodeBody: 'manual' as const } : {}) });
}

async function remember(id: string, response: Response) {
  const cc = response.headers.get('cache-control') ?? '';
  if (!/^public, max-age=[0-9]+, immutable$/iu.test(cc) ||
      Number(cc.match(/[0-9]+/u)?.[0]) < 5 || response.headers.has('set-cookie')) return;
  const max = 16 * 1024;
  if (Number(response.headers.get('content-length')) > max) return;
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const buffer = new Uint8Array(max);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.length > max) { void reader.cancel().catch(() => {}); return; }
    buffer.set(value, length);
    length += value.length;
  }
  recent.set(id, { bytes: buffer.slice(0, length), headers: [...response.headers] });
}

export async function readLogPull(
  base: string, pageId: string, pageKey: string, url: URL, accept: string,
  context: CacheContext | undefined, load: () => Promise<Response>, publicLogId: string | null = null,
  gz = false,
): Promise<Response> {
  let key: Request | null;
  try { key = await pullKey(base, pageId, pageKey, url, accept, publicLogId, gz); }
  catch { return load(); }
  if (!key) return load();
  const content = url.pathname.endsWith('/getContent');
  const isBlob = url.pathname.endsWith('/getBlob');
  const boot = url.pathname.endsWith('/boot');
  if (content) {
    const hit = completed(key.url);
    if (hit) return hit;
  }

  // Unmarked tail reads can be no-store. Never hold them behind another
  // request. For public reads the full cursor and notice stay in the key.
  const share = content || isBlob || boot || url.searchParams.has('s');
  const id = key.url;
  const stamp = { startedAt: Date.now() };
  // A disconnected leader may disappear without running finally.
  for (const [k, t] of fills) {
    if (t.startedAt > stamp.startedAt - 2000) break;
    fills.delete(k);
  }
  const started = share ? fills.get(id) : undefined;
  if (started !== undefined) {
    for (let attempt = 0; attempt < 18 && fills.get(id) === started; attempt++) {
      const ms = Math.min(32, 4 * (2 ** attempt));
      await new Promise(resolve => setTimeout(resolve, ms));
      const hit = content && completed(id);
      if (hit) return hit;
    }
    try {
      const hit = await (await caches.open(PULL_CACHE)).match(key);
      if (hit?.status === 200) return fromCache(hit);
    } catch { /* use the protocol handler */ }
    return load();
  }

  const track = share && fills.size < maxFills;
  if (track) fills.set(id, stamp);
  const release = () => { if (track && fills.get(id) === stamp) fills.delete(id); };
  let saving = false;
  try {
    let cache: Cache;
    try {
      cache = await caches.open(PULL_CACHE);
      const hit = await cache.match(key);
      if (hit?.status === 200) return fromCache(hit);
    } catch { return load(); }
    const res = await load();
    // An intervening write invalidates an older in-flight boot as well.
    if (boot && fills.get(id) !== stamp) return res;
    if (res.status === 200 && /\bpublic\b/u.test(res.headers.get('cache-control') ?? '') && !res.headers.has('set-cookie')) {
      const copy = new Response(res.clone().body, res);
      copy.headers.delete('Server-Timing');
      const memo = content ? remember(id, copy).catch(() => {}) : undefined;
      const saved = Promise.all([memo, cache.put(key, copy).catch(() => {})]).then(release);
      saving = true;
      if (context) context.waitUntil(saved);
      else await saved;
    }
    return res;
  } finally { if (!saving) release(); }
}
