import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../contract/private-publication.mjs';
import { create, req } from './helpers';

describe('opaque encrypted private blobs (/_tendril/blobs/<sha256>)', () => {
  it('stores and serves verified opaque bytes without content scanning, enforcing auth & hash checks', async () => {
    const h = await create();
    const origin = new URL(h.page_url).origin;
    // Deliberately include patterns `scanContent` would flag if this were a plaintext publication;
    // `/_tendril/blobs/` treats payloads as opaque authenticated ciphertext and never scans them.
    const payload = new TextEncoder().encode('<input type="password"> coinhive opaque ciphertext simulation');
    const hash = await sha256Hex(payload);
    const wrongHash = '0'.repeat(64);

    // Hash mismatch rejected with 400.
    const mismatch = await req(`${h.page_url}_tendril/blobs/${wrongHash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', Origin: origin },
      body: payload,
    });
    expect(mismatch.status).toBe(400);

    // Valid owner PUT succeeds.
    const put = await req(`${h.page_url}_tendril/blobs/${hash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', Origin: origin },
      body: payload,
    });
    expect(put.status).toBe(200);
    const putJson = await put.json() as { ok: boolean; hash: string; size: number; existing: boolean };
    expect(putJson).toEqual({ ok: true, hash, size: payload.byteLength, existing: false });

    // Idempotent re-PUT returns existing: true.
    const repeat = await req(`${h.page_url}_tendril/blobs/${hash}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', Origin: origin },
      body: payload,
    });
    expect(repeat.status).toBe(200);
    expect((await repeat.json() as { existing: boolean }).existing).toBe(true);

    // Authenticated owner GET returns exact bytes with strict sandbox/immutable/private headers.
    const get = await req(`${h.page_url}_tendril/blobs/${hash}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(get.headers.get('Content-Security-Policy')).toBe('sandbox');
    expect(get.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(get.headers.get('Cache-Control')).toContain('private');
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(payload);

    // Unauthenticated viewer cannot read private encrypted blobs (401, never redirected to HTML).
    const unauth = await req(`${h.page_url}_tendril/blobs/${hash}`, { anonymous: true, redirect: 'manual' });
    expect(unauth.status).toBe(401);
  });
  it('bounds a PUT body without Content-Length as it arrives', async () => {
    const h = await create();
    const origin = new URL(h.page_url).origin;
    const CHUNK = 512 * 1024;
    const TOTAL_CHUNKS = 256; // 128 MiB, far past the 8 MiB limit
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= TOTAL_CHUNKS) { controller.close(); return; }
        pulled++;
        controller.enqueue(new Uint8Array(CHUNK));
      },
    }, { highWaterMark: 0 });
    const res = await req(`${h.page_url}_tendril/blobs/${'1'.repeat(64)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', Origin: origin },
      body,
      // @ts-expect-error duplex is required by Request with ReadableStream body
      duplex: 'half',
    });
    expect(res.status).toBe(413);
    expect(await res.text()).toContain('blob_too_large');
    // The host stopped reading near the limit instead of buffering the whole body.
    expect(pulled).toBeLessThan(TOTAL_CHUNKS / 2);
  });
});
