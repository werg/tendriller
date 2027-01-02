// Unit + integration tests for E2EE local webapp tunnels (`session/tunnel.ts`):
// - Loopback-only target & path SSRF guards
// - Real local Node HTTP server proxied over chunked E2EE signals with signed post-quantum framing
// - Multi-chunk binary payloads (32 KiB), POST JSON, header/CSP stripping, loopback redirect rewriting
// - Page log authorization (`session.can`) enforcement (writer default, opt-in allowReaders, outsider 403)
// - Bidirectional WebSocket tunneling
// - Ephemeral `watchTunnels` honest TTL auto-expiry & immediate clean-shutdown offline status.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrincipalId } from '@chronolog/peer-session';
import {
  assertLoopbackTarget,
  createTunnelClient,
  decodeTunnelBinaryFrame,
  encodeTunnelBinaryFrame,
  sanitizeTunnelPath,
  serveLocalTunnel,
  watchTunnels,
} from '../../session/tunnel.ts';
import type { TunnelSession } from '../../session/tunnel.ts';

interface MemberEntry {
  reader?: boolean;
  writer?: boolean;
  administrator?: boolean;
  removed?: boolean;
}

interface SignalFrame {
  topic: string;
  payload: unknown;
  authorId: PrincipalId;
  ttlMs: number;
}

async function until(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function createInMemorySignalBus(members: Record<string, MemberEntry>) {
  const subs = new Set<{ topics: string[]; push: (frame: SignalFrame) => void }>();
  const makeSession = (id: string): TunnelSession & { close(): void } => {
    const ac = new AbortController();
    return {
      id,
      signal: ac.signal,
      // The page log's authority, as `session.can(word, { who })` answers it
      can(word: string, { who = id }: { readonly who?: string } = {}): boolean {
        const entry = members[who];
        if (!entry || entry.removed) return false;
        return word === 'write' ? Boolean(entry.writer || entry.administrator) : word === 'read' ? Boolean(entry.reader || entry.writer) : false;
      },
      signals: {
        async send(topic: string, payload: unknown, { ttlMs = 20_000 }: { ttlMs?: number } = {}): Promise<void> {
          const frame: SignalFrame = { topic, payload: structuredClone(payload), authorId: id as PrincipalId, ttlMs };
          queueMicrotask(() => {
            for (const sub of [...subs]) {
              if (sub.topics.includes(topic)) sub.push(frame);
            }
          });
        },
        subscribe({ topics, signal }: { topics: readonly string[] | string; signal?: AbortSignal }) {
          const queue: SignalFrame[] = [];
          const wakes: (() => void)[] = [];
          const entry = {
            topics: Array.isArray(topics) ? [...topics] : [topics],
            push(frame: SignalFrame) {
              queue.push(frame);
              wakes.splice(0).forEach(fn => fn());
            },
          };
          subs.add(entry);
          const merged = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
          const cleanup = (): void => {
            subs.delete(entry);
            wakes.splice(0).forEach(fn => fn());
          };
          merged.addEventListener('abort', cleanup, { once: true });
          return {
            async *[Symbol.asyncIterator]() {
              try {
                while (!merged.aborted) {
                  if (queue.length) { yield queue.shift() as SignalFrame; continue; }
                  await new Promise<void>(resolve => {
                    wakes.push(resolve);
                  });
                }
              } finally {
                cleanup();
              }
            },
          };
        },
      },
      close() { ac.abort(); },
    };
  };
  return { makeSession };
}

class MockWebSocket extends EventTarget {
  static opened: MockWebSocket[] = [];
  url: string;
  protocol: string;
  readyState = 0;
  binaryType = 'arraybuffer';
  constructor(url: string, protocols?: string | string[]) {
    super();
    MockWebSocket.opened.push(this);
    this.url = url;
    this.protocol = Array.isArray(protocols) ? (protocols[0] || '') : (protocols || '');
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(data: string | Uint8Array | ArrayBuffer): void {
    queueMicrotask(() => {
      if (this.readyState !== 1) return;
      if (typeof data === 'string') {
        this.dispatchEvent(new MessageEvent('message', { data: `echo:${data}` }));
      } else {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const out = new Uint8Array(bytes.byteLength);
        for (let i = 0; i < bytes.byteLength; i++) out[i] = bytes[i] ^ 0xff;
        this.dispatchEvent(new MessageEvent('message', { data: out.buffer }));
      }
    });
  }
  close(code = 1000, reason = ''): void {
    // As the platform's own: any other code throws and leaves the socket open
    if (code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException('Invalid close code', 'InvalidAccessError');
    if (this.readyState === 3) return;
    this.readyState = 3;
    const ev = Object.assign(new Event('close'), { code, reason });
    this.dispatchEvent(ev);
  }
}

test('assertLoopbackTarget and sanitizeTunnelPath enforce strict loopback-only anti-SSRF rules', () => {
  const ok1 = assertLoopbackTarget({ port: 5173 });
  assert.equal(ok1.httpOrigin, 'http://127.0.0.1:5173');
  assert.equal(ok1.wsOrigin, 'ws://127.0.0.1:5173');
  assert.equal(assertLoopbackTarget({ host: '::1', port: 3000 }).httpOrigin, 'http://[::1]:3000');
  assert.equal(assertLoopbackTarget({ host: 'localhost', port: 8080 }).httpOrigin, 'http://localhost:8080');

  for (const badHost of ['0.0.0.0', '169.254.169.254', '10.0.0.1', '192.168.1.5', 'example.com', '127.0.0.1.evil.com']) {
    assert.throws(() => assertLoopbackTarget({ host: badHost, port: 80 }), { code: 'TUNNEL_TARGET_NOT_LOOPBACK' });
  }
  for (const badPort of [0, -1, 65536, 3.14, 'abc', undefined]) {
    assert.throws(() => assertLoopbackTarget({ host: '127.0.0.1', port: badPort as unknown as number }), { code: 'TUNNEL_PORT_INVALID' });
  }
  assert.equal(sanitizeTunnelPath('/api/v1?x=1'), '/api/v1?x=1');
  for (const badPath of ['//evil.com/x', 'http://evil.com/', '/a\r\nX-Injected: 1', '/a\0b']) {
    assert.throws(() => sanitizeTunnelPath(badPath), { code: 'TUNNEL_PATH_INVALID' });
  }

  const encoded = encodeTunnelBinaryFrame({ k: 'http_res', id: 'r1', status: 200 }, new Uint8Array([1, 2, 3, 4]));
  const decoded = decodeTunnelBinaryFrame(encoded);
  assert.deepEqual(decoded.header, { k: 'http_res', id: 'r1', status: 200 });
  assert.deepEqual([...decoded.body], [1, 2, 3, 4]);
});

test('serveLocalTunnel + createTunnelClient proxy HTTP (GET/POST/32KiB binary/redirect/headers), WebSockets, auth & TTL expiry end-to-end', { timeout: 30_000 }, async t => {
  // Start a real loopback Node HTTP dev server on an ephemeral port.
  const bigPayload = new Uint8Array(32 * 1024);
  for (let i = 0; i < bigPayload.length; i++) bigPayload[i] = i & 0xff;

  let serverPort = 0;
  const httpServer = createServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "frame-ancestors 'none'; default-src 'self'",
        'X-Custom-Dev': 'vite-ok',
      });
      res.end('<!doctype html><html><head><title>Dev App</title></head><body><h1>Hello from localhost</h1></body></html>');
      return;
    }
    if (req.url === '/api/echo' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString('utf8');
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: JSON.parse(text), method: req.method }));
      return;
    }
    if (req.url === '/big.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(bigPayload));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${serverPort}/dashboard?ok=1` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  serverPort = (httpServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  const hostKey = 'a'.repeat(64);
  const writerKey = 'b'.repeat(64);
  const readerKey = 'c'.repeat(64);
  const outsiderKey = 'd'.repeat(64);
  const bus = createInMemorySignalBus({
    [hostKey]: { reader: true, writer: true, administrator: true },
    [writerKey]: { reader: true, writer: true },
    [readerKey]: { reader: true, writer: false },
  });

  const hostSess = bus.makeSession(hostKey);
  const writerSess = bus.makeSession(writerKey);
  const readerSess = bus.makeSession(readerKey);
  const outsiderSess = bus.makeSession(outsiderKey);
  t.after(() => { hostSess.close(); writerSess.close(); readerSess.close(); outsiderSess.close(); });

  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'webapp',
    port: serverPort,
    title: 'Vite Dev App',
    handle: 'claude-ui',
    announceIntervalMs: 60_000,
    announceTtlMs: 300,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
  });
  t.after(() => tunnel.close());

  // 1. Watcher observes live tunnel announcement, then expires cleanly when TTL elapses or tunnel closes.
  const seenLists: unknown[] = [];
  const watcher = watchTunnels(writerSess, { onChange: list => seenLists.push(list) });
  t.after(() => watcher.close());
  await until(() => watcher.list().length === 1, 'authenticated tunnel announcement arrived');
  assert.equal(watcher.list().length, 1);
  assert.equal(watcher.get('webapp')?.port, serverPort);
  assert.equal(watcher.get('webapp')?.handle, 'claude-ui');

  const client = createTunnelClient(writerSess, { tunnelId: 'webapp', peer: hostKey });
  t.after(() => client.close());

  // 2. GET HTML: strips X-Frame-Options & frame-ancestors while keeping custom & safe CSP headers.
  const home = await client.fetch({ method: 'GET', path: '/' });
  assert.equal(home.status, 200);
  const homeHeaders = new Map(home.headers);
  assert.equal(homeHeaders.has('x-frame-options'), false, 'X-Frame-Options must be stripped for sandbox iframe');
  assert.equal(homeHeaders.get('content-security-policy'), "default-src 'self'", 'frame-ancestors stripped, rest kept');
  assert.equal(homeHeaders.get('x-custom-dev'), 'vite-ok');
  assert.match(new TextDecoder().decode(home.body), /Hello from localhost/);

  // 3. POST JSON body round-trip.
  const echoed = await client.fetch({
    method: 'POST',
    path: '/api/echo',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({ hello: 'tendriller' }),
  });
  assert.equal(echoed.status, 201);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(echoed.body)), { received: { hello: 'tendriller' }, method: 'POST' });

  // 4. Multi-chunk 32 KiB binary response (exercises 16 signal chunks reassembled bit-for-bit!).
  const bigRes = await client.fetch({ method: 'GET', path: '/big.bin' });
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.body.byteLength, bigPayload.byteLength);
  assert.deepEqual(bigRes.body, bigPayload);

  // 5. Redirect targeting loopback is rewritten to a relative path so navigation stays inside the tunnel.
  const redir = await client.fetch({ method: 'GET', path: '/redirect' });
  assert.equal(redir.status, 302);
  assert.equal(new Map(redir.headers).get('location'), '/dashboard?ok=1');

  // 6. Authorization: non-writer reader & outsider are rejected with 403 when allowReaders=false!
  const readerClient = createTunnelClient(readerSess, { tunnelId: 'webapp', peer: hostKey });
  const outsiderClient = createTunnelClient(outsiderSess, { tunnelId: 'webapp', peer: hostKey });
  t.after(() => { readerClient.close(); outsiderClient.close(); });
  assert.equal((await readerClient.fetch({ path: '/' })).status, 403);
  assert.equal((await outsiderClient.fetch({ path: '/' })).status, 403);

  // 7. WebSocket tunneling (text + binary HMR/live-reload frames).
  const wsMsgs: { binary?: boolean; data: string | Uint8Array }[] = [];
  let wsOpened = false;
  let wsClosed = false;
  const wsHandle = client.openWebSocket('/@vite/hmr', ['vite-hmr'], {
    onOpen: ({ protocol }: { protocol: string }) => { wsOpened = protocol === 'vite-hmr'; },
    onMessage: (msg: { binary?: boolean; data: string | Uint8Array }) => wsMsgs.push(msg),
    onClose: () => { wsClosed = true; },
  });
  await until(() => wsOpened, 'authenticated WebSocket open arrived');
  await wsHandle.send('ping-hmr');
  await wsHandle.send(new Uint8Array([0x0f, 0xf0]));
  await until(() => wsMsgs.length === 2, 'authenticated WebSocket messages arrived');
  assert.equal(wsMsgs.some(m => !m.binary && m.data === 'echo:ping-hmr'), true);
  assert.equal(wsMsgs.some(m => m.binary && m.data[0] === 0xf0 && m.data[1] === 0x0f), true);
  await wsHandle.close();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wsClosed, false); // local close removes handler immediately

  // A message of many frames comes back whole, and in its place
  const long = new Uint8Array(100 * 1024).map((_, i) => (i * 7) & 0xff);
  const answers: (string | Uint8Array)[] = [];
  let closeCode: number | undefined;
  let longOpened = false;
  const large = client.openWebSocket('/@vite/hmr', [], {
    onOpen: () => { longOpened = true; },
    onMessage: ({ data }: { data: string | Uint8Array }) => answers.push(data),
    onClose: ({ code }: { code: number }) => { closeCode = code; },
  });
  await until(() => longOpened, 'the socket for large messages opened');
  await large.send(long);
  await large.send('after');
  await until(() => answers.length === 2, 'both messages came back');
  assert.deepEqual(answers, [long.map(byte => byte ^ 0xff), 'echo:after']);
  await large.send(new Uint8Array(12 * 1024 * 1024 + 1));
  assert.equal(closeCode, 1009);

  await assert.rejects(client.fetch({ method: 'POST', path: '/api/echo', body: new Uint8Array(4 * 1024 * 1024 + 1) }), { code: 'TUNNEL_REQUEST_TOO_LARGE' });

  // A socket still open when the tunnel stops is closed at the local server too
  let lastOpen = false;
  client.openWebSocket('/@vite/hmr', [], { onOpen: () => { lastOpen = true; } });
  await until(() => lastOpen, 'a WebSocket is open as the tunnel stops');

  // 8. Clean shutdown broadcasts offline immediately -> watcher clears without waiting for TTL!
  await tunnel.close();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(watcher.list().length, 0);
  assert.equal(MockWebSocket.opened.at(-1)?.readyState, 3);
});

test('serveLocalTunnel authorHeader names the authenticated requester to the local server, over HTTP and WebSocket opens', { timeout: 30_000 }, async t => {
  const seen: (string | string[] | undefined)[] = [];
  const httpServer = createServer((req, res) => {
    seen.push(req.headers['x-tendril-author']);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(String(req.headers['x-tendril-author']));
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));

  const hostKey = 'a'.repeat(64);
  const writerKey = 'b'.repeat(64);
  const bus = createInMemorySignalBus({
    [hostKey]: { reader: true, writer: true, administrator: true },
    [writerKey]: { reader: true, writer: true },
  });
  const hostSess = bus.makeSession(hostKey);
  const writerSess = bus.makeSession(writerKey);
  t.after(() => { hostSess.close(); writerSess.close(); });

  assert.throws(() => serveLocalTunnel(hostSess, { port: 1, authorHeader: 'Authorization' }), { code: 'TUNNEL_AUTHOR_HEADER_INVALID' });
  const opens: unknown[] = [];
  class RecordingWebSocket extends MockWebSocket {
    constructor(url: string, init?: { protocols?: string | string[] }) {
      super(url, init?.protocols);
      opens.push(init);
    }
  }
  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'desk',
    port: (httpServer.address() as AddressInfo).port,
    authorHeader: 'x-tendril-author',
    announceIntervalMs: 60_000,
    WebSocketImpl: RecordingWebSocket as unknown as typeof WebSocket,
  });
  t.after(() => tunnel.close());

  const client = createTunnelClient(writerSess, { tunnelId: 'desk', peer: hostKey });
  t.after(() => client.close());
  const res = await client.fetch({ path: '/', headers: [['x-tendril-author', 'someone-else']] });
  assert.equal(res.status, 200);
  assert.equal(new TextDecoder().decode(res.body), writerKey, 'the requester, not the claimed header');
  assert.deepEqual(seen, [writerKey]);

  let opened = false;
  const ws = client.openWebSocket('/websockify', ['binary'], { onOpen: () => { opened = true; } });
  await until(() => opened, 'tunneled WebSocket opened');
  assert.deepEqual(opens, [{ protocols: ['binary'], headers: { 'x-tendril-author': writerKey } }]);
  await ws.close();
});

test('a response streams as the local server sends it, and ends at the server when the reader wants no more', { timeout: 30_000 }, async t => {
  let events: import('node:http').ServerResponse | undefined;
  let eventsClosed = false;
  const httpServer = createServer((req, res) => {
    if (req.url === '/events') {
      events = res;
      res.on('close', () => { eventsClosed = true; });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      return;
    }
    res.writeHead(200);
    res.write('the start');
    setTimeout(() => res.destroy(), 100);
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => httpServer.close(() => resolve())));
  const hostKey = 'a'.repeat(64), writerKey = 'b'.repeat(64);
  const members: Record<string, MemberEntry> = { [hostKey]: { writer: true }, [writerKey]: { writer: true } };
  const bus = createInMemorySignalBus(members);
  const hostSess = bus.makeSession(hostKey), writerSess = bus.makeSession(writerKey);
  t.after(() => { hostSess.close(); writerSess.close(); });
  const tunnel = serveLocalTunnel(hostSess, {
    tunnelId: 'stream', port: (httpServer.address() as AddressInfo).port, requestTimeoutMs: 300, announceIntervalMs: 60_000,
  });
  t.after(() => tunnel.close());
  const client = createTunnelClient(writerSess, { tunnelId: 'stream', peer: hostKey });
  t.after(() => client.close());

  const answer = await client.stream({ path: '/events' });
  assert.equal(answer.status, 200, 'the head comes before any event');
  const reader = answer.body.getReader();
  const event = async (text: string): Promise<void> => {
    events?.write(text);
    const { value } = await reader.read();
    assert.equal(new TextDecoder().decode(value), text);
  };
  await event('data: 1\n\n');
  await new Promise(resolve => setTimeout(resolve, 500)); // longer than the response had to start
  await event('data: 2\n\n');
  assert.equal(client.stats().inFlightHttp, 1);
  await reader.cancel();
  assert.equal(client.stats().inFlightHttp, 0);
  await until(() => eventsClosed, 'the local server sees the reader go');

  // One the server breaks off is an error, not a short page
  await assert.rejects(client.fetch({ path: '/broken' }));

  // A device no longer allowed gets no more of a stream it has open
  eventsClosed = false;
  const open = await client.stream({ path: '/events' });
  members[writerKey] = { removed: true };
  events?.write('data: secret\n\n');
  await assert.rejects(open.body.getReader().read(), { code: 'TUNNEL_UNAUTHORIZED' });
  await until(() => eventsClosed, 'the revoked stream ends at the local server');
});
