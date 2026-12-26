import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { watchApplicationSetup } from '../setup-watch.ts';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise the runtime's WHATWG WebSocket, including its close-code validation.
async function host(t: TestContext, { rejectUpgrade = false }: { rejectUpgrade?: boolean } = {}) {
  const connected = deferred<{ send(text: string): void }>();
  const closed = deferred<{ opcode: number; masked: boolean; code: number }>();
  const sockets = new Set<Duplex>();
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (rejectUpgrade) { socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n'); return; }
    const accept = createHash('sha1').update(String(request.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let received: Buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      received = Buffer.concat([received, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (received.length < 6) return;
      const length = (received[1] ?? 0) & 127;
      // These receive-only clients send just one bounded, masked close frame.
      if (received.length < 6 + length) return;
      const payload = Buffer.from(received.subarray(6, 6 + length));
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (received[2 + i % 4] ?? 0);
      closed.resolve({ opcode: (received[0] ?? 0) & 15, masked: Boolean((received[1] ?? 0) & 128), code: payload.readUInt16BE(0) });
      socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
    });
    connected.resolve({
      send(text) {
        const payload = Buffer.from(text);
        assert(payload.length < 126);
        socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
      },
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'ws://127.0.0.1:' + (server.address() as AddressInfo).port, connected: connected.promise, closed: closed.promise };
}

test('an invalid setup notice closes a real client safely without reconnecting', { timeout: 5000 }, async t => {
  const server = await host(t);
  const notices: unknown[] = [];
  const statuses: { state: string }[] = [];
  let opens = 0;
  let probes = 0;
  const watch = watchApplicationSetup({
    page: {
      socket() { throw Error('unused'); },
      request() { probes++; throw Error('Invalid notices must not reconnect'); },
    },
    onChange: notice => notices.push(notice),
    onStatus: status => statuses.push(status),
    openSocket() { opens++; return new WebSocket(server.url); },
  });
  t.after(() => watch.close());
  (await server.connected).send('{"unexpected":true}');
  await watch.closed;
  assert.deepEqual(await server.closed, { opcode: 8, masked: true, code: 1000 });
  assert.deepEqual(notices, []);
  assert.equal(opens, 1);
  assert.equal(probes, 0);
  assert.deepEqual(statuses.map(status => status.state), ['connected', 'closed']);
});
