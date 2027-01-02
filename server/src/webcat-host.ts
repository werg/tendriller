// A host that is enrolled in WEBCAT (contract/webcat.ts), such as the approval window's own: it serves the files of
// its manifest and what the owner signed, and nothing else. Every answer, errors too, carries exactly the
// manifest's policy, and none of the headers for which the extension refuses an answer (Link, Refresh, Location).
import { APPROVAL_HEADERS } from '../../contract/approval-document.ts';
import { WEBCAT_BASE, webcatHash, type WebcatSite } from '../../contract/webcat.ts';
import type { Env } from './env';
import type { CacheContext } from './immutable-cache';
import { runtimeAsset } from './runtime-assets';

export interface WebcatSources {
  /** A platform file, by its path in the inventory. */
  file(path: string, req: Request): Promise<Response>;
  /** What the owner signed, by its name below `/.well-known/webcat/`. */
  signed(name: string): Promise<Response>;
}

// What the owner's tool writes there (webcat-spec server.md, 1); names with a hash never change
const CURRENT = /^(?:enrollment|bundle|bundle-prev)\.json$/u;
const KEPT = /^(?:enrollment\.[a-f0-9]{64}\.json|manifest\.(?:sigsum|sigstore)\.[a-f0-9]{64}\.json)$/u;
// What of an asset's own headers goes on: how its bytes are written, and how to ask for them again
const PASSED_ON = new Set(['content-encoding', 'content-length', 'etag', 'vary']);

export async function webcatHost(req: Request, site: WebcatSite, from: WebcatSources): Promise<Response> {
  const own = (status: number, text: string, extra: Record<string, string> = {}): Response =>
    new Response(req.method === 'HEAD' ? null : text, { status, headers: { ...APPROVAL_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      ...extra, 'Content-Security-Policy': site.manifest.default_csp } });
  if (req.method !== 'GET' && req.method !== 'HEAD') return own(405, 'Method not allowed', { Allow: 'GET, HEAD' });

  const { pathname } = new URL(req.url);
  const file = Object.hasOwn(site.files, pathname) ? site.files[pathname] : undefined;
  const signed = pathname.startsWith(WEBCAT_BASE) ? pathname.slice(WEBCAT_BASE.length) : '';
  const kept = KEPT.test(signed);
  if (!file && !kept && !CURRENT.test(signed)) return own(404, 'Not found');

  // A part of a file has another hash than the file
  const headers = new Headers(req.headers);
  for (const name of ['Range', 'If-Range']) headers.delete(name);
  let found: Response;
  try {
    found = file ? await from.file(file.path, new Request(req, { headers })) : await from.signed(signed);
  } catch (error) {
    console.error(`Reading ${pathname} failed`, error);
    return own(502, 'Unavailable');
  }
  if (found.status !== 200 && found.status !== 304) {
    await found.body?.cancel();
    return found.status === 404 ? own(404, 'Not found') : own(502, 'Unavailable');
  }
  // Made from the response, so that bytes already compressed are not compressed again
  const out = new Response(req.method === 'HEAD' ? null : found.body, found);
  if (req.method === 'HEAD') await found.body?.cancel();
  for (const name of [...out.headers.keys()]) if (!PASSED_ON.has(name.toLowerCase())) out.headers.delete(name);
  const fixed = kept || pathname.startsWith('/_tendril/sdk/chunks/');
  for (const [name, value] of Object.entries({
    ...APPROVAL_HEADERS,
    'Content-Type': file?.type ?? 'application/json; charset=utf-8',
    'Cache-Control': fixed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Origin-Agent-Cluster': '?1',
    'Content-Security-Policy': site.manifest.default_csp,
  })) out.headers.set(name, value);
  return out;
}

/**
 * Where the owner puts a signed file in the FILES bucket. A bundle lies under the hash of the unsigned manifest it
 * is for, so it is uploaded before its release is deployed and is served from the moment that release is; all
 * other files are there once and stay.
 */
export const signedKey = (site: WebcatSite, name: string): string =>
  name.startsWith('bundle') ? `webcat/bundles/${webcatHash(site.manifest)}/${name}` : `webcat/${name}`;

/** The platform's files as this Worker holds them (the SDK below its release, all others at their own path), and the owner's from the bucket. */
export const webcatSources = (env: Env, site: WebcatSite, context?: CacheContext): WebcatSources => ({
  async file(path, req) {
    if (path.startsWith('/_tendril/sdk/')) return runtimeAsset(env, req, site.runtimeId, `sdk/${path.slice('/_tendril/sdk/'.length)}`, context);
    const runtime = /^\/_tendril\/runtime\/([a-f0-9]{64})\/(.+)$/u.exec(path);
    if (runtime?.[1] && runtime[2]) return runtimeAsset(env, req, runtime[1], runtime[2], context);
    return env.ASSETS.fetch(new Request(new URL(path, req.url), { method: req.method, headers: req.headers }));
  },
  async signed(name) {
    const object = await env.FILES.get(signedKey(site, name));
    return object ? new Response(object.body, { headers: { ETag: object.httpEtag } }) : new Response(null, { status: 404 });
  },
});
