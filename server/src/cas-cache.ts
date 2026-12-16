// Anonymous immutable edge + R2 cache for content-addressed `cas:sha256-*` package chunks.
//
// Reads (`GET`/`HEAD`) are intentionally anonymous and served with
// `Cache-Control: public, max-age=31536000, immutable` + `Access-Control-Allow-Origin: *`.
// The host vouches for nothing: a reader checks each chunk against its digest.
//
// Writes (`PUT`) require an authenticated account session and verify that the uploaded
// body's SHA-256 matches the addressed digest bit-for-bit before storing in `FILES`.

import { serviceSession } from './accounts/auth';
import type { Env } from './env';
import { errorResponse, json } from './http';
import { sha256Hex } from './ids';
import { assetResponse, immutableObject, type CacheContext } from './immutable-cache';
import { requireWritesOpen } from './service-state';
import { PUBLIC_CORS_HEADERS } from './upstream-hints';

const CAS_HEX_RE = /^[0-9a-f]{64}$/u;
const CAS_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_CAS_CHUNK_BYTES = 16 * 1024 * 1024;
const GZIP_MIN_BYTES = 1024;
const CAS_CORS_HEADERS: Record<string, string> = {
  ...PUBLIC_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, If-Modified-Since',
};

function acceptsGzip(req: Request): boolean {
  const accept = req.headers.get('Accept-Encoding') ?? '';
  return accept.split(',').some(item => {
    const coding = /^gzip(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/iu.exec(item.trim());
    return coding !== null && Number(coding[1] ?? 1) > 0;
  });
}

// Negotiate before conditional reads so HEAD and 304 describe the same
// representation as GET. Range offsets always address the original bytes.
function casRepresentation(req: Request, response: Response, hex: string): Response {
  const size = response.headers.get('Content-Length');
  if (req.headers.has('Range') || !acceptsGzip(req) || response.headers.has('Content-Encoding') ||
      typeof CompressionStream !== 'function' || (size !== null && Number(size) < GZIP_MIN_BYTES)) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Encoding', 'gzip');
  headers.set('ETag', `W/"sha256-${hex}"`);
  headers.delete('Content-Length');
  headers.delete('Accept-Ranges');
  return new Response(response.body, { headers });
}

function withCasHeaders(response: Response, hex: string): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', CAS_CACHE_CONTROL);
  headers.append('Vary', 'Accept-Encoding');
  headers.set('ETag', `"sha256-${hex}"`);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Chronolog-Cas', `cas:sha256-${hex}`);
  for (const [k, v] of Object.entries(CAS_CORS_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function handlePublicCasChunk(
  req: Request,
  env: Env,
  rawDigest: string,
  context?: CacheContext,
): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { ...CAS_CORS_HEADERS, 'Cache-Control': 'public, max-age=600' },
    });
  }

  const hex = rawDigest.startsWith('sha256-') ? rawDigest.slice('sha256-'.length) : rawDigest;
  if (!CAS_HEX_RE.test(hex)) {
    return errorResponse(400, 'invalid_cas_digest', 'Expected sha256-<64 lowercase hex characters>.', undefined, {
      ...CAS_CORS_HEADERS,
      'Cache-Control': 'no-store',
    });
  }
  const key = `cas/sha256/${hex}`;

  if (req.method === 'GET' || req.method === 'HEAD') {
    const object = await immutableObject(env, key, {
      head: req.method === 'HEAD',
      sha256: hex,
      context,
    });
    if (!object) {
      return errorResponse(404, 'cas_not_found', `CAS chunk sha256-${hex} is not cached.`, undefined, {
        ...CAS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    }
    const prepared = casRepresentation(req, withCasHeaders(object, hex), hex);
    const response = await assetResponse(req, prepared);
    if (!response.body || response.status !== 200 || response.headers.get('Content-Encoding') !== 'gzip') return response;
    const compressed = response.body.pipeThrough(new CompressionStream('gzip'));
    return new Response(compressed, { headers: response.headers, encodeBody: 'manual' });
  }

  if (req.method === 'PUT') {
    await requireWritesOpen(env);
    const session = env.ACCOUNTS ? await serviceSession(req, env).catch(() => null) : null;
    if (!session) {
      return errorResponse(401, 'auth_required', 'Sign in to populate the global CAS package cache.', undefined, {
        ...CAS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    }
    if (session.suspendedAt) {
      return errorResponse(403, 'suspended', 'Account access is limited to notices and appeals.', undefined, {
        ...CAS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    }
    const declaredLen = Number(req.headers.get('Content-Length') ?? '0');
    if (Number.isFinite(declaredLen) && declaredLen > MAX_CAS_CHUNK_BYTES) {
      return errorResponse(413, 'cas_chunk_too_large', `CAS chunk exceeds ${MAX_CAS_CHUNK_BYTES} bytes.`, undefined, {
        ...CAS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    }
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CAS_CHUNK_BYTES) {
      return errorResponse(bytes.byteLength === 0 ? 400 : 413, bytes.byteLength === 0 ? 'empty_cas_chunk' : 'cas_chunk_too_large',
        bytes.byteLength === 0 ? 'CAS chunk body must not be empty.' : `CAS chunk exceeds ${MAX_CAS_CHUNK_BYTES} bytes.`, undefined, {
          ...CAS_CORS_HEADERS,
          'Cache-Control': 'no-store',
        });
    }
    const actualHex = await sha256Hex(bytes);
    if (actualHex !== hex) {
      return errorResponse(400, 'digest_mismatch', `Uploaded bytes hashed to sha256-${actualHex}, expected sha256-${hex}.`, undefined, {
        ...CAS_CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
    }
    const existing = await env.FILES.head(key);
    if (!existing) {
      await env.FILES.put(key, bytes, {
        httpMetadata: {
          contentType: 'application/octet-stream',
          cacheControl: CAS_CACHE_CONTROL,
        },
        customMetadata: {
          sha256: hex,
          uploader: session.accountId,
        },
      });
    }
    return json({
      ref: `cas:sha256-${hex}`,
      bytes: bytes.byteLength,
      cached: Boolean(existing),
      cacheControl: CAS_CACHE_CONTROL,
    }, existing ? 200 : 201, {
      ...CAS_CORS_HEADERS,
      'Cache-Control': 'no-store',
    });
  }

  return errorResponse(405, 'method_not_allowed', 'Only GET, HEAD, PUT, and OPTIONS are supported.', undefined, {
    ...CAS_CORS_HEADERS,
    'Cache-Control': 'no-store',
  });
}
