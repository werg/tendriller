import type { CacheContext } from './immutable-cache';
import { TtlCache } from './isolate-cache';
import { sha256Hex } from './ids';
const PULL_CACHE = 'tendriller-notary-pulls-v1';

/** The edge cache's key for a page's public pull or immutable content read.
 * On open-read (`publicCas`) pages, immutable `getContent` shares one canonical host-wide
 * cache key (stripped of per-room `pageId`, `pageKey`, and `l=<logId>`) so forked rooms hit
 * 100% of the edge + isolate cache for shared OS images, Wasm binaries, and packages. */
async function pullKey(base: string, pageId: string, pageKey: string, url: URL, accept = '', publicCas = false): Promise<Request> {
  const isContent = url.pathname.endsWith('/getContent');
  const op = isContent
    ? (/\bapplication\/cbor\b/iu.test(accept) ? 'getContent-cbor' : 'getContent-json')
    : 'pullAfter';
  if (isContent && publicCas) {
    const shared = new URLSearchParams();
    for (const k of ['h', 'e', 'c'] as const) {
      const v = url.searchParams.get(k);
      if (v !== null) shared.set(k, v);
    }
    const qs = shared.toString();
    return new Request(new URL(`/_tendril/_public-cas/v1/${op}${qs ? `?${qs}` : ''}`, base));
  }
  return new Request(new URL(`/_tendril/_log-pulls/v1/${encodeURIComponent(pageId)}/${await sha256Hex(pageKey)}/${op}${url.search}`, base));
}

// Wait only on this request's own timers. A Worker cannot safely await a
// different request's I/O. The map holds no bodies, credentials or promises.
// A failed or evicted fill falls back to the ordinary handler.
const fills = new Map<string, number>();
const maxFills = 512;

// A change wakes many replicas for the same tiny, immutable CAS objects.
// Retain only completed bytes. Each request owns its own stream and timers.
const recent = new TtlCache<{ bytes: Uint8Array; headers: [string, string][] }>(5_000, 0, 128);
function completed(id: string) {
  const hit = recent.peek(id);
  return hit && new Response(hit.bytes.slice(), { headers: hit.headers });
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
  context: CacheContext | undefined, load: () => Promise<Response>, publicCas = false,
): Promise<Response> {
  let key: Request;
  try { key = await pullKey(base, pageId, pageKey, url, accept, publicCas); }
  catch { return load(); }
  const content = url.pathname.endsWith('/getContent');
  if (content) {
    const hit = completed(key.url);
    if (hit) return hit;
  }

  // Unmarked tail reads can be no-store. Never hold them behind another
  // request. For public reads the full cursor and notice stay in the key.
  const share = content || url.searchParams.has('s');
  const id = key.url;
  const stamp = Date.now();
  // A disconnected leader may disappear without running finally.
  for (const [k, t] of fills) {
    if (t > stamp - 2000) break;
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
      if (hit?.status === 200) return hit;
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
      if (hit?.status === 200) return hit;
    } catch { return load(); }
    const res = await load();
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
