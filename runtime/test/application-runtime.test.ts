import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from '../../scripts/lib/esbuild.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
}

const compiled = await build({
  entryPoints: [new URL('../src/kernel.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Kernel', platform: 'browser', write: false,
});
const flush = async (): Promise<void> => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function storage() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => values.set(key, value) };
}

class FakeElement extends EventTarget {
  tagName: string;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  parentNode: FakeElement | null = null;
  shadowRoot?: FakeElement;
  constructor(tagName: string) { super(); this.tagName = tagName; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  append(...children: FakeElement[]): void {
    for (const child of children) { child.remove(); child.parentNode = this; this.children.push(child); }
  }
  remove(): void {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  attachShadow(): FakeElement { return (this.shadowRoot = new FakeElement('shadow-root')); }
  get firstChild(): FakeElement | undefined { return this.children[0]; }
  focus(): void {}
  getRootNode(): FakeElement { let node: FakeElement = this; while (node.parentNode) node = node.parentNode; return node; }
  get activeElement(): null { return null; }
  contains(other: FakeElement | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
}

interface FakePort {
  close(): void;
  other: FakePort & Handlers;
  onmessage?: (event: { data: unknown }) => void;
}

interface RuntimeApi {
  publication: { saveOffline(): Promise<unknown> };
  documentUrl(path: string): string;
}

function environment() {
  const calls = { fetch: [] as Array<{ url: unknown; options: unknown }>, sockets: 0, stores: 0, registrations: 0, publications: [] as unknown[] };
  let nextTimer = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const sockets: unknown[] = [];
  const win = Object.assign(new EventTarget(), { isSecureContext: true, Notification: { permission: 'granted' }, PushManager: class {} });
  const observers = new Set<unknown>();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible', readyState: 'complete',
    body: new FakeElement('body'), documentElement: new FakeElement('html'),
    createElement: (tag: string) => new FakeElement(tag),
  });
  doc.documentElement.append(doc.body);
  const publication = {
    id: '1', base: '/page/_publications/1/', entry: 'app.html',
    assets: [{ path: 'app.html', type: 'text/html', sha256: 'a'.repeat(64) }],
    runtime: { base: '/runtime/' },
  };
  const registration = {
    scope: 'https://fixture.test/page/',
    active: {
      postMessage(message: unknown, ports?: FakePort[]) {
        calls.publications.push(message);
        if (ports) queueMicrotask(() => ports[0].other.onmessage?.({ data: { t: 'publication', id: publication.id, status: 'ready' } }));
      },
    },
  };
  const serviceWorker = Object.assign(new EventTarget(), {
    async register(): Promise<typeof registration | null> { calls.registrations++; return registration; },
    async getRegistration(): Promise<typeof registration | null> { return registration; },
    ready: Promise.resolve(registration),
  });
  const context: Record<string, unknown> = {
    window: win, document: doc, URL, TextEncoder, Uint8Array, ArrayBuffer, AbortController, DOMException, Response, Blob,
    location: new URL('https://fixture.test/page/_publications/1/app.html'),
    navigator: { userAgent: 'Fixture', onLine: true, serviceWorker }, screen: {},
    localStorage: storage(), sessionStorage: storage(), crypto: webcrypto, queueMicrotask, performance,
    Notification: win.Notification, console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout(fn: () => void, ms: number) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(fn: () => void, ms: number) { const id = ++nextTimer; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id: number) { intervals.delete(id); },
    WebSocket: class {
      constructor() { calls.sockets++; sockets.push(this); queueMicrotask(() => this.receive(1)); }
      close() {}
      receive(current: number) { (this as Handlers).onmessage?.({ data: JSON.stringify({ type: 'publication', version: 1, current }) }); }
    },
    indexedDB: { open() { calls.stores++; throw Error('Host outbox must not be opened'); } },
    async fetch(url: unknown, options: unknown) { calls.fetch.push({ url, options }); return new Response(JSON.stringify({ explicit: true })); },
    MessageChannel: class {
      port1: FakePort;
      port2: FakePort;
      constructor() {
        this.port1 = { close() {} } as FakePort;
        this.port2 = { close() {} } as FakePort;
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
    MutationObserver: class {
      callback: unknown;
      constructor(callback: unknown) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  };
  const configuration = {
    id: 'page', base: '/page/', version: 1, documentPath: 'app.html', publication,
    application: { id: '12'.repeat(32) },
    features: { shared_by: 'Fixture', speech: null },
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  const Kernel = context.Kernel as { startRuntime(config: Record<string, unknown>): RuntimeApi };
  const api = Kernel.startRuntime(configuration);
  return { api, context, calls, serviceWorker, location: context.location as URL, Kernel };
}

test('offline registration failure rejects promptly and a retry shares one successful registration and listener set', async () => {
  const attemptsToFail: Array<() => Promise<null>> = [
    () => { throw Error('offline'); },
    async () => { throw Error('offline'); },
    async () => null,
  ];
  for (const firstAttempt of attemptsToFail) {
    const env = environment();
    const worker = env.serviceWorker;
    const originalRegister = worker.register;
    const originalLookup = worker.getRegistration;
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
  const before = env.location.href;
  env.location.href = 'https://fixture.test/page/app.html?review=1';
  const live = env.Kernel.startRuntime({
    id: 'page', base: '/page/', version: 0,
    documentPath: null, application: { id: '12'.repeat(32) },
  });
  assert.equal(live.documentUrl('other.html'), 'https://fixture.test/page/other.html');
  assert.equal(live.documentUrl('#section'), 'https://fixture.test/page/app.html?review=1#section');
  assert.equal(env.location.href, 'https://fixture.test/page/app.html?review=1');
  assert.notEqual(before, env.location.href);
  await flush();
  assert.deepEqual(env.calls, { fetch: [], sockets: 0, stores: 0, registrations: 0, publications: [] });
});
