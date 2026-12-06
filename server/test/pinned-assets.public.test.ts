import { env } from 'cloudflare:workers';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeSignedOperation,
  genesisLogId, hexToBytes, signOperationCore,
} from '@chronolog/peer-session';
import { encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import type { Env } from '../src/env';
import { reconcileHostEffects } from '../src/control/engine';
import { readControlState } from '../src/control/replay';
import { createVersion, storeContent } from '../src/files';
import { route } from '../src/router';
import { GRANT_TTL_MS, grantClock } from '../src/pinned-grants';
import { CONTROL_LANE } from '../src/traffic-budget';
import { testWrapKey, BASE, api, create, inDO, ownerHeaders, req, type Handle } from './helpers';
import { peerApiJson } from './peer-exchange';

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
      expect((await router.fetch(h.page_url + '_tendril/application', { headers: ownerHeaders(h.page_url) })).response.status).toBe(429);
      expect(budget.charged.page).toBe(1);
    } finally { await budget.restore(); }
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

/** A signed publisher for `h` (owner/administrator/publisher creator key), as in publication-watch. */
async function publisher(h: Handle, send: (payload: { op: unknown; assets: unknown[] }) => Promise<unknown> = payload => peerApiJson(h, 'publication/publish', payload)) {
  const author = await createSigningIdentity();
  const appMeta = await (await api(h, 'GET', 'application')).json() as { hostAttestationKey: string; admissionAccounts: string[] };
  const created = await createLogGenesis({
    creator: { publicKey: author.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, hostPublicKey: appMeta.hostAttestationKey,
  });
  const genesis = structuredClone(created.genesis) as any;
  genesis.initialTopics.$admission = { ...(genesis.initialTopics.$admission as any), admission: {
    hostKey: appMeta.hostAttestationKey, mode: 'attested', accounts: appMeta.admissionAccounts,
    grant: { reader: true, writer: true, administrator: true }, invites: [],
  } };
  const genesisBytes = encodeLogGenesis(genesis);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(genesisBytes), casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200); await init.json();
  const hex = async (data: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), x => x.toString(16).padStart(2, '0')).join('');
  return async (text: string) => {
    const files = [['index.html', 'text/html', `<main>${text}</main>`], ['app.js', 'text/javascript', `self.release = ${JSON.stringify(text)};`]] as const;
    const encoded = await Promise.all(files.map(async ([path, type, body]) => {
      const data = new TextEncoder().encode(body);
      return { path, type, data, hash: await hex(data) };
    }));
    const signed = await signOperationCore({
      version: 1, logId: genesisLogId(genesisBytes), author: hexToBytes(author.publicKey), operationId: text,
      authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html',
        files: encoded.map(f => ({ path: f.path, type: f.type, hash: f.hash, size: f.data.length })), treeRoot: `cas:sha256-${'7'.repeat(64)}` } }],
    }, author.privateKey);
    return send({
      op: authorityRecord(encodeSignedOperation(signed)),
      assets: encoded.map(f => ({ hash: f.hash, bytes: btoa(String.fromCharCode(...f.data)) })),
    });
  };
}

describe('rolled-back publications', () => {
  it('stops serving a version whose release the fold no longer accepts, from the cache and the page path', async () => {
    const h = await create(), publish = await publisher(h);
    const receipt = await publish('provisional') as { version: number };
    const router = countedRouter(), asset = `${h.page_url}_publications/${receipt.version}/app.js`;
    expect((await router.fetch(asset, { headers: ownerHeaders(h.page_url) })).body).toBe('self.release = "provisional";');
    // A late revocation of its author: the fold drops the release from `$publications`.
    const rollBack = (accepted: boolean) => inDO(h.id, async t => {
      const state = await readControlState(t);
      if (!state) throw Error('no control state');
      const folded = accepted ? state : { ...state, control: { ...state.control,
        topics: { ...state.control.topics, $publications: { revision: 0, current: null, history: [] } } } };
      t.transaction(() => reconcileHostEffects(t, folded as typeof state));
    });
    await rollBack(false);
    expireGrants();
    const withdrawn = await router.fetch(asset, { headers: ownerHeaders(h.page_url) });
    expect(withdrawn.response.status).toBe(404);
    expect(withdrawn.body).not.toContain('provisional');
    const document = await router.fetch(`${h.page_url}_publications/${receipt.version}/index.html`, { headers: ownerHeaders(h.page_url) });
    expect(document.response.status).toBe(404);
    // A later fold that accepts the release again restores it.
    await rollBack(true);
    expireGrants();
    expect((await router.fetch(asset, { headers: ownerHeaders(h.page_url) })).body).toBe('self.release = "provisional";');
  });
});

describe('publication warming', () => {
  it('warms a just-accepted publication\'s pinned assets, so its first visit reads no R2', async () => {
    const h = await create(), router = countedRouter();
    const publish = await publisher(h, async payload => {
      const { response, body } = await router.fetch(new URL(`${h.api}/peers/publication`, BASE).href, { method: 'POST',
        headers: { Authorization: `Bearer ${h.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'publish', ...payload }) });
      expect(response.status, body).toBe(200);
      expect(response.headers.get('X-Tendril-Publication-Accepted')).toBe('1');
      return JSON.parse(body);
    });
    const receipt = await publish('warm') as { version: number };
    // The publish's background work (awaited by the counted router) read the asset once; the HTML is the page object's.
    expect(router.reads.get).toBe(1);
    const first = await router.fetch(`${h.page_url}_publications/${receipt.version}/app.js`, { headers: ownerHeaders(h.page_url) });
    expect(first.body).toBe('self.release = "warm";');
    expect(router.reads.get).toBe(1);
  });

  it('a publication read warms nothing', async () => {
    const h = await create(), publish = await publisher(h);
    await publish('read-only');
    const router = countedRouter();
    const { response } = await router.fetch(new URL(`${h.api}/peers/publication`, BASE).href, { method: 'POST',
      headers: { Authorization: `Bearer ${h.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'read' }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Tendril-Publication-Accepted')).toBeNull();
    expect(router.reads.get).toBe(0);
  });
});

describe('agent control sync', () => {
  it('passes on the control lane while the page budget is exhausted, within the per-principal allowance', async () => {
    const h = await create(), signer = await createSigningIdentity();
    const created = await createLogGenesis({ privateLog: true, creator: { publicKey: signer.publicKey, wrapKey: testWrapKey() } });
    const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(h.page_url).origin },
      body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes), casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
    });
    expect(init.status).toBe(200);
    const body = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] });
    const sync = () => api(h, 'POST', 'sync/control', body.slice(), { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' });
    const budget = await budgets(h, false);
    try {
      const generic = await api(h, 'GET', 'application');
      expect(generic.status).toBe(429);
      expect(await generic.json()).toMatchObject({ error: { code: 'page_rate_limited' } });
      for (let i = 0; i < CONTROL_LANE.perPrincipal.burst; i++) {
        const synced = await sync();
        expect(synced.status).toBe(200); await synced.arrayBuffer();
      }
      const spent = await sync();
      expect(spent.status).toBe(429);
      expect(Number(spent.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    } finally { await budget.restore(); }
  });
});
