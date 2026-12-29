import { env } from 'cloudflare:workers';
import { afterAll, describe, expect, it } from 'vitest';
import quickJsWasm from '@chronolog/peer-session/quickjs.wasm';
import { createAuthorityEntry } from '@chronolog/peer-session';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import type { Env } from '../src/env';
import { createVersion, servedVersion, storeContent } from '../src/files';
import { route } from '../src/router';
import { GRANT_TTL_MS, PUBLIC_GRANT_TTL_MS, forgetIsolateGrants, grantClock } from '../src/pinned-grants';
import { create, inDO, ownerHeaders, req, type Handle } from './helpers';

/** Count Worker -> DO requests and Worker-side R2 reads while keeping the real object. */
function countedRouter() {
  const calls: string[] = [], reads = { get: 0, head: 0 };
  const files = new Proxy(env.FILES, { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => {
      if (property === 'get' || property === 'head') reads[property]++;
      return value.apply(target, args);
    };
  } });
  const config: Env = { ...env, FILES: files, TENDRIL: {
    idFromName: (name: string) => env.TENDRIL.idFromName(name),
    get: (id: DurableObjectId) => ({ fetch: (request: Request) => {
      calls.push(new URL(request.url).pathname);
      return env.TENDRIL.get(id).fetch(request);
    } }),
  } as unknown as DurableObjectNamespace };
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (work: Promise<unknown>) => { pending.push(work); } };
  return {
    calls, reads,
    async fetch(url: string, init?: RequestInit) {
      const response = await route(new Request(url, init), config, context);
      const body = await response.text();
      await Promise.all(pending.splice(0));
      return { response, body };
    },
  };
}

/** Replace the page object's page and owner budgets with counters; restored by the returned function. */
async function budgets(h: Handle, allowed: boolean) {
  return inDO(h.id, t => {
    const pageRate = t.env.PAGE_RATE, accountRate = t.env.ACCOUNT_RATE, charged = { page: 0, account: 0 };
    t.env.PAGE_RATE = { async limit() { charged.page++; return { success: allowed }; } } as RateLimit;
    t.env.ACCOUNT_RATE = { async limit() { charged.account++; return { success: allowed }; } } as RateLimit;
    return { charged, restore: () => inDO(h.id, t => { t.env.PAGE_RATE = pageRate; t.env.ACCOUNT_RATE = accountRate; }) };
  });
}

async function publishFiles(h: Handle, files: Array<[string, string, string]>) {
  await inDO(h.id, async t => {
    const map = new Map();
    for (const [path, type, text] of files) {
      const stored = await storeContent(t, new TextEncoder().encode(text).buffer as ArrayBuffer, type);
      map.set(path, { path, type, ...stored });
    }
    await createVersion(t, map, null, null, { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
  });
}

// Pinned-file grants last GRANT_TTL_MS per isolate (pinned-grants.ts); `expireGrants` moves their clock past it.
let grantOffset = 0;
grantClock.now = () => Date.now() + grantOffset;
afterAll(() => { grantClock.now = () => Date.now(); });
const expireGrants = () => { grantOffset += GRANT_TTL_MS + 1; };

describe('pinned publication assets', () => {
  it('serves a visit\'s pinned files after one grant check, without charging the page or owner budget', async () => {
    const h = await create();
    await publishFiles(h, [['index.html', 'text/html', '<main>one</main>'], ['app.js', 'text/javascript', 'self.one = 1;']]);
    const router = countedRouter(), budget = await budgets(h, false);
    try {
      for (let i = 0; i < 5; i++) {
        const { response, body } = await router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) });
        expect(response.status).toBe(200);
        expect(body).toBe('self.one = 1;');
        expect(response.headers.get('Cache-Control')).toBe('private, max-age=300');
        expect(response.headers.get('Content-Type')).toBe('text/javascript');
      }
      expect(budget.charged).toEqual({ page: 0, account: 0 });
      expect(router.calls).toEqual(['/claim/publication-files']);
      // Concurrent first requests each check in their own request (a request never awaits another's
      // I/O); the next request uses the kept grant.
      expireGrants();
      router.calls.length = 0;
      const burst = await Promise.all(Array.from({ length: 8 }, () => router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) })));
      expect(burst.map(item => item.response.status)).toEqual(Array(8).fill(200));
      expect(router.calls).toEqual(Array(8).fill('/claim/publication-files'));
      router.calls.length = 0;
      expect((await router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) })).response.status).toBe(200);
      expect(router.calls).toEqual([]);
      // Everything else on the page still charges, and is refused, by the exhausted budget.
      expect((await router.fetch(h.page_url + '_tendril/service', { headers: ownerHeaders(h.page_url) })).response.status).toBe(429);
      expect(budget.charged.page).toBe(1);
    } finally { await budget.restore(); }
  });

  it('answers another isolate of the data center from the shared grant, until it expires', async () => {
    const h = await create(), { app, publish } = await publisher(h);
    try {
      const { version } = await publish('one');
      const router = countedRouter(), asset = `${h.page_url}_publications/${version}/app.js`, headers = ownerHeaders(h.page_url);
      const checks = () => router.calls.filter(path => path === '/claim/publication-files').length;
      expect((await router.fetch(asset, { headers })).response.status).toBe(200);
      forgetIsolateGrants();
      expect((await router.fetch(asset, { headers })).body).toBe('self.release = "one";');
      expect(checks()).toBe(1);
      // The shared grant ends when the isolate's own would
      forgetIsolateGrants();
      expireGrants();
      expect((await router.fetch(asset, { headers })).response.status).toBe(200);
      expect(checks()).toBe(2);
    } finally { await app.close(); }
  });

  it('serves concurrent first requests for the same asset, each in its own request context', async () => {
    // Separate Worker requests (not one test context): a request must never await or read
    // another request's I/O (Workers: "Cannot perform I/O on behalf of a different request").
    const h = await create();
    await publishFiles(h, [['index.html', 'text/html', '<main>one</main>'], ['app.js', 'text/javascript', 'self.burst = 1;'],
      ['app.css', 'text/css', 'main{}']]);
    for (let round = 0; round < 3; round++) {
      expireGrants();
      const paths = Array.from({ length: 12 }, (_, i) => i % 3 === 2 ? 'app.css' : 'app.js');
      const responses = await Promise.all(paths.map(path => req(h.page_url + '_publications/1/' + path)));
      const bodies = await Promise.all(responses.map(response => response.text()));
      expect(responses.map(response => response.status)).toEqual(Array(12).fill(200));
      expect(bodies).toEqual(paths.map(path => path === 'app.css' ? 'main{}' : 'self.burst = 1;'));
    }
  });

  it('answers a repeat request and a revalidation from the cache, never across pages', async () => {
    const [a, b] = [await create(), await create()];
    await publishFiles(a, [['index.html', 'text/html', '<main>a</main>'], ['app.js', 'text/javascript', 'self.page = "a";']]);
    await publishFiles(b, [['index.html', 'text/html', '<main>b</main>'], ['app.js', 'text/javascript', 'self.page = "b";']]);
    const router = countedRouter();
    const first = await router.fetch(a.page_url + '_publications/1/app.js', { headers: ownerHeaders(a.page_url) });
    expect(first.body).toBe('self.page = "a";');
    expect(router.reads.get).toBe(1);
    const again = await router.fetch(a.page_url + '_publications/1/app.js', { headers: ownerHeaders(a.page_url) });
    expect(again.body).toBe('self.page = "a";');
    expect(router.reads.get).toBe(1);
    const etag = first.response.headers.get('ETag')!;
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const revalidated = await router.fetch(a.page_url + '_publications/1/app.js', { headers: { ...ownerHeaders(a.page_url), 'If-None-Match': etag } });
    expect(revalidated.response.status).toBe(304);
    // The same version and path on another page is that page's own file.
    const other = await router.fetch(b.page_url + '_publications/1/app.js', { headers: ownerHeaders(b.page_url) });
    expect(other.body).toBe('self.page = "b";');
    expect(router.reads.get).toBe(2);
  });

  it('denies a cached private asset to a request without authorization', async () => {
    const h = await create();
    await publishFiles(h, [['index.html', 'text/html', '<main>private</main>'], ['app.js', 'text/javascript', 'self.secret = 1;']]);
    const router = countedRouter();
    expect((await router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) })).body).toBe('self.secret = 1;');
    for (const headers of [{}, { Cookie: '__Host-tendril=forged' }] as Record<string, string>[]) {
      const denied = await router.fetch(h.page_url + '_publications/1/app.js', { headers });
      expect(denied.response.status).toBe(302);
      expect(denied.body).not.toContain('secret');
    }
    const wrongKey = h.page_url.replace(/\/s\/[^/]+\//, `/s/${'a'.repeat(26)}/`);
    expect((await router.fetch(wrongKey + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) })).body).not.toContain('secret');
    await inDO(h.id, t => t.db.run('DELETE FROM page_sessions'));
    // The revoked session's grant answers its immutable files until it expires (GRANT_TTL_MS), no longer.
    expect((await router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) })).response.status).toBe(200);
    expireGrants();
    const revoked = await router.fetch(h.page_url + '_publications/1/app.js', { headers: ownerHeaders(h.page_url) });
    expect(revoked.response.status).toBe(302);
    expect(revoked.body).not.toContain('secret');
    expect(router.reads.get).toBe(1);
  });

  it('shares verified public bytes across tendrils and versions while retaining each publication’s response policy', async () => {
    const [a, b, privatePage] = [await create(), await create(), await create()];
    for (const page of [a, b]) {
      await inDO(page.id, t => { t.db.set('open_readers', true); });
      await env.ACCOUNTS!.prepare('UPDATE tendrils SET open_readers = 1, private_log = 0 WHERE id = ?').bind(page.id).run();
    }
    const source = `/* ${crypto.randomUUID()} */ self.shared = 1;`;
    const document: [string, string, string] = ['index.html', 'text/html', '<main>shared</main>'];
    await publishFiles(a, [document, ['app.js', 'text/javascript', source]]);
    await publishFiles(b, [document, ['old.txt', 'text/plain', 'older publication']]);
    await publishFiles(b, [document, ['shared.txt', 'text/plain', source]]);
    await publishFiles(privatePage, [document, ['app.js', 'text/javascript', source]]);

    const router = countedRouter();
    const first = await router.fetch(a.page_url + '_publications/1/app.js');
    expect(first.response.status).toBe(200);
    expect(first.body).toBe(source);
    expect(first.response.headers.get('Content-Type')).toBe('text/javascript');
    expect(first.response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(first.response.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(router.reads.get).toBe(1);

    const second = await router.fetch(b.page_url + '_publications/2/shared.txt', { headers: { Range: 'bytes=0-1' } });
    expect(second.response.status).toBe(206);
    expect(second.body).toBe('/*');
    expect(second.response.headers.get('Content-Type')).toBe('text/plain');
    expect(second.response.headers.get('ETag')).toBe(first.response.headers.get('ETag'));
    expect(second.response.headers.get('X-Tendril-Publication')).toBe('2');
    expect(router.reads.get).toBe(1);

    expect((await router.fetch(b.page_url + '_publications/1/shared.txt')).response.status).toBe(404);
    const privateUrl = privatePage.page_url + '_publications/1/app.js';
    const denied = await router.fetch(privateUrl);
    expect(denied.response.status).toBe(302);
    expect(denied.body).not.toContain(source);
    const own = await router.fetch(privateUrl, { headers: ownerHeaders(privatePage.page_url) });
    expect(own.response.status).toBe(200);
    expect(own.body).toBe(source);
    expect(own.response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(own.response.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(router.reads.get).toBe(2);
  });

  it('keeps pinned HTML and unknown files on their existing paths', async () => {
    const h = await create();
    await publishFiles(h, [['index.html', 'text/html', '<html><head></head><body>doc</body></html>'], ['app.js', 'text/javascript', '1']]);
    const router = countedRouter();
    const html = await router.fetch(h.page_url + '_publications/1/index.html', { headers: ownerHeaders(h.page_url) });
    expect(html.response.status).toBe(200);
    expect(html.response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(router.calls).toEqual(['/page']);
    expect((await router.fetch(h.page_url + '_publications/1/missing.js', { headers: ownerHeaders(h.page_url) })).response.status).toBe(404);
    expect((await router.fetch(h.page_url + '_publications/9/app.js', { headers: ownerHeaders(h.page_url) })).response.status).toBe(404);
  });
});

/** The page's log, opened by its signed-in owner, releasing `<main>text</main>` and an app.js on `main`. */
async function publisher(h: Handle) {
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  const openRead = async () => {
    const { entry, keys } = createAuthorityEntry({
      logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }],
    });
    const result = await host.submitEntries(genesis.logId, { domain: 'authority', items: [{ entry, keys }] });
    expect(result[0]).toMatchObject({ ok: true });
  };
  const hex = async (data: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), x => x.toString(16).padStart(2, '0')).join('');
  const publish = async (text: string) => {
    const files = [['index.html', 'text/html', `<main>${text}</main>`], ['app.js', 'text/javascript', `self.release = ${JSON.stringify(text)};`]] as const;
    const encoded = await Promise.all(files.map(async ([path, type, body]) => {
      const data = new TextEncoder().encode(body);
      return { path, type, data, hash: await hex(data) };
    }));
    const stored = await req(`${h.page_url}_tendril/log/assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assets: encoded.map(f => ({ hash: f.hash, bytes: btoa(String.fromCharCode(...f.data)), type: f.type })) }) });
    expect(stored.status).toBe(200);
    await app.publishRelease({ entry: 'index.html', treeRoot: `cas:sha256-${encoded[0]!.hash}`,
      files: Object.fromEntries(encoded.map(f => [f.path, { hash: f.hash, size: f.data.length, type: f.type }])) });
    return { version: await inDO(h.id, t => servedVersion(t, 'main')) };
  };
  return { app, publish, openRead };
}

describe('withdrawn releases', () => {
  it('stops serving a version whose release the page log withdraws, from the cache and the page path', async () => {
    const h = await create(), { app, publish } = await publisher(h);
    try {
      const receipt = await publish('provisional');
      const router = countedRouter(), asset = `${h.page_url}_publications/${receipt.version}/app.js`;
      expect((await router.fetch(asset, { headers: ownerHeaders(h.page_url) })).body).toBe('self.release = "provisional";');
      await app.unpublishRelease('main');
      expireGrants();
      const withdrawn = await router.fetch(asset, { headers: ownerHeaders(h.page_url) });
      expect(withdrawn.response.status).toBe(404);
      expect(withdrawn.body).not.toContain('provisional');
      const document = await router.fetch(`${h.page_url}_publications/${receipt.version}/index.html`, { headers: ownerHeaders(h.page_url) });
      expect(document.response.status).toBe(404);
    } finally { await app.close(); }
  });

  it('refuses a withdrawn public release after authorization expires while its byte cache stays warm', async () => {
    const h = await create(), { app, publish, openRead } = await publisher(h);
    try {
      await openRead();
      const { version } = await publish('shared provisional release');
      await env.ACCOUNTS!.prepare('UPDATE tendrils SET private_log = 0 WHERE id = ?').bind(h.id).run();
      const router = countedRouter(), asset = `${h.page_url}_publications/${version}/app.js`;
      const served = await router.fetch(asset);
      expect(served.response.status).toBe(200);
      expect(served.response.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(served.body).toBe('self.release = "shared provisional release";');
      expect(router.reads.get).toBe(1);
      await app.unpublishRelease('main');
      grantOffset += PUBLIC_GRANT_TTL_MS + 1;
      const withdrawn = await router.fetch(asset);
      expect(withdrawn.response.status).toBe(404);
      expect(withdrawn.body).not.toContain('shared provisional release');
      expect(router.reads.get).toBe(1);
    } finally { await app.close(); }
  });
});
