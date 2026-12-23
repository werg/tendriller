import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from '../../scripts/lib/esbuild.mjs';

/** The handlers the code under test sets on these fakes. @typedef {{ onmessage?: (event: { data: unknown }) => void }} Handlers */

const compiled = await build({ entryPoints: [new URL('../src/kernel.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Kernel', platform: 'browser', write: false });
const flush = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const plain = value => JSON.parse(JSON.stringify(value));

function storage() {
  const values = new Map();
  return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
}

class Element extends EventTarget {
  constructor(tagName) { super(); this.tagName = tagName; this.style = {}; this.dataset = {}; this.children = []; this.attributes = new Map(); this.parentNode = null; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  append(...children) { for (const child of children) { child.remove(); child.parentNode = this; this.children.push(child); } }
  remove() { if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; }
  attachShadow() { return this.shadowRoot = new Element('shadow-root'); }
  get firstChild() { return this.children[0]; }
  focus() {}
  // As a detached node's root, the element tree is its own root; nothing in it has focus
  getRootNode() { let node = this; while (node.parentNode) node = node.parentNode; return node; }
  get activeElement() { return null; }
  contains(other) { for (let node = other; node; node = node.parentNode) if (node === this) return true; return false; }
}

function environment() {
  const calls = { fetch: [], sockets: 0, stores: 0, registrations: 0, publications: [] };
  let nextTimer = 0;
  const timers = new Map(), intervals = new Map(), sockets = [];
  const window = /** @type {EventTarget & { isSecureContext: boolean, Notification: { permission: string }, PushManager: new () => object, __TENDRIL__?: unknown, tendril?: Window['tendril'] }} */ (
    Object.assign(new EventTarget(), { isSecureContext: true, Notification: { permission: 'granted' }, PushManager: class {} }));
  const observers = new Set();
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', readyState: 'complete',
    body: new Element('body'), documentElement: new Element('html'), createElement: tag => new Element(tag) });
  document.documentElement.append(document.body);
  const publication = { id: '1', base: '/page/_publications/1/', entry: 'app.html',
    assets: [{ path: 'app.html', type: 'text/html', sha256: 'a'.repeat(64) }], runtime: { base: '/runtime/' } };
  const registration = { scope: 'https://fixture.test/page/', active: { postMessage(message, ports) {
    calls.publications.push(message);
    if (ports) queueMicrotask(() => ports[0].other.onmessage?.({ data: { t: 'publication', id: publication.id, status: 'ready' } }));
  } } };
  const serviceWorker = Object.assign(new EventTarget(), {
    async register() { calls.registrations++; return registration; },
    async getRegistration() { return registration; }, ready: Promise.resolve(registration),
  });
  const context = { window, document, URL, TextEncoder, Uint8Array, ArrayBuffer, AbortController, DOMException, Response, Blob,
    location: new URL('https://fixture.test/page/_publications/1/app.html'),
    navigator: { userAgent: 'Fixture', onLine: true, serviceWorker }, screen: {},
    localStorage: storage(), sessionStorage: storage(), crypto: webcrypto, queueMicrotask,
    Notification: window.Notification, console: { log() {}, info() {}, warn() {}, error(..._args) {} },
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = ++nextTimer; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    WebSocket: class { constructor() { calls.sockets++; sockets.push(this); queueMicrotask(()=>this.receive(1)); } close() {} receive(current) { /** @type {Handlers} */ (this).onmessage?.({data:JSON.stringify({type:'publication',version:1,current})}); } },
    indexedDB: { open() { calls.stores++; throw Error('Host outbox must not be opened'); } },
    async fetch(url, options) { calls.fetch.push({ url, options }); return new Response(JSON.stringify({ explicit: true })); },
    MessageChannel: class {
      constructor() {
        this.port1 = { close() {} }; this.port2 = { close() {} };
        this.port1.other = this.port2; this.port2.other = this.port1;
      }
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  };
  const configuration = { id: 'page', base: '/page/', version: 1, documentPath: 'app.html', publication,
    application: { id: '12'.repeat(32) },
    features: { shared_by: 'Fixture', speech: null } };
  runInNewContext(compiled.outputFiles[0].text, context);
  const api = context.Kernel.startRuntime(configuration);
  return { api, context, calls };
}

test('offline registration failure rejects promptly and a retry shares one successful registration and listener set', async () => {
  for (const firstAttempt of [() => { throw Error('offline'); }, async () => { throw Error('offline'); }, async () => null]) {
    const env = environment(), worker = env.context.navigator.serviceWorker;
    const originalRegister = worker.register, originalLookup = worker.getRegistration;
    let attempts = 0, lookups = 0;
    worker.register = () => ++attempts === 1 ? firstAttempt() : originalRegister();
    worker.getRegistration = () => { lookups++; return originalLookup(); };
    await assert.rejects(env.api.publication.saveOffline(), { code: 'offline_unavailable' });
    assert.equal(lookups, 0, 'a failed registration must not wait for serviceWorker.ready');
    assert.equal(env.calls.publications.length, 0, 'failure must not install announcement callbacks');
    assert.deepEqual(plain(await env.api.publication.saveOffline()), { id: '1', status: 'ready' });
    assert.deepEqual(plain(await env.api.publication.saveOffline()), { id: '1', status: 'ready' });
    assert.equal(attempts, 2, 'retry must register again and successful registration must remain shared');
    const messages = env.calls.publications.length;
    worker.dispatchEvent(new Event('controllerchange'));
    worker.dispatchEvent(Object.assign(new Event('message'), { data: { t: 'publication_request' } }));
    assert.equal(env.calls.publications.length - messages, 2, 'each browser event must invoke exactly one announcement');
  }
});


test('document URL construction is inert and preserves the live or explicitly pinned context', async () => {
  const env = environment();
  assert.equal(env.api.documentUrl('other.html'), 'https://fixture.test/page/_publications/1/other.html');
  assert.equal(env.api.documentUrl('#section'), 'https://fixture.test/page/_publications/1/app.html#section');
  assert.throws(() => env.api.documentUrl('https://elsewhere.test/'), /must stay within/);
  const before = env.context.location.href;
  env.context.location.href = 'https://fixture.test/page/app.html?review=1';
  // Resolve against the address-bar document; this constructed API retains its
  // explicit pin decision, so use a new live runtime for the canonical case.
  const live = env.context.Kernel.startRuntime({ id: 'page', base: '/page/', version: 0,
    documentPath: null, application: { id: '12'.repeat(32) } });
  assert.equal(live.documentUrl('other.html'), 'https://fixture.test/page/other.html');
  assert.equal(live.documentUrl('#section'), 'https://fixture.test/page/app.html?review=1#section');
  assert.equal(env.context.location.href, 'https://fixture.test/page/app.html?review=1');
  assert.notEqual(before, env.context.location.href);
  await flush();
  assert.deepEqual(env.calls, { fetch: [], sockets: 0, stores: 0, registrations: 0, publications: [] });
});
