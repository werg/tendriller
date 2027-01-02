import { describe, expect, it } from 'vitest';
import { APPROVAL_DOCUMENT, APPROVAL_PATH, approvalPolicy } from '../../contract/approval-document.ts';
import { buildPlatformManifest, platformDigest } from '../../contract/platform-manifest.ts';
import { buildWebcatSite, webcatHash } from '../../contract/webcat.ts';
import { signedKey, webcatHost, type WebcatSources } from '../src/webcat-host';

const MODULE = '/_tendril/sdk/chunks/a.mjs', code = 'export {};';
const { manifest: platform } = buildPlatformManifest({
  version: '1.0.0', contract: 3, sourceCommit: 'a'.repeat(40), runtimeId: 'b'.repeat(64),
  files: {
    [APPROVAL_PATH]: { sha256: platformDigest(APPROVAL_DOCUMENT), size: APPROVAL_DOCUMENT.length, type: 'text/html; charset=utf-8' },
    [MODULE]: { sha256: platformDigest(code), size: code.length, type: 'text/javascript' },
    '/_tendril/sw.js': { sha256: platformDigest('sw'), size: 2, type: 'text/javascript' },
  },
});
const site = buildWebcatSite({ platform, paths: [APPROVAL_PATH, MODULE], also: { '/': APPROVAL_PATH }, csp: approvalPolicy() });
const bytes: Record<string, string> = { [APPROVAL_PATH]: APPROVAL_DOCUMENT, [MODULE]: code, '/_tendril/sw.js': 'sw' };
const from: WebcatSources = {
  async file(path, req) {
    if (req.headers.has('Range')) return new Response('part', { status: 206 });
    // What the asset layer might add, and the extension refuses
    return new Response(bytes[path], { headers: { ETag: '"x"', Link: '</a>; rel=preload', 'Content-Security-Policy': "default-src 'self'", 'Access-Control-Allow-Origin': '*' } });
  },
  async signed(name) { return name === 'bundle.json' ? new Response('{}') : new Response(null, { status: 404 }); },
};
const ask = (path: string, init?: RequestInit) => webcatHost(new Request(`https://approve.example.test${path}`, init), site, from);

describe('a host enrolled in WEBCAT', () => {
  it('serves its listed files, with their bytes and types', async () => {
    for (const path of ['/', APPROVAL_PATH]) {
      const res = await ask(`${path}?a=1`);
      expect([res.status, res.headers.get('Content-Type'), await res.text()]).toEqual([200, 'text/html; charset=utf-8', APPROVAL_DOCUMENT]);
    }
    const module = await ask(MODULE, { headers: { Range: 'bytes=0-1' } });
    expect([module.status, module.headers.get('ETag'), await module.text()]).toEqual([200, '"x"', code]);
    const head = await ask(MODULE, { method: 'HEAD' });
    expect([head.status, await head.text()]).toEqual([200, '']);
  });

  it('answers everything with exactly the signed policy and none of the refused headers', async () => {
    const failing: WebcatSources = { file: () => Promise.reject(new Error('no')), signed: async () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } }) };
    const answers = [await ask('/'), await ask(MODULE), await ask('/nothing'), await ask('/', { method: 'POST' }), await ask('/.well-known/webcat/bundle.json'), await ask('/.well-known/webcat/enrollment.json'),
      await webcatHost(new Request('https://approve.example.test/'), site, failing), await webcatHost(new Request('https://approve.example.test/.well-known/webcat/bundle.json'), site, failing)];
    expect(answers.map(res => res.status)).toEqual([200, 200, 404, 405, 200, 404, 502, 502]);
    for (const res of answers) {
      expect(res.headers.get('Content-Security-Policy')).toBe(site.manifest.default_csp);
      for (const name of ['Link', 'Refresh', 'Location', 'Access-Control-Allow-Origin', 'Cross-Origin-Opener-Policy']) expect(res.headers.get(name)).toBeNull();
      await res.body?.cancel();
    }
  });

  it('serves no other file, whether the platform has it or not', async () => {
    for (const path of ['/_tendril/sw.js', '/_tendril/platform-manifest.json', '/.well-known/webcat/', '/.well-known/webcat/keys/key1', '/.well-known/webcat/x/bundle.json', '/constructor']) expect((await ask(path)).status).toBe(404);
  });

  it('keeps each bundle apart by the manifest it is for', () => {
    expect(signedKey(site, 'bundle.json')).toBe(`webcat/bundles/${webcatHash(site.manifest)}/bundle.json`);
    expect(signedKey(site, 'enrollment.json')).toBe('webcat/enrollment.json');
  });
});
