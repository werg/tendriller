import { PULL_CACHE_TAIL_SECONDS } from '@chronolog/peer-session/log-service';
import type { CacheContext } from './immutable-cache';
import { sha256Hex } from './ids';
const PULL_CACHE = 'tendriller-notary-pulls-v1';

/**
 * How long the last page of a public pull is kept, at the edge and by a browser. That page carries
 * the notary's watermark (`throughMs`), and a fact settles only once a reader holds a watermark past
 * it. The reader asks again for the same page once the watermark should have passed its last fact
 * (one lag later): nothing new was written, so it names the same notice. Kept for Chronolog's 30 s,
 * the old page answered, and every write on the page settled up to 30 s late for every reader of
 * a public domain (the authority is one, so private pages too). One second still spares the page
 * object a burst of readers that heard the same notice.
 */
export const PULL_TAIL_CACHE_SECONDS = 1;

/** A pull's answer with its last page kept no longer than `PULL_TAIL_CACHE_SECONDS`. */
export function boundPullTail(res: Response): Response {
  if (res.headers.get('cache-control') !== `public, max-age=${PULL_CACHE_TAIL_SECONDS}`) return res;
  const headers = new Headers(res.headers);
  headers.set('cache-control', `public, max-age=${PULL_TAIL_CACHE_SECONDS}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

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
