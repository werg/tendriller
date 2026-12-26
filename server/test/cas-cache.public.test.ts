import { expect, it } from 'vitest';
import { create, req } from './helpers';

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

it('serves anonymous immutable cas:sha256-* package chunks with 1-year immutable caching after authenticated verified PUT', async () => {
  const payload = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 42, 99]);
  const hex = await sha256Hex(payload);
  const path = `/_tendril/cas/sha256-${hex}`;

  // Missing chunk returns 404 anonymously
  const miss = await req(path, { anonymous: true });
  expect(miss.status).toBe(404);
  expect(miss.headers.get('Access-Control-Allow-Origin')).toBe('*');

  // Invalid digest format returns 400
  const badFmt = await req('/_tendril/cas/sha256-deadbeef', { anonymous: true });
  expect(badFmt.status).toBe(400);

  // Anonymous PUT is rejected
  const unauthPut = await req(path, { method: 'PUT', anonymous: true, body: payload });
  expect(unauthPut.status).toBe(401);

  // Sign in as owner and attempt digest mismatch PUT -> 400
  const page = await create({ name: 'cas-cache-test' });
  const cookie = page.session!;
  const mismatch = await req(path, { method: 'PUT', anonymous: true, headers: { Cookie: cookie }, body: new Uint8Array([1, 2, 3]) });
  expect(mismatch.status).toBe(400);
  expect((await mismatch.json() as { error: { code: string } }).error.code).toBe('digest_mismatch');

  // Matching PUT succeeds (201), repeat PUT is idempotent (200)
  const stored = await req(path, { method: 'PUT', anonymous: true, headers: { Cookie: cookie }, body: payload });
  expect(stored.status).toBe(201);
  expect(await stored.json()).toMatchObject({
    ref: `cas:sha256-${hex}`,
    bytes: payload.byteLength,
    cacheControl: 'public, max-age=31536000, immutable',
  });
  const repeat = await req(path, { method: 'PUT', anonymous: true, headers: { Cookie: cookie }, body: payload });
  expect(repeat.status).toBe(200);

  // Anonymous GET returns exact bytes with immutable 1-year Cache-Control + CORS
  const hit = await req(path, { anonymous: true });
  expect(hit.status).toBe(200);
  expect(hit.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  expect(hit.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(hit.headers.get('X-Chronolog-Cas')).toBe(`cas:sha256-${hex}`);
  expect(new Uint8Array(await hit.arrayBuffer())).toEqual(payload);

  // Anonymous HEAD & conditional 304 work
  const head = await req(path, { method: 'HEAD', anonymous: true });
  expect(head.status).toBe(200);
  expect(head.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
  const etag = head.headers.get('ETag');
  expect(etag).toBe(`"sha256-${hex}"`);

  const notMod = await req(path, { anonymous: true, headers: { 'If-None-Match': etag! } });
  expect(notMod.status).toBe(304);
});

it('varies immutable chunks by coding and respects an explicit gzip opt-out after a compressed read', async () => {
  const { env } = await import('cloudflare:workers');
  const { handlePublicCasChunk } = await import('../src/cas-cache');
  const bytes = new TextEncoder().encode('shared desktop page '.repeat(400));
  const hex = await sha256Hex(bytes);
  await env.FILES.put('cas/sha256/' + hex, bytes);
  const read = (encoding: string, method = 'GET', extra: Record<string, string> = {}) => handlePublicCasChunk(new Request('https://tendriller.dev/_tendril/cas/sha256-' + hex,
    { method, headers: { 'Accept-Encoding': encoding, ...extra } }), env, hex);
  const compressed = await read('br, gzip;q=0.8');
  expect(compressed.headers.get('Content-Encoding')).toBe('gzip');
  const plain = compressed.body!.pipeThrough(new DecompressionStream('gzip'));
  expect(await sha256Hex(new Uint8Array(await new Response(plain).arrayBuffer()))).toBe(hex);
  const tag = compressed.headers.get('ETag')!;
  expect(tag).toBe(`W/"sha256-${hex}"`);
  const head = await read('gzip', 'HEAD');
  expect(head.headers.get('ETag')).toBe(tag);
  expect(head.body).toBeNull();
  const cached = await read('gzip', 'GET', { 'If-None-Match': tag });
  expect(cached.status).toBe(304);
  expect(cached.headers.get('ETag')).toBe(tag);
  const part = await read('gzip', 'GET', { Range: 'bytes=3-9' });
  expect(part.status).toBe(206);
  expect(part.headers.has('Content-Encoding')).toBe(false);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(3, 10));
  for (const encoding of ['gzip;q=0, identity', 'gzip; q=0.000', 'not-gzip', 'identity']) {
    const response = await read(encoding);
    expect(response.headers.get('Content-Encoding'), encoding).toBeNull();
    expect(response.headers.get('Vary')).toMatch(/Accept-Encoding/i);
    expect(await sha256Hex(new Uint8Array(await response.arrayBuffer()))).toBe(hex);
  }
});

it('compresses a chunk once on a page address too', async () => {
  const { env, exports } = await import('cloudflare:workers');
  const text = 'shared desktop page '.repeat(400), bytes = new TextEncoder().encode(text);
  const hex = await sha256Hex(bytes);
  await env.FILES.put('cas/sha256/' + hex, bytes);
  const response = await exports.default.fetch(`https://abcdefghijkl.tendriller.site/_tendril/cas/sha256-${hex}`, { headers: { 'Accept-Encoding': 'gzip' } });
  expect(await response.text()).toBe(text);
});
