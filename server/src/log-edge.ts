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

/** A cached answer to a public pull, immutable content read, or null. */
export async function cachedLogPull(base: string, pageId: string, pageKey: string, url: URL, accept = ''): Promise<Response | null> {
  try {
    const hit = await (await caches.open(PULL_CACHE)).match(await pullKey(base, pageId, pageKey, url, accept));
    return hit?.status === 200 ? hit : null;
  } catch {
    return null;
  }
}

/** Keep a public pull, immutable content read's answer when the protocol handler marked it cacheable. */
export function keepLogPull(base: string, pageId: string, pageKey: string, url: URL, res: Response, context: CacheContext | undefined, accept = ''): void {
  if (res.status !== 200 || !/\bpublic\b/u.test(res.headers.get('cache-control') ?? '') || res.headers.has('set-cookie')) return;
  const copy = new Response(res.clone().body, res);
  copy.headers.delete('Server-Timing');
  const saved = (async () => {
    try { await (await caches.open(PULL_CACHE)).put(await pullKey(base, pageId, pageKey, url, accept), copy); } catch { /* best effort */ }
  })();
  if (context) context.waitUntil(saved);
}
