/**
 * Page-log work the stateless router does before (or instead of) the page's Durable Object:
 * - it checks a small write's signature and passes the DO a receipt (`edgeCheckLogCall`), so the DO
 *   does not check it again;
 * - it answers public pulls (`GET _tendril/log/pullAfter`) from the edge cache when the DO marked the
 *   page cacheable (`pullByGet`: settled pages for minutes, the last page for seconds after a notice).
 */
import { decodeLogWire, edgeCheckLogCall } from '@chronolog/peer-session/log-service';
import type { CacheContext } from './immutable-cache';
import { sha256Hex } from './ids';

/** The header the router passes the receipts of its signature checks in (the DO trusts only its router's). */
export const LOG_RECEIPTS_HEADER = 'x-tendril-receipts';
/** Signatures the router checks for one call at most: each is ~4 ms of CPU, and a Worker's budget is small. */
const EDGE_VERIFY_MAX_SIGNATURES = 1;
/** Bodies the router reads to check at most (one fact is ~10 KB on the wire). */
const EDGE_VERIFY_MAX_BODY_BYTES = 64 * 1024;
const EDGE_CHECKED = new Set(['submitEntry', 'submitEntries', 'submitAuthorityFact']);
const PULL_CACHE = 'tendriller-log-pulls-v1';

/** Check a small write call's signatures; the request to forward (its body read) and the receipts. */
export async function edgeCheckLogRequest(req: Request, method: string): Promise<{ request: Request; receipts: readonly string[] }> {
  const declared = Number(req.headers.get('content-length') ?? NaN);
  if (req.method !== 'POST' || !EDGE_CHECKED.has(method) || !Number.isFinite(declared) || declared > EDGE_VERIFY_MAX_BODY_BYTES) return { request: req, receipts: [] };
  const text = await req.text();
  const request = new Request(req.url, { method: 'POST', headers: req.headers, body: text, signal: req.signal });
  try {
    const args = decodeLogWire(text);
    return { request, receipts: Array.isArray(args) ? edgeCheckLogCall(method, args, { maxSignatures: EDGE_VERIFY_MAX_SIGNATURES }) : [] };
  } catch {
    // The DO answers a malformed call itself
    return { request, receipts: [] };
  }
}

/** The edge cache's key for a page's public pull, immutable statement, or immutable content read. */
async function pullKey(base: string, pageId: string, pageKey: string, url: URL, accept = ''): Promise<Request> {
  const op = url.pathname.endsWith('/getContent')
    ? (/\bapplication\/cbor\b/iu.test(accept) ? 'getContent-cbor' : 'getContent-json')
    : url.pathname.endsWith('/getStatement')
      ? 'getStatement'
      : 'pullAfter';
  return new Request(new URL(`/_tendril/_log-pulls/v1/${encodeURIComponent(pageId)}/${await sha256Hex(pageKey)}/${op}${url.search}`, base));
}

/** A cached answer to a public pull, immutable statement, or immutable content read, or null. */
export async function cachedLogPull(base: string, pageId: string, pageKey: string, url: URL, accept = ''): Promise<Response | null> {
  try {
    const hit = await (await caches.open(PULL_CACHE)).match(await pullKey(base, pageId, pageKey, url, accept));
    return hit?.status === 200 ? hit : null;
  } catch {
    return null;
  }
}

/** Keep a public pull, immutable statement, or immutable content read's answer when the DO marked it cacheable. */
export function keepLogPull(base: string, pageId: string, pageKey: string, url: URL, res: Response, context: CacheContext | undefined, accept = ''): void {
  if (res.status !== 200 || !/\bpublic\b/u.test(res.headers.get('cache-control') ?? '') || res.headers.has('set-cookie')) return;
  const copy = res.clone();
  const saved = (async () => {
    try { await (await caches.open(PULL_CACHE)).put(await pullKey(base, pageId, pageKey, url, accept), copy); } catch { /* best effort */ }
  })();
  if (context) context.waitUntil(saved);
}
