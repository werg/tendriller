import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { build } from '../../scripts/lib/esbuild.ts';
import { sdkGraph } from '../../scripts/lib/sdk-graph.ts';
import { ownedTempDir } from '../../scripts/lib/owned-temp-dir.ts';

// Run the actual compiled service worker against browser-like Cache and Client
// APIs. Each test controls publication, clients, connectivity and worker restart.
const built = await build({ entryPoints: [new URL('../src/sw.ts', import.meta.url).pathname], bundle: true, format: 'iife', platform: 'browser', write: false });
const scope = 'https://page.example/t/page/s/key/';
const absolute = (path: string): string => new URL(path, scope).href;
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
const cacheName = (id: string): string => `tendril-publication:${encodeURIComponent(scope)}:${id}`;
const json = (value: unknown): Response => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

interface SwPublication {
  id: string;
  base: string;
  entry: string;
  runtime: { id: string; version: string; base: string };
  assets: Array<{ path: string; sha256: string; type: string }>;
}

interface SwRelease {
  publication: SwPublication;
  resources: Map<string, () => Response | { type: string; status: number; ok: boolean; headers: Headers; clone(): unknown }>;
  html: string;
  onDemand: Array<{ url: string; sha256: string; type: string }>;
}

function release(id: string, runtimeId = id, lazyResources: Record<string, string> = {}): SwRelease {
  const hash = sha(`runtime-${runtimeId}`);
  const base = absolute(`_publications/${id}/`);
  const runtimeBase = absolute(`_tendril/runtime/${hash}/`);
  const sources: Record<string, string> = { 'index.html': `source-${id}`, 'app.js': `app-${id}`, 'lazy.js': `lazy-${id}`, 'styles.css': `style-${id}` };
  const assets = Object.entries(sources).map(([path, body]) => ({
    path, sha256: sha(body), type: path.endsWith('html') ? 'text/html' : path.endsWith('css') ? 'text/css' : 'text/javascript',
  }));
  const publication: SwPublication = { id, base, entry: 'index.html', runtime: { id: hash, version: '0.2.0-rc.1', base: runtimeBase }, assets };
  const html = `<!doctype html><script>window.__TENDRIL__=${JSON.stringify({ publication })};</script><h1>${id}</h1>`;
  const resources = new Map<string, () => Response | { type: string; status: number; ok: boolean; headers: Headers; clone(): unknown }>(
    Object.entries(sources).map(([path, body]) => [new URL(path, base).href, () => new Response(path === 'index.html' ? html : body, { headers: { 'X-Tendril-Publication': id } })]),
  );
  const onDemand = Object.entries(lazyResources).map(([name, body]) => ({ url: `_tendril/assets/${sha(body)}/${name}`, sha256: sha(body), type: 'application/octet-stream' }));
  for (const [name, body] of Object.entries(lazyResources)) resources.set(absolute(`_tendril/assets/${sha(body)}/${name}`), () => new Response(body));
  resources.set(runtimeBase + 'manifest.json', () => json({ id: hash, version: '0.2.0-rc.1', assets: [{ path: 'tendril.js', preload: true, sha256: sha(`runtime-${runtimeId}`), type: 'text/javascript' }], resources: onDemand }));
  resources.set(runtimeBase + 'tendril.js', () => new Response(`runtime-${runtimeId}`));
  return { publication, resources, html, onDemand };
}

function network(first: SwRelease) {
  let current = first, online = true;
  const resources = new Map(first.resources);
  const calls: string[] = [];
  return {
    calls, resources,
    set current(value: SwRelease) { current = value; for (const [url, respond] of value.resources) resources.set(url, respond); },
    set online(value: boolean) { online = value; },
    async fetch(request: string | Request, _init?: RequestInit): Promise<Response> {
      const url = typeof request === 'string' ? request : request.url;
      calls.push(url);
      if (!online) throw new TypeError('offline');
      if (url === scope + '_tendril/info') return json({ id: 'page', publication: current.publication });
      if (url === scope) return new Response(current.html);
      return (resources.get(url)?.() as Response) || json({ live: calls.length });
    },
  };
}

interface WorkerOptions {
  beforePut?: (name: string, url: string, response: Response) => unknown;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  respond?: (data: { t?: string }, ports: Array<{ postMessage(v: unknown): void }>) => unknown;
}

interface SwEvent {
  waitUntil: (promise: Promise<unknown>) => void;
  respondWith: (promise: Promise<Response>) => void;
  request?: { url: string; method: string; headers: Headers; mode: string; cache?: string };
  clientId?: string;
  replacesClientId?: string;
  resultingClientId?: string;
  data?: SwMessageData;
  source?: { id: string; url: string };
  ports?: Array<{ postMessage(value: SwMessageReply): void }>;
}
interface SwMessageData {
  t: string;
  publication?: SwPublication;
  offline?: { loaded: string[] };
  releaseId?: string;
  files?: Array<{ path: string; bytes: Uint8Array; type: string }>;
}
interface SwMessageReply {
  t?: string;
  id?: string;
  status?: string;
  error?: { code: string; message: string };
}
interface SwFetchEventExtra {
  cache?: string;
}

async function worker(
  net: { fetch(request: string | Request, init?: RequestInit): Promise<Response> },
  stores = new Map<string, Map<string, Response>>(),
  clients = new Map<string, string>(),
  { beforePut, timers = { setTimeout, clearTimeout }, respond }: WorkerOptions = {},
) {
  const listeners = new Map<string, (event: SwEvent) => void>();
  const sent: Array<{ id: string; data: { t?: string } }> = [];
  const background: Array<Promise<unknown>> = [];
  const key = (request: string | Request): string => typeof request === 'string' ? request : request.url;
  const caches = {
    async open(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      const entries = stores.get(name)!;
      return {
        async match(request: string | Request) { return entries.get(key(request))?.clone(); },
        async put(request: string | Request, response: Response) { await beforePut?.(name, key(request), response.clone()); entries.set(key(request), response.clone()); },
        async delete(request: string | Request) { return entries.delete(key(request)); },
        async keys() { return [...entries.keys()].map(url => new Request(url)); },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name: string) { return stores.delete(name); },
  };
  runInNewContext(built.outputFiles[0].text, {
    URL, Response, Request, Headers, MessageChannel, AbortController, ArrayBuffer, Uint8Array, crypto: webcrypto, caches, fetch: net.fetch, ...timers,
    self: {
      registration: { scope }, skipWaiting() {},
      addEventListener(type: string, fn: (event: SwEvent) => void) { listeners.set(type, fn); },
      clients: {
        async claim() {},
        async matchAll() {
          return [...clients].map(([id, url]) => ({
            id, url,
            postMessage(data: { t?: string }, ports?: Array<{ postMessage(v: unknown): void }>) {
              sent.push({ id, data });
              respond?.(data, ports ?? []);
            },
          }));
        },
        async get(id: string) {
          return { id, url: clients.get(id) ?? scope, postMessage(data: { t?: string }) { sent.push({ id, data }); } };
        },
      },
    },
  });
  async function dispatch(type: string, properties: Partial<SwEvent> = {}): Promise<Response> {
    const pending: Array<Promise<unknown>> = [];
    let response: Promise<Response> | undefined;
    listeners.get(type)!({
      ...properties,
      waitUntil(promise: Promise<unknown>) { pending.push(promise); background.push(promise); },
      respondWith(promise: Promise<Response>) { response = promise; },
    });
    const result = response === undefined && type === 'fetch' ? await net.fetch(properties.request as unknown as Request) : await response!;
    while (pending.length) await Promise.all(pending.splice(0));
    return result;
  }
  return {
    stores, clients, sent, caches,
    install: () => dispatch('install'),
    activate: () => dispatch('activate'),
    async announce(clientId: string, publication: SwPublication, replies?: SwMessageReply[], documentPath = publication.entry) {
      const url = new URL(documentPath.split('/').map(encodeURIComponent).join('/'), publication.base).href;
      clients.set(clientId, url);
      await dispatch('message', {
        data: { t: 'publication', publication }, source: { id: clientId, url },
        ports: replies ? [{ postMessage(value: SwMessageReply) { replies.push(structuredClone(value)); } }] : [],
      });
    },
    request: (path: string, clientId = 'a', navigation = false, extra: SwFetchEventExtra = {}) =>
      dispatch('fetch', {
        request: { url: absolute(path), method: 'GET', headers: new Headers(), mode: navigation ? 'navigate' : 'cors', ...extra },
        clientId: navigation ? '' : clientId, replacesClientId: navigation ? clientId : '', resultingClientId: navigation ? clientId : '',
      }),
    message: (clientId: string, data: SwMessageData, replies?: SwMessageReply[]) =>
      dispatch('message', {
        data, source: { id: clientId, url: scope },
        ports: replies ? [{ postMessage(value: SwMessageReply) { replies.push(structuredClone(value)); } }] : [],
      }),
    refresh: (clientId: string) => dispatch('message', { data: { t: 'publication_refresh' }, source: { id: clientId, url: scope }, ports: [] }),
  };
}

test('publication readiness waits for the complete graph and final metadata commits', { timeout: 5000 }, async () => {
  const a = release('1'), net = network(a), replies: SwMessageReply[] = [];
  const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const proceed = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let completeWrites = 0;
  const sw = await worker(net, new Map(), new Map(), {
    async beforePut(name, _url, response) {
      if (name !== 'tendril-metadata' || !(await response.json() as { complete: string[] }).complete.includes(a.publication.id)) return;
      const stage = completeWrites++;
      reached[stage].resolve();
      await proceed[stage].promise;
    },
  });
  const pending = sw.announce('a', a.publication, replies);
  await reached[0].promise;
  assert.ok(await (await sw.caches.open(cacheName('1'))).match(a.publication.base + 'index.html'));
  assert.deepEqual(replies, [], 'visible asset bytes do not acknowledge an uncommitted graph');
  proceed[0].resolve();
  await reached[1].promise;
  assert.deepEqual(replies, [], 'cleanup metadata must also be committed before acknowledgement');
  proceed[1].resolve();
  await pending;
  assert.deepEqual(replies, [{ t: 'publication', id: '1', status: 'ready' }]);
  net.online = false;
  const restarted = await worker(net, sw.stores, sw.clients);
  assert.match(await (await restarted.request(a.publication.base + 'index.html', 'a', true)).text(), /<h1>1<\/h1>/);
});

test('publication readiness reports graph validation and saving failures', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), replies: SwMessageReply[] = [];
  await sw.announce('a', { ...a.publication, entry: '../outside.html' }, replies);
  assert.deepEqual(replies, [{ t: 'publication', id: '1', status: 'error', error: {
    code: 'invalid_publication', message: 'A client and valid publication manifest are required.',
  } }]);
  assert.equal(net.calls.length, 0);
  replies.length = 0;
  net.resources.set(a.publication.base + 'app.js', () => new Response('changed bytes'));
  await sw.announce('a', a.publication, replies);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, '1');
  assert.equal(replies[0].status, 'error');
  assert.equal(replies[0].error?.code, 'publication_save_failed');
  assert.match(replies[0].error?.message ?? '', /integrity mismatch/);
  net.online = false;
  assert.equal((await sw.request(a.publication.base + 'index.html', 'a', true)).status, 503);
});

test('open A and newly published B keep complete independent asset graphs offline', async () => {
  const a = release('1'), b = release('2'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b;
  await sw.install(); await sw.announce('b', b.publication);
  assert.equal(sw.stores.has(cacheName('1')), true, 'active A must survive publication B');
  net.online = false;
  const pairs: Array<[string, SwRelease]> = [['a', a], ['b', b]];
  for (const [client, item] of pairs) {
    for (const [file, value] of [['app.js', 'app-'], ['lazy.js', 'lazy-'], ['styles.css', 'style-']])
      assert.equal(await (await sw.request(item.publication.base + file, client)).text(), value + item.publication.id);
    assert.equal(await (await sw.request(item.publication.runtime.base + 'tendril.js', client)).text(), `runtime-${item.publication.id}`);
    assert.match(await (await sw.request('', client, true)).text(), /<h1>2<\/h1>/);
    assert.match(await (await sw.request(item.publication.base, client, true)).text(), new RegExp(`<h1>${item.publication.id}</h1>`));
  }
});

test('a saved release opens immediately and its navigation refreshes the saved document for the next launch', async () => {
  const a = release('1'), documentPath = 'index.html', url = a.publication.base + documentPath;
  const page = (revision: string) => `<!doctype html><script>window.__TENDRIL__=${JSON.stringify({
    publication: a.publication, documentPath, application: { id: 'peer-history' },
  })};</script><h1>Peer application</h1><p>${revision}</p>`;
  let html = page('original');
  const headers = { 'X-Tendril-Publication': '1', 'Cache-Control': 'private, no-cache', 'Content-Type': 'text/html' };
  a.resources.set(url, () => new Response(html, { headers }));
  const net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  const cache = await sw.caches.open(cacheName('1'));
  assert.equal(await (await cache.match(url))!.text(), html);
  const previous = html;
  html = page('replacement');
  const before = net.calls.length;
  assert.equal(await (await sw.request(url, 'a', true)).text(), previous, 'stale-while-revalidate: the saved document opens first');
  assert.deepEqual(net.calls.slice(before), [url], 'refresh reuses navigation without discovery or asset fetches');
  assert.equal(await (await cache.match(url))!.text(), html, 'the background response refreshes the next launch');
  assert.equal(await (await sw.request(url, 'a', true)).text(), html);

  net.online = false;
  const restarted = await worker(net, sw.stores, sw.clients);
  assert.equal(await (await restarted.request('', 'a', true)).text(), html);
  assert.equal(await (await restarted.request(url, 'a', true)).text(), html);
  assert.equal(await (await restarted.request(a.publication.base + 'app.js', 'a')).text(), 'app-1');
});

test('a sign-in redirect or 401 keeps the saved release and tells the page its session expired', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), url = a.publication.base + 'index.html';
  await sw.install(); await sw.announce('a', a.publication);
  const cache = await sw.caches.open(cacheName('1'));
  const responses: Array<() => Response | { type: string; status: number; ok: boolean; headers: Headers; clone(): unknown }> = [
    () => new Response(null, { status: 302, headers: { Location: 'https://accounts.example/auth/page' } }),
    () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), clone() { return this; } }),
    () => new Response(null, { status: 401 }),
  ];
  for (const response of responses) {
    net.resources.set(url, response);
    sw.sent.length = 0;
    assert.match(await (await sw.request(url, 'a', true)).text(), /<h1>1<\/h1>/, 'the saved document opens immediately');
    assert.ok(await cache.match(url), 'an expired session never drops the saved document');
    assert.deepEqual(sw.sent.map(entry => entry.data.t), ['session_expired']);
    assert.match(await (await sw.request(url, 'a', true)).text(), /<h1>1<\/h1>/, 'the next launch still opens locally: no reload loop');
    sw.sent.length = 0;
    await sw.announce('a', a.publication);
    assert.deepEqual(sw.sent.map(entry => entry.data.t).filter(t => t !== 'publication_request'), ['session_expired']);
  }
  net.resources.set(url + '?_tendril_signin=1', () => new Response(null, { status: 302, headers: { Location: 'https://accounts.example/auth/page' } }));
  assert.equal((await sw.request(url + '?_tendril_signin=1', 'a', true)).status, 302);
  net.resources.set(url, a.resources.get(url)!);
});

test('a copy saved for a visitor without an account asks the host first, and nobody\'s sign-in expired', async () => {
  const a = release('1'), url = a.publication.base + 'index.html';
  interface SavedViewerConfig {
    viewerRole: string;
    signedOut?: boolean;
  }
  const page = (config: SavedViewerConfig) => () => new Response(
    `<script>window.__TENDRIL__=${JSON.stringify({ publication: a.publication, documentPath: 'index.html', ...config })};</script><h1>${JSON.stringify(config)}</h1>`,
    { headers: { 'X-Tendril-Publication': '1', 'Content-Type': 'text/html' } },
  );
  const redirect = () => new Response(null, { status: 302, headers: { Location: 'https://service.example/auth/page?silent=1' } });
  const cases: Array<readonly [SavedViewerConfig, boolean]> = [
    [{ viewerRole: 'guest', signedOut: true }, true],
    [{ viewerRole: 'guest' }, true],
    [{ viewerRole: 'guest', signedOut: false }, false],
    [{ viewerRole: 'owner' }, false],
  ];
  for (const [saved, asks] of cases) {
    a.resources.set(url, page(saved));
    const net = network(a), sw = await worker(net);
    await sw.install(); await sw.announce('a', a.publication);
    net.resources.set(url, redirect);
    sw.sent.length = 0;
    const answer = await sw.request(url, 'a', true);
    assert.equal(answer.status, asks ? 302 : 200, JSON.stringify(saved));
    assert.deepEqual(sw.sent.map(entry => entry.data.t), asks ? [] : ['session_expired'], JSON.stringify(saved));
    net.resources.set(url, () => new Response('down', { status: 503 }));
    assert.equal((await sw.request(url, 'a', true)).status, 200, 'a failing host leaves the copy usable');
    net.online = false;
    assert.equal((await sw.request(url, 'a', true)).status, 200, 'and it opens offline');
  }
});

test('403, 404 or 410 drops the saved document and asks the page to reload', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), url = a.publication.base + 'index.html';
  await sw.install(); await sw.announce('a', a.publication);
  const cache = await sw.caches.open(cacheName('1'));
  for (const status of [403, 404, 410]) {
    await sw.announce('a', a.publication);
    assert.ok(await cache.match(url));
    net.resources.set(url, () => new Response('This page is unavailable pending review.', { status }));
    assert.match(await (await sw.request(url, 'a', true)).text(), /<h1>1<\/h1>/, 'the saved document still opens immediately');
    assert.equal(await cache.match(url), undefined, 'the saved document is dropped');
    assert.equal(JSON.stringify(sw.sent.at(-1)), JSON.stringify({ id: 'a', data: { t: 'navigation_stale' } }));
    assert.equal((await sw.request(url, 'a', true)).status, status, 'the next navigation reaches the host');
    net.resources.set(url, a.resources.get(url)!);
  }
});

test('forgetting this page\'s data drops every saved release, the registry and the share inbox', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), url = a.publication.base + 'index.html';
  await sw.install(); await sw.announce('a', a.publication);
  await (await sw.caches.open(`tendril-share-inbox:${encodeURIComponent(scope)}`)).put(scope + '_tendril/share-inbox/x/meta.json', json({}));
  const replies: SwMessageReply[] = [];
  await sw.message('a', { t: 'forget' }, replies);
  assert.deepEqual(replies, [{ t: 'forget', status: 'done' }]);
  assert.deepEqual([...sw.stores.keys()].filter(name => name !== 'tendril-metadata'), []);
  assert.equal(await (await sw.caches.open('tendril-metadata')).match(absolute('_tendril/publications')), undefined);
  net.online = false;
  assert.equal((await sw.request(url, 'a', true)).status, 503, 'nothing of this page remains to open offline');
});

test('navigation refresh requires a matching publication and declared document and respects no-store', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), url = a.publication.base + 'index.html';
  await sw.install(); await sw.announce('a', a.publication);
  const cache = await sw.caches.open(cacheName('1')), saved = await (await cache.match(url))!.text();
  for (const [documentPath, publicationId, cacheControl] of [
    ['index.html', '2', 'private, no-cache'],
    ['app.js', '1', 'private, no-cache'],
    ['missing.html', '1', 'private, no-cache'],
    ['index.html', '1', 'private, no-store'],
  ]) {
    const html = `<script>window.__TENDRIL__=${JSON.stringify({ publication: a.publication, documentPath })};</script>Unsaved`;
    net.resources.set(url, () => new Response(html, { headers: { 'X-Tendril-Publication': publicationId, 'Cache-Control': cacheControl } }));
    assert.equal(await (await sw.request(url, 'a', true)).text(), saved, 'the saved document opens; the response only revalidates');
    assert.equal(await (await cache.match(url))!.text(), saved);
    assert.equal(await (await cache.match(a.publication.base + 'app.js'))!.text(), 'app-1');
    assert.equal(await cache.match(a.publication.base + 'missing.html'), undefined);
  }
});

test('cleanup removes a publication only after all its clients leave', async () => {
  const a = release('1'), b = release('2'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b; await sw.install(); await sw.announce('b', b.publication);
  sw.clients.delete('a'); await sw.install();
  assert.equal(sw.stores.has(cacheName('1')), false);
  assert.equal(sw.stores.has(cacheName('2')), true);
});

test('unannounced active clients prevent cleanup until their publication is known', async () => {
  const a = release('1'), b = release('2'), net = network(a), sw = await worker(net);
  await sw.install(); sw.clients.set('unknown', scope);
  net.current = b; await sw.install();
  assert.equal(sw.stores.has(cacheName('1')), true);
  assert.deepEqual(sw.sent.map(item => item.id), ['unknown']);
  await sw.announce('unknown', b.publication);
  assert.equal(sw.stores.has(cacheName('1')), false);
});

test('live API responses and undeclared resources never gain offline cache access', async () => {
  const a = release('1'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  const paths = ['_tendril/info', '_tendril/sync/control', '%5Ftendril/session', '_tendril/future-api', 'api/private', 'app.js', a.publication.base + 'not-declared.js', a.publication.base + 'app.js?mutable=1'];
  for (const path of paths) {
    const before = net.calls.length;
    await sw.request(path);
    await sw.request(path);
    assert.equal(net.calls.length, before + 2, `${path} must reach the network on every read`);
  }
  net.online = false;
  for (const path of paths) await assert.rejects(sw.request(path), /offline/);
});

test('no-store and mismatched bytes never become saved publication assets', async () => {
  for (const response of [() => new Response('app-1', { headers: { 'Cache-Control': 'private, no-store' } }), () => new Response('unexpected source')]) {
    const a = release('1'), net = network(a), sw = await worker(net);
    net.resources.set(a.publication.base + 'app.js', response);
    await sw.install();
    assert.equal(await (await sw.caches.open(cacheName('1'))).match(a.publication.base + 'app.js'), undefined);
    net.online = false;
    await assert.rejects(sw.request(a.publication.base + 'app.js'), /offline/);
    assert.equal((await sw.request('', 'new', true)).status, 503, 'incomplete graph cannot become the offline navigation target');
  }
});

test('declared lazy runtime resources retain A/B identity and cache only after use', async () => {
  const a = release('1', '1', { 'model.bin': 'model A', 'engine.js': 'shared engine' });
  const b = release('2', '2', { 'model.bin': 'model B', 'engine.js': 'shared engine' });
  const net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b; await sw.install(); await sw.announce('b', b.publication);
  assert.equal(net.calls.some(url => url.includes('/_tendril/assets/')), false, 'install does not download optional models');
  const pairs: Array<[string, SwRelease, string]> = [['a', a, 'model A'], ['b', b, 'model B']];
  for (const [client, item, value] of pairs) {
    assert.equal(await (await sw.request(item.onDemand[0].url, client)).text(), value);
  }
  await sw.request(a.onDemand[1].url, 'a');
  sw.clients.delete('a'); await sw.install();
  assert.equal(sw.stores.has(cacheName('1')), false);
  net.online = false;
  const restarted = await worker(net, sw.stores, sw.clients);
  assert.equal(await (await restarted.request(b.onDemand[0].url, 'b')).text(), 'model B');
  assert.equal(await (await restarted.request(b.onDemand[1].url, 'b')).text(), 'shared engine', 'shared resource belongs to each declaring publication');
  await assert.rejects(restarted.request(a.onDemand[0].url, 'b'), /offline/);
});

test('lazy resources reject changed bytes, respect no-store, and leave undeclared routes uncached', async () => {
  const a = release('1', '1', { 'model.bin': 'model A' }), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  const url = absolute(a.onDemand[0].url);
  net.resources.set(url, () => new Response('different model'));
  await assert.rejects(sw.request(url), /integrity mismatch/);
  assert.equal(await (await sw.caches.open(cacheName('1'))).match(url), undefined);
  net.resources.set(url, () => new Response('model A', { headers: { 'Cache-Control': 'no-store' } }));
  assert.equal(await (await sw.request(url)).text(), 'model A');
  assert.equal(await (await sw.caches.open(cacheName('1'))).match(url), undefined);
  const undeclared = `_tendril/assets/${sha('unrelated')}/private.bin`;
  assert.notEqual(await (await sw.request(undeclared)).text(), await (await sw.request(undeclared)).text());
  net.online = false;
  await assert.rejects(sw.request(url), /offline/);
  await assert.rejects(sw.request(undeclared), /offline/);
});

test('offline root navigation uses the declared HTML entry even when index.html also exists', async () => {
  for (const entry of ['app.html', 'pages/home.html']) {
    const a = release('1');
    a.publication.entry = entry;
    const entryHtml = `<!doctype html><script>window.__TENDRIL__=${JSON.stringify({ publication: a.publication })};</script><h1>declared: ${entry}</h1>`;
    a.publication.assets.push({ path: entry, sha256: sha(entryHtml), type: 'text/html' });
    a.resources.set(new URL(entry, a.publication.base).href, () => new Response(entryHtml, { headers: { 'X-Tendril-Publication': '1' } }));
    a.html = entryHtml;
    const net = network(a), initial = await worker(net);
    await initial.install(); await initial.announce('a', a.publication);
    net.online = false;
    const resumed = await worker(net, initial.stores, initial.clients);
    assert.equal(await (await resumed.request('', 'a', true)).text(), entryHtml);
    assert.equal(await (await resumed.request(a.publication.base, 'a', true)).text(), entryHtml);
    assert.equal((await (await resumed.request('index.html', 'a', true)).text()).includes('<h1>1</h1>'), true);
    assert.equal((await resumed.request('pages/', 'a', true)).status, 503,
      'explicit nested directory navigation must not borrow the publication entry');
  }
});

test('pinned and ordinary directory navigation resolves only declared index files with equivalent URL encoding', async () => {
  const a = release('1'), b = release('2'), directory = 'notes & charts/question ? # 100%/';
  const encode = (path: string) => path.split('/').map(encodeURIComponent).join('/');
  for (const item of [a, b]) for (const path of ['docs/index.html', directory + 'index.html']) {
    const body = `${item.publication.id}: ${path}`;
    item.publication.assets.push({ path, sha256: sha(body), type: 'text/html' });
    item.resources.set(item.publication.base + encode(path), () => new Response(body, { headers: { 'X-Tendril-Publication': item.publication.id } }));
  }
  const net = network(a), sw = await worker(net); await sw.install(); await sw.announce('a', a.publication);
  net.current = b; await sw.install(); await sw.announce('b', b.publication); net.online = false;
  const pairs: Array<[string, SwRelease]> = [['a', a], ['b', b]];
  for (const [client, item] of pairs) {
    for (const base of ['', item.publication.base]) {
      const id = base ? item.publication.id : b.publication.id;
      assert.equal(await (await sw.request(base + 'docs/', client, true)).text(), `${id}: docs/index.html`);
      for (const path of [encode(directory), encode(directory + 'index.html').replace(/%[0-9A-F]{2}/g, part => part.toLowerCase())])
        assert.equal(await (await sw.request(base + path, client, true)).text(), `${id}: ${directory}index.html`);
      for (const path of ['missing/', 'docs', 'docs/missing.html', 'bad%escape/'])
        assert.equal((await sw.request(base + path, client, true)).status, 503, `No implicit page fallback for ${path}`);
    }
  }
  assert.equal(await (await sw.request(a.publication.base + 'docs/', 'b', true)).text(), '1: docs/index.html');
});

test('a delayed older navigation cannot rewind latest, while a later intentional rollback can', { timeout: 20000 }, async () => {
  const a = release('1'), b = release('2'), net = network(a), originalFetch = net.fetch;
  const requested = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let holdFirst = true;
  net.fetch = async request => {
    const response = await originalFetch(request);
    if ((typeof request === 'string' ? request : request.url) === scope && holdFirst) {
      holdFirst = false; requested.resolve(); await resume.promise;
    }
    return response;
  };
  const sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  const old = sw.request('', 'old', true); await requested.promise;
  net.current = b;
  assert.match(await (await sw.request('', 'new', true)).text(), /<h1>1<\/h1>/);
  assert.match(await (await sw.request('', 'next', true)).text(), /<h1>2<\/h1>/);
  resume.resolve(); assert.match(await (await old).text(), /<h1>1<\/h1>/);
  net.online = false;
  assert.match(await (await sw.request('', 'fresh', true)).text(), /<h1>2<\/h1>/, 'late old response does not become latest');
  net.online = true;
  await sw.request(a.publication.base + 'index.html', 'pinned', true);
  net.online = false;
  assert.match(await (await sw.request('', 'fresh', true)).text(), /<h1>2<\/h1>/);
  net.online = true; net.current = a;
  await sw.request('', 'rollback', true);
  net.online = false;
  const restarted = await worker(net, sw.stores, sw.clients);
  assert.match(await (await restarted.request('', 'fresh', true)).text(), /<h1>1<\/h1>/, 'intentional rollback persists across worker restart');
});

test('explicit publication refresh and reload navigations prefer fresh network HTML and fall back offline', async () => {
  const a = release('1'), b = release('2'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b;
  assert.match(await (await sw.request('', 'swr', true)).text(), /<h1>1<\/h1>/);
  net.current = a; await sw.announce('a', a.publication);
  net.current = b;
  assert.match(await (await sw.request('', 'a', true, { cache: 'reload' })).text(), /<h1>2<\/h1>/);
  net.current = a; await sw.announce('b', a.publication);
  net.current = b;
  await sw.refresh('b');
  assert.match(await (await sw.request('', 'b', true)).text(), /<h1>2<\/h1>/);
  net.online = false;
  assert.match(await (await sw.request('', 'b', true, { cache: 'reload' })).text(), /<h1>2<\/h1>/);
});

test('a refresh navigation with a saved copy opens it after the deadline when the network stalls', { timeout: 5000 }, async () => {
  const a = release('1'), b = release('2'), net = network(a);
  let stall = false;
  const stalling = {
    async fetch(request: string | Request) {
      const url = typeof request === 'string' ? request : request.url;
      if (stall && url === scope) await new Promise(resolve => setTimeout(resolve, 300));
      return net.fetch(request);
    },
  };
  const timers = {
    setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) =>
      setTimeout(fn, ms === 3000 ? 20 : ms, ...rest)) as typeof setTimeout,
    clearTimeout,
  };
  const sw = await worker(stalling, new Map(), new Map(), { timers });
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b; stall = true;
  assert.match(await (await sw.request('', 'a', true, { cache: 'reload' })).text(), /<h1>1<\/h1>/, 'the saved release opens instead of waiting on the stalled network');
  stall = false;
  assert.match(await (await sw.request('', 'a', true, { cache: 'reload' })).text(), /<h1>2<\/h1>/, 'a prompt network answer still wins');
});

test('peer-recovered assets are served only for a SHA-256 declared by a retained manifest', async () => {
  const a = release('1'), net = network(a);
  let offer = 'evil';
  const respond = (data: { t?: string }, ports: Array<{ postMessage(v: unknown): void }>) => {
    if (data?.t !== 'p2p_asset_request') return;
    const bytes = new TextEncoder().encode(offer).buffer;
    ports[0]?.postMessage({ ok: true, bytes, type: 'text/javascript' });
  };
  const clients = new Map<string, string>();
  const sw = await worker(net, new Map(), clients, { respond });
  await sw.install(); await sw.announce('a', a.publication);
  const unknown = absolute('_publications/unknown/app.js');
  const pinned = absolute('_publications/1/app.js');
  net.resources.set(unknown, () => new Response('gone', { status: 404 }));
  net.resources.set(pinned, () => new Response('gone', { status: 404 }));
  sw.stores.get(cacheName('1'))!.delete(pinned);
  const refused = await sw.request('_publications/unknown/app.js');
  assert.equal(refused.status, 404, 'a path with no retained manifest never accepts peer bytes');
  const tampered = await sw.request('_publications/1/app.js');
  assert.equal(tampered.status, 404, 'bytes that do not match the declared digest are refused');
  offer = 'app-1';
  const recovered = await sw.request('_publications/1/app.js');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('X-Tendril-Source'), 'p2p');
  assert.equal(await recovered.text(), 'app-1');
});

test('a restarted worker asks the page for its private release again, and a public on-demand asset still loads through it', { timeout: 10_000 }, async () => {
  const a = release('1'), net = network(a), releaseId = sha('private');
  const files = [{ path: 'chunk.mjs', bytes: new TextEncoder().encode('private chunk'), type: 'text/javascript' }];
  const clients = new Map<string, string>();
  let asked = 0, sw: Awaited<ReturnType<typeof worker>>;
  const respond = (data: { t?: string; releaseId?: string }, ports: Array<{ postMessage(v: unknown): void }>) => {
    if (data.t !== 'private_remount' || data.releaseId !== releaseId) return;
    asked++;
    void sw.message('a', { t: 'private_mount', releaseId, files }).then(() => ports[0]?.postMessage({ ok: true }));
  };
  const stores = new Map<string, Map<string, Response>>();
  sw = await worker(net, stores, clients, { respond });
  await sw.install(); await sw.announce('a', a.publication);
  await sw.message('a', { t: 'private_mount', releaseId, files });
  const path = `_tendril/private/${releaseId}/chunk.mjs`;
  assert.equal(await (await sw.request(path)).text(), 'private chunk');
  assert.equal(asked, 0);

  sw = await worker(net, stores, clients, { respond }); // the browser stopped the idle worker; its memory is gone
  const both = await Promise.all([sw.request(path), sw.request(path)]);
  assert.deepEqual(await Promise.all(both.map(response => response.text())), ['private chunk', 'private chunk']);
  assert.equal(asked, 1, 'requests at once share one question');

  stores.get(cacheName('1'))!.delete(absolute('_publications/1/lazy.js'));
  const shared = await sw.request(`_tendril/private/${releaseId}/lazy.js`);
  assert.equal(await shared.text(), 'lazy-1', 'what the private release does not hold comes from the public one');
});

test('publication_refresh bypasses stale-while-revalidate when reload navigation has no clientId, and a 404 on a declared asset invalidates the cached release', async () => {
  const a = release('1'), b = release('2'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  net.current = b;
  await sw.refresh('a');
  assert.match(await (await sw.request('', '', true)).text(), /<h1>2<\/h1>/, 'publication_refresh still reaches the network without clientId');
  net.current = a; await sw.announce('a', a.publication);
  net.current = b;
  const appUrl = absolute('_publications/1/app.js');
  const complete = async () => (await (await (await sw.caches.open('tendril-metadata')).match(absolute('_tendril/publications')))!.json() as { complete: string[] }).complete;
  net.resources.set(appUrl, () => new Response('gone', { status: 404 }));
  sw.stores.get(cacheName('1'))!.delete(appUrl);
  assert.equal((await sw.request('_publications/1/app.js', 'a')).status, 404);
  assert.ok((await complete()).includes('1'), 'a transient 404 keeps the retained release');
  net.resources.set(absolute('_publications/1/index.html'), () => new Response('gone', { status: 410 }));
  const missing = await sw.request('_publications/1/app.js', 'a');
  assert.equal(missing.status, 404);
  assert.equal((await complete()).includes('1'), false);
  assert.match(await (await sw.request('', 'new-tab', true)).text(), /<h1>2<\/h1>/, 'a pruned release is no longer served stale');
});

test('an SDK chunk the first load took from the shared static origin is read there, not downloaded again', async () => {
  const first = release('one'), id = first.publication.runtime.id;
  const shared = 'https://static.pages.example', other = 'https://static.elsewhere.example', page = 'https://abc.pages.example/s/key/';
  const own = (path: string): string => new URL(`/_tendril/sdk/${path}`, page).href;
  const asked: string[] = [];
  const answers = new Map<string, () => Response>([
    [`${shared}/_tendril/runtime/${id}/tendril.js`, () => new Response('runtime')],
    [`${other}/_tendril/runtime/${id}/tendril.js`, () => new Response('not the platform')],
    ...['a', 'b'].map((name): [string, () => Response] => [`${shared}/_tendril/sdk/chunks/${name}.mjs`, () => new Response(`shared ${name}`, { headers: { 'Content-Type': 'text/javascript' } })]),
    [`${other}/_tendril/sdk/chunks/a.mjs`, () => new Response('not the platform', { headers: { 'Content-Type': 'text/javascript' } })],
    ...['a', 'b', 'c'].map((name): [string, () => Response] => [own(`chunks/${name}.mjs`), () => new Response(`own ${name}`, { headers: { 'Content-Type': 'text/javascript' } })]),
  ]);
  const listeners = new Map<string, (event: unknown) => void>(), stores = new Map<string, Map<string, Response>>();
  const keyOf = (request: string | Request): string => (typeof request === 'string' ? request : request.url);
  runInNewContext(built.outputFiles[0]!.text, {
    URL, Request, Response, Headers, Map, Set, Promise, AbortController, AbortSignal, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, setTimeout, clearTimeout, console,
    caches: {
      keys: async () => [...stores.keys()], has: async (name: string) => stores.has(name), delete: async (name: string) => stores.delete(name),
      open: async (name: string) => { const store = stores.get(name) ?? new Map<string, Response>(); stores.set(name, store); return { match: async (request: string | Request) => store.get(keyOf(request))?.clone(), put: async (request: string | Request, response: Response) => { store.set(keyOf(request), response.clone()); }, keys: async () => [...store.keys()].map(url => new Request(url)), delete: async (request: string | Request) => store.delete(keyOf(request)) }; },
    },
    fetch: async (request: string | Request) => { const url = keyOf(request); asked.push(url); const answer = answers.get(url); if (!answer) throw new TypeError(`no answer for ${url}`); return Object.defineProperty(answer(), 'url', { value: url }); },
    self: { location: new URL('/s/key/sw.js', page), registration: { scope: page }, clients: { matchAll: async () => [], get: async () => undefined, claim: async () => {} }, skipWaiting: async () => {}, addEventListener: (type: string, listener: (event: unknown) => void) => { listeners.set(type, listener); } },
  });
  const answerTo = async (url: string): Promise<Response> => {
    let answer: Promise<Response> | undefined;
    listeners.get('fetch')!({ request: new Request(url), clientId: 'tab', waitUntil() {}, respondWith(response: Promise<Response>) { answer = Promise.resolve(response); } });
    return answer!;
  };
  const read = async (url: string): Promise<string> => (await answerTo(url)).text();
  await read(`${other}/_tendril/runtime/${id}/tendril.js`);
  assert.equal(await read(own('chunks/c.mjs')), 'own c', 'a document may ask any origin for anything: only the platform’s own name counts');
  await read(`${shared}/_tendril/runtime/${id}/tendril.js`);
  const taken = await answerTo(own('chunks/a.mjs'));
  assert.equal(await taken.text(), 'shared a');
  assert.equal(taken.url, '', 'a module’s relative imports go by this address: it names no other origin');
  assert.equal(await read(own('chunks/a.mjs')), 'shared a');
  assert.equal(asked.filter(url => url.endsWith('/chunks/a.mjs')).length, 1, 'then it is this device’s own');
  answers.delete(`${shared}/_tendril/sdk/chunks/b.mjs`);
  assert.equal(await read(own('chunks/b.mjs')), 'own b', 'without the shared origin the page’s own host answers');
});

test('shared /_tendril/sdk/ entries refresh online and serve offline while immutable chunks hit cache first', async () => {
  const a = release('1'), net = network(a), sw = await worker(net);
  const entryUrl = new URL('/_tendril/sdk/core-browser-owner.mjs', scope).href;
  const chunkUrl = new URL('/_tendril/sdk/chunks/shared-ABC123.mjs', scope).href;
  let entryVersion = 1, chunkLoads = 0;
  net.resources.set(entryUrl, () => new Response(`export const v = ${entryVersion};`, { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=300' } }));
  net.resources.set(chunkUrl, () => {
    chunkLoads++;
    return new Response(`export const c = ${chunkLoads};`, { headers: { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=31536000, immutable' } });
  });
  const callSdk = (path: string) => sw.request(new URL(path, scope).href);
  assert.equal(await (await callSdk('/_tendril/sdk/core-browser-owner.mjs')).text(), 'export const v = 1;');
  entryVersion = 2;
  assert.equal(await (await callSdk('/_tendril/sdk/core-browser-owner.mjs')).text(), 'export const v = 2;');
  assert.equal(await (await callSdk('/_tendril/sdk/chunks/shared-ABC123.mjs')).text(), 'export const c = 1;');
  assert.equal(await (await callSdk('/_tendril/sdk/chunks/shared-ABC123.mjs')).text(), 'export const c = 1;');
  assert.equal(chunkLoads, 1);
  net.online = false;
  assert.equal(await (await callSdk('/_tendril/sdk/core-browser-owner.mjs')).text(), 'export const v = 2;');
  assert.equal(await (await callSdk('/_tendril/sdk/chunks/shared-ABC123.mjs')).text(), 'export const c = 1;');
});

test('the runtime on the shared static origin answers offline from the page\'s own copy of the same release', async () => {
  const a = release('1'), net = network(a), sw = await worker(net);
  await sw.install(); await sw.announce('a', a.publication);
  const shared = `https://static.example/_tendril/runtime/${a.publication.runtime.id}/`;
  net.online = false;
  assert.equal(await (await sw.request(shared + 'tendril.js')).text(), 'runtime-1');
  // Only what the page kept: anything else is the network's to answer
  await assert.rejects(sw.request(shared + 'never-saved.js'), /offline/);
  await assert.rejects(sw.request(`https://static.example/_tendril/runtime/${'f'.repeat(64)}/tendril.js`), /offline/);
});

test('saving for offline keeps the SDK modules and engines a first load took from the shared origin', async () => {
  const a = release('1'), net = network(a), sw = await worker(net), replies: SwMessageReply[] = [];
  const sdk = (path: string): string => `https://page.example/_tendril/sdk/${path}`;
  const shared = (path: string): string => `https://static.page.example/_tendril/${path}`;
  const serve = (url: string, body: string, status = 200): void => { net.resources.set(url, () => new Response(body, { status })); };
  // The platform as a build leaves it: its modules, and the list of which imports which
  const platform: Record<string, string> = {
    'kit-shell.mjs': 'import{a}from"./chunks/a.mjs";export*from"./chunks/b.mjs";',
    // A chunk that carries another program's source imports nothing by it
    'chunks/a.mjs': 'export const a=()=>import("./chunks-of/later.mjs"),proof=()=>import("./prover.mjs");export const source=`\nimport { x } from \'./inside-a-string.mjs\'\n`;',
    'chunks/b.mjs': 'export const b=1;',
    'chunks/chunks-of/later.mjs': 'export const later=1;',
    'chunks/prover.mjs': 'export const prove=1;',
    'chunks/chunks-of/prover.mjs': 'export const unused=1;',
    'prover.mjs': 'export const prove=1;',
    'kit-page-worker.mjs': 'import"./chunks/w.mjs";',
    'kit-verified-worker.mjs': 'import{w}from"./kit-own.mjs?own";',
    'kit-own.mjs': 'export const w=2;',
    'chunks/w.mjs': 'export const w=1;',
  };
  platform['chunks/a.mjs'] = platform['chunks/a.mjs']!.replace('./prover.mjs', '../prover.mjs');
  const built = ownedTempDir('sw-sdk-graph-');
  let graph: string;
  try {
    for (const [path, body] of Object.entries(platform)) {
      mkdirSync(dirname(join(built, path)), { recursive: true });
      writeFileSync(join(built, path), body);
      serve(sdk(path), body);
    }
    graph = JSON.stringify(await sdkGraph(built, /^prover\.mjs$/));
  } finally { rmSync(built, { recursive: true, force: true }); }
  serve(sdk('graph.json'), graph);
  serve(sdk('chunks/inside-a-string.mjs'), 'not found', 404); // as the host answers what no build wrote
  const body = 'import{servePageWorker}from"/_tendril/sdk/kit-page-worker.mjs";servePageWorker();';
  a.publication.assets.push({ path: 'worker.mjs', sha256: sha(body), type: 'text/javascript' });
  serve(a.publication.base + 'worker.mjs', body);
  const engine = 'engine bytes', interpreter = 'interpreter bytes', runtime = a.publication.runtime;
  net.resources.set(runtime.base + 'manifest.json', () => json({ id: runtime.id, version: runtime.version, resources: [], assets: [
    { path: 'tendril.js', preload: true, sha256: sha('runtime-1'), type: 'text/javascript' },
    { path: 'wasm/engine.wasm', preload: false, sha256: sha(engine), type: 'application/wasm' },
    { path: 'wasm/quickjs-ng.wasm', preload: false, sha256: sha(interpreter), type: 'application/wasm' },
  ] }));
  serve(runtime.base + 'wasm/engine.wasm', engine);
  serve(runtime.base + 'wasm/quickjs-ng.wasm', interpreter);
  // What the document loaded; its Worker's interpreter is in no list
  const loaded = [sdk('kit-shell.mjs'), sdk('kit-verified-worker.mjs'), shared('sdk/chunks/a.mjs'), shared(`runtime/${runtime.id}/wasm/engine.wasm`)];
  sw.clients.set('a', scope); // the asking tab is open
  await sw.message('a', { t: 'publication', publication: a.publication, offline: { loaded } }, replies);
  assert.deepEqual(replies, [{ t: 'publication', id: '1', status: 'ready' }]);
  net.online = false;
  const restarted = await worker(net, sw.stores, sw.clients);
  for (const path of ['kit-shell.mjs', 'chunks/a.mjs', 'chunks/b.mjs', 'chunks/chunks-of/later.mjs', 'kit-page-worker.mjs', 'chunks/w.mjs'])
    assert.equal((await restarted.request(sdk(path))).status, 200, path);
  for (const [path, bytes] of [['wasm/engine.wasm', engine], ['wasm/quickjs-ng.wasm', interpreter]])
    assert.equal(await (await restarted.request(shared(`runtime/${runtime.id}/${path}`))).text(), bytes);
  assert.equal(await (await restarted.request(sdk('kit-own.mjs?own'))).text(), 'export const w=2;');
  await assert.rejects(restarted.request(sdk('prover.mjs')), /offline/, 'what only a proof takes is not fetched for a page that loaded none');
  // The next platform release: what it no longer has is dropped, and every entry module kept is brought along
  net.online = true;
  const next = JSON.parse(graph) as { modules: Record<string, [string[], string[]]>; optional: string[] };
  delete next.modules['chunks/w.mjs'];
  next.modules['chunks/w2.mjs'] = [[], []];
  next.modules['kit-page-worker.mjs'] = [['chunks/w2.mjs'], []];
  serve(sdk('graph.json'), JSON.stringify(next));
  serve(sdk('chunks/w2.mjs'), 'export const w=3;');
  serve(sdk('kit-page-worker.mjs'), 'import"./chunks/w2.mjs";');
  const renewed: SwMessageReply[] = [];
  await restarted.message('a', { t: 'publication', publication: a.publication, offline: { loaded: [sdk('kit-shell.mjs')] } }, renewed);
  assert.equal(renewed[0]?.status, 'ready');
  net.online = false;
  assert.equal(await (await restarted.request(sdk('kit-page-worker.mjs'))).text(), 'import"./chunks/w2.mjs";');
  assert.equal((await restarted.request(sdk('chunks/w2.mjs'))).status, 200);
  assert.equal((await restarted.request(sdk('kit-own.mjs?own'))).status, 200);
  await assert.rejects(restarted.request(sdk('chunks/w.mjs')), /offline/, 'a chunk of the earlier release is gone');
  // A module the page's boot can reach has to be there, or the page is not saved
  net.online = true;
  const refused: SwMessageReply[] = [];
  serve(sdk('kit-shell.mjs'), 'gone', 404);
  await restarted.message('a', { t: 'publication', publication: a.publication, offline: { loaded: [sdk('kit-shell.mjs')] } }, refused);
  assert.equal(refused[0]?.status, 'error');
  assert.match(refused[0]?.error?.message ?? '', /kit-shell\.mjs/);
});
