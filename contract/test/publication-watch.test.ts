import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { watchPublicationUpdates, PUBLICATION_WATCH_STABLE_MS } from '../publication-watch.ts';

interface MockSocket {
  url: string;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  send(): void;
  close(code?: number): void;
  receive(current: number): void;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(
  t: TestContext,
  {
    fail = false,
    signal,
    transport,
    response = new Response(null, { status: 202, headers: { 'Tendril-Publication-Version': '0' } }),
  }: {
    fail?: boolean;
    signal?: AbortSignal;
    transport?: (options: RequestInit | undefined) => unknown;
    response?: Pick<Response, 'type' | 'status' | 'headers'>;
  } = {},
) {
  const window = new EventTarget();
  const sockets: MockSocket[] = [];
  const notices: number[] = [];
  const statuses: { state: string; retryInMs?: number }[] = [];
  let reads = 0;
  let sends = 0;
  class FakeWebSocket implements MockSocket {
    url: string;
    onclose?: (event: { code: number }) => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    constructor(url: string, protocols?: string | string[]) {
      if (fail) { fail = false; throw Error('offline'); }
      this.url = url;
      assert.deepEqual(protocols, ['tendriller.publication.v1']);
      sockets.push(this);
    }
    send() { sends++; }
    close(code = 1000) { this.onclose?.({ code }); }
    receive(current: number) { this.onmessage?.({ data: JSON.stringify({ type: 'publication', version: 1, current }) }); }
  }
  const globals = {
    window,
    navigator: { onLine: true },
    location: new URL('https://page.example/s/key/_publications/1/'),
    WebSocket: FakeWebSocket,
    fetch: async (_url: string | URL | Request, options?: RequestInit) => {
      reads++;
      assert.equal(options?.method, 'HEAD');
      return transport ? transport(options) : response;
    },
  };
  const restorers: (() => void)[] = [];
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    restorers.push(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    });
  }
  const watch = watchPublicationUpdates({
    base: 'https://page.example/s/key/',
    onCurrent: value => notices.push(value.current),
    onStatus: value => statuses.push(value),
    signal,
  });
  t.after(() => { watch.close(); for (const restore of restorers) restore(); });
  return { watch, window, sockets, notices, statuses, counts: () => ({ reads, sends, sockets: sockets.length }) };
}

test('healthy publication watch has zero heartbeat, HTTP reads or timers across 48 hours and accepts rollback to zero', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.sockets[0]?.receive(1);
  t.mock.timers.tick(48 * 3600000);
  await flush();
  assert.deepEqual(f.counts(), { reads: 0, sends: 0, sockets: 1 });
  f.sockets[0]?.receive(2);
  f.sockets[0]?.receive(1);
  f.sockets[0]?.receive(0);
  assert.deepEqual(f.notices, [1, 2, 1, 0]);
});

test('only transport failure makes one bounded HEAD observation and reconnect backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { fail: true });
  await flush();
  assert.equal(f.counts().reads, 1);
  t.mock.timers.tick(1000);
  assert.equal(f.sockets.length, 1);
  f.sockets[0]?.receive(2);
  t.mock.timers.tick(48 * 3600000);
  await flush();
  assert.deepEqual(f.counts(), { reads: 1, sends: 0, sockets: 1 });
});

test('revoked and malformed watches are terminal and cannot restart after disposal or online events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { response: new Response(null, { status: 403 }) });
  f.sockets[0]?.receive(1);
  f.sockets[0]?.onclose?.({ code: 4003 });
  await flush();
  f.window.dispatchEvent(new Event('online'));
  f.window.dispatchEvent(new Event('pageshow'));
  t.mock.timers.tick(48 * 3600000);
  await flush();
  assert.deepEqual(f.counts(), { reads: 1, sends: 0, sockets: 1 });
  assert(f.statuses.some(x => x.state === 'access_ended'));
});

test('an expired sign-in session ends the watch once, as session_expired, with no probing storm', async t => {
  for (const response of [new Response(null, { status: 401 }), { type: 'opaqueredirect' as const, status: 0, headers: new Headers() }]) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, { response });
    f.sockets[0]?.receive(1);
    f.sockets[0]?.onclose?.({ code: 4003 });
    await flush();
    f.window.dispatchEvent(new Event('online'));
    t.mock.timers.tick(48 * 3600000);
    await flush();
    assert.deepEqual(f.counts(), { reads: 1, sends: 0, sockets: 1 });
    assert.deepEqual(f.statuses.map(x => x.state).filter(x => x !== 'connected'), ['session_expired']);
    f.watch.close();
    t.mock.timers.reset();
  }
});

test('pagehide fences late responses and BFCache reconnect reconciles the selected publication', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.sockets[0]?.receive(1);
  f.window.dispatchEvent(new Event('pagehide'));
  f.sockets[0]?.receive(2);
  assert.deepEqual(f.notices, [1]);
  f.window.dispatchEvent(new Event('pageshow'));
  assert.equal(f.sockets.length, 2);
  f.sockets[1]?.receive(0);
  assert.deepEqual(f.notices, [1, 0]);
  f.watch.close();
  f.window.dispatchEvent(new Event('online'));
  t.mock.timers.tick(48 * 3600000);
  assert.equal(f.sockets.length, 2);
});

test('publication notices cannot inject arbitrary fields or navigation destinations', t => {
  const f = fixture(t);
  f.sockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'publication', version: 1, current: 2, url: 'https://untrusted.example' }) });
  assert.deepEqual(f.notices, []);
  assert(f.statuses.some(x => x.state === 'protocol_error'));
});

test('a delayed close from an already failed stream cannot duplicate recovery requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const stream = f.sockets[0]!;
  stream.receive(1);
  stream.onerror?.();
  await flush();
  assert.equal(f.counts().reads, 1);
  stream.onclose?.({ code: 1006 });
  await flush();
  assert.equal(f.counts().reads, 1);
  t.mock.timers.tick(1000);
  assert.equal(f.sockets.length, 2);
  f.sockets[1]?.receive(2);
  t.mock.timers.tick(48 * 3600000);
  assert.equal(f.counts().reads, 1);
});

test('already aborted watch never opens transport', t => {
  const controller = new AbortController();
  controller.abort();
  const f = fixture(t, { signal: controller.signal });
  f.window.dispatchEvent(new Event('online'));
  assert.deepEqual(f.counts(), { reads: 0, sends: 0, sockets: 0 });
});

test('pagehide aborts a pending failure observation and ignores its late publication', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolve!: (response: Response) => void;
  let signal!: AbortSignal | null | undefined;
  const f = fixture(t, {
    transport: options => {
      signal = options?.signal;
      return new Promise<Response>(done => { resolve = done; });
    },
  });
  f.sockets[0]?.receive(1);
  f.sockets[0]?.onerror?.();
  assert.equal(signal?.aborted, false);
  f.window.dispatchEvent(new Event('pagehide'));
  assert.equal(signal?.aborted, true);
  resolve(new Response(null, { status: 204, headers: { 'Tendril-Publication-Version': '2' } }));
  await flush();
  assert.deepEqual(f.notices, [1]);
  t.mock.timers.tick(48 * 3600000);
  assert.equal(f.sockets.length, 1);
  f.window.dispatchEvent(new Event('pageshow'));
  f.sockets[1]?.receive(0);
  assert.deepEqual(f.notices, [1, 0]);
});

test('invalid protocol cannot be restarted by online or pageshow', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  f.sockets[0]?.onmessage?.({ data: 'invalid' });
  f.window.dispatchEvent(new Event('online'));
  f.window.dispatchEvent(new Event('pageshow'));
  t.mock.timers.tick(48 * 3600000);
  assert.deepEqual(f.counts(), { reads: 0, sends: 0, sockets: 1 });
});

test('a socket that opens, delivers its snapshot and drops keeps backing off with jitter', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = fixture(t);
  for (let k = 0; k < 6; k++) {
    const stream = f.sockets.at(-1)!;
    stream.receive(1);
    stream.onclose?.({ code: 1006 });
    await flush();
    const delay = f.statuses.filter(x => x.retryInMs !== undefined).at(-1)!.retryInMs!;
    const step = Math.min(60000, 1000 * 2 ** k);
    assert.ok(delay >= step / 2 && delay <= step, `attempt ${k}: ${delay} outside [${step / 2}, ${step}]`);
    t.mock.timers.tick(delay - 1);
    assert.equal(f.sockets.length, k + 1, 'reconnected before its backoff');
    t.mock.timers.tick(1);
    assert.equal(f.sockets.length, k + 2);
  }
  assert.equal(f.counts().reads, 6);
});

test('only a socket that stayed open resets the reconnect backoff', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const f = fixture(t);
  for (let k = 0; k < 4; k++) {
    const s = f.sockets.at(-1)!;
    s.receive(1);
    s.onclose?.({ code: 1006 });
    await flush();
    t.mock.timers.tick(60000);
  }
  const stable = f.sockets.at(-1)!;
  stable.receive(1);
  t.mock.timers.tick(PUBLICATION_WATCH_STABLE_MS);
  stable.onclose?.({ code: 1006 });
  await flush();
  assert.ok((f.statuses.at(-1)!.retryInMs ?? Infinity) <= 1000);
});

test('a 429 or 503 probe defers the reconnect until Retry-After', async t => {
  for (const status of [429, 503]) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const f = fixture(t, { transport: () => new Response(null, { status, headers: { 'Retry-After': '120' } }) });
    f.sockets[0]?.receive(1);
    f.sockets[0]?.onclose?.({ code: 1006 });
    await flush();
    assert.equal(f.statuses.at(-1)!.retryInMs, 120000);
    t.mock.timers.tick(119999);
    assert.equal(f.sockets.length, 1);
    t.mock.timers.tick(1);
    assert.equal(f.sockets.length, 2);
    f.watch.close();
    t.mock.timers.reset();
  }
});
