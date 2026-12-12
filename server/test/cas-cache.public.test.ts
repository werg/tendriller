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
  expect((await mismatch.json() as any).error.code).toBe('digest_mismatch');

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
