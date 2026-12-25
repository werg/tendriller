// What a host serves at the address of a verified page (docs/VERIFIED_PAGES.md): its own document, a policy that
// lets only the platform's code run, and anything else that was ever published there apart from it.
import { describe, expect, it } from 'vitest';
import { parsePlatformManifest, verifyVerifiedDocument } from '../../contract/platform-manifest.mjs';
import { createVersion, storeContent, type VersionFile } from '../src/files';
import { create, inDO, req } from './helpers';

const text = (body: string, type: string) => ({ bytes: new TextEncoder().encode(body), type });
const VERIFIED = { 'index.html': text('<!doctype html><title>x</title><script>authored()</script>', 'text/html'), 'configuration.json': text('{}', 'application/json'),
  'tendriller-verified.json': text('{"format":"tendriller-verified/v1"}', 'application/json') };
const CODE = { 'index.html': text('<!doctype html><title>Before</title><script>authored()</script>', 'text/html'), 'page.mjs': text('authored()', 'text/javascript'),
  'drawing.svg': text('<svg xmlns="http://www.w3.org/2000/svg"><script>authored()</script></svg>', 'image/svg+xml') };

const publish = (id: string, files: Record<string, { bytes: Uint8Array; type: string }>) => inDO(id, async t => {
  const list = new Map<string, VersionFile>();
  for (const [path, { bytes, type }] of Object.entries(files)) list.set(path, { path, type, ...await storeContent(t, bytes.slice().buffer as ArrayBuffer, type) });
  return createVersion(t, list, null, null, { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
});

describe('a verified page', () => {
  it('is the platform\'s document, where only the platform\'s code runs', async () => {
    const h = await create();
    await publish(h.id, VERIFIED);
    const res = await req(h.page_url), html = await res.text(), policy = res.headers.get('Content-Security-Policy')!, origin = new URL(h.page_url).origin;
    expect(res.status).toBe(200);
    expect(html).toContain('/_tendril/sdk/kit-verified-page.mjs');
    expect(html).not.toContain('authored()');
    const scripts = /script-src ([^;]*)/u.exec(policy)![1]!.trim().split(/\s+/u);
    expect(scripts.filter(s => !s.startsWith("'sha256-"))).toEqual([`${origin}/_tendril/sdk/`, `${origin}/_tendril/runtime/`, "'wasm-unsafe-eval'"]);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    // The same policy comes with "not modified"
    const again = await req(h.page_url, { headers: { 'If-None-Match': res.headers.get('ETag')! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('Content-Security-Policy')).toBe(policy);

    // The served platform manifest matches /api/readiness build.platformId and validates the verified document + CSP
    const readiness = await (await req('/api/readiness', { anonymous: true })).json<{ build: { platformId: string; runtimeId: string } }>();
    const manifestRes = await req(`${origin}/_tendril/platform-manifest.json`, { anonymous: true });
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const parsed = parsePlatformManifest(new Uint8Array(await manifestRes.arrayBuffer()), { expectedSha256: readiness.build.platformId });
    expect(parsed.manifest.runtimeId).toBe(readiness.build.runtimeId);
    expect(parsed.manifest.files['/_tendril/sdk/kit-verified-page.mjs']).toBeTruthy();
    expect(parsed.manifest.files['/_tendril/sdk/kit-verified-worker.mjs']).toBeTruthy();
    const docCheck = verifyVerifiedDocument(html, policy, origin, new URL(h.page_url).pathname, parsed.manifest);
    expect(docCheck.problems).toEqual([]);
    expect(docCheck.ok).toBe(true);
  });

  it.each([['a script', { 'more.mjs': text('authored()', 'text/javascript') }], ['a drawing that can have scripts', { 'more.svg': CODE['drawing.svg'] }], ['another document', { 'more.html': CODE['index.html'] }]])
  ('can\'t be published with %s', async (_, more) => {
    const h = await create();
    await expect(publish(h.id, { ...VERIFIED, ...more })).rejects.toThrow('has no code or documents of its own');
  });

  it('keeps what was published there before apart from it', async () => {
    const h = await create(), before = await publish(h.id, CODE);
    const get = async (path: string) => { const res = await req(`${h.page_url}_publications/${before}/${path}`); await res.body?.cancel(); return res.headers.get('Content-Security-Policy') ?? ''; };
    expect(await get('index.html')).not.toContain('sandbox');
    await publish(h.id, VERIFIED);
    for (const path of ['index.html', 'drawing.svg']) {
      const policy = await get(path);
      expect(policy, path).toContain('sandbox');
      expect(policy, path).not.toContain('allow-same-origin');
    }
  });
});
