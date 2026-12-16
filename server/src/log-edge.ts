import type { CacheContext } from './immutable-cache';
import { sha256Hex } from './ids';
const PULL_CACHE = 'tendriller-notary-pulls-v1';

/** The edge cache's key for a page's public pull, immutable content read. */
async function pullKey(base: string, pageId: string, pageKey: string, url: URL, accept = ''): Promise<Request> {
  const op = url.pathname.endsWith('/getContent')
    ? (/\bapplication\/cbor\b/iu.test(accept) ? 'getContent-cbor' : 'getContent-json')
    : 'pullAfter';
  return new Request(new URL(`/_tendril/_log-pulls/v1/${encodeURIComponent(pageId)}/${await sha256Hex(pageKey)}/${op}${url.search}`, base));
}

// Wait only on this request's own timers. A Worker cannot safely await a
// different request's I/O. The map holds no bodies, credentials or promises.
// A failed or evicted fill falls back to the ordinary handler.
const fills = new Map<string, number>();
const maxFills = 512;

export async function readLogPull(
  base: string, pageId: string, pageKey: string, url: URL, accept: string,
  context: CacheContext | undefined, load: () => Promise<Response>,
): Promise<Response> {
  let key: Request, cache: Cache;
  try {
    key = await pullKey(base, pageId, pageKey, url, accept);
    cache = await caches.open(PULL_CACHE);
    const hit = await cache.match(key);
    if (hit?.status === 200) return hit;
  } catch { return load(); }

  // Unmarked tail reads can be no-store. Never hold them behind another
  // request. For public reads the full cursor and notice stay in the key.
  const share = url.pathname.endsWith('/getContent') || url.searchParams.has('s');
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
    }
    try {
      const hit = await cache.match(key);
      if (hit?.status === 200) return hit;
    } catch { /* use the protocol handler */ }
    return load();
  }

  const track = share && fills.size < maxFills;
  if (track) fills.set(id, stamp);
  const release = () => { if (track && fills.get(id) === stamp) fills.delete(id); };
  let saving = false;
  try {
    const res = await load();
    if (res.status === 200 && /\bpublic\b/u.test(res.headers.get('cache-control') ?? '') && !res.headers.has('set-cookie')) {
      const copy = new Response(res.clone().body, res);
      copy.headers.delete('Server-Timing');
      const saved = cache.put(key, copy).catch(() => {}).finally(release);
      saving = true;
      if (context) context.waitUntil(saved);
      else await saved;
    }
    return res;
  } finally { if (!saving) release(); }
}
