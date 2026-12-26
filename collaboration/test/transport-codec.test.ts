import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo, Socket as NetSocket } from 'node:net';
import { serialize, deserialize } from 'node:v8';
import { createNativeFrames } from '../../session/native-transport.ts';

type CodedError = Error & { code?: string; status?: number };

class Socket extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  writes: Buffer[] = [];
  ended = false;
  write(value: string | Uint8Array): boolean { this.writes.push(Buffer.isBuffer(value) ? value : Buffer.from(value)); return true; }
  end(value?: string | Uint8Array): this { if (value !== undefined) this.write(Buffer.isBuffer(value) ? value : Buffer.from(value)); this.ended = true; return this; }
  pause(): this { return this; }
  resume(): this { return this; }
  destroy(): this { if (this.destroyed) return this; this.destroyed = true; this.emit('close'); return this; }
}

/** The stand-in passed where the transport takes a socket. */
const net = (socket: Socket): NetSocket => fake(socket) as NetSocket;

const wire = (value: unknown): Buffer => {
  const body = serialize(value);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
};

test('a fatal frame rejection is flushed once before closing and cannot reopen admission', () => {
  const socket = new Socket();
  let failures = 0, messages = 0;
  const transport = createNativeFrames(net(socket), () => { messages++; }, error => {
    failures++;
    return { type: 'error', code: (error as CodedError).code };
  });
  socket.emit('data', Buffer.alloc(4));
  assert.equal(failures, 1); assert.equal(socket.ended, true); assert.equal(socket.destroyed, false);
  assert.equal(socket.writes.length, 1);
  assert.deepEqual(deserialize(socket.writes[0].subarray(4)), { type: 'error', code: 'SUPERVISOR_FRAME_LIMIT' });
  assert.equal(socket.writes[0].readUInt32BE(0), socket.writes[0].length - 4);
  socket.emit('data', wire({ method: 'command' })); assert.equal(messages, 0); assert.equal(failures, 1);
  assert.throws(() => transport.send({ value: 'late' }), { code: 'OWNER_UNREACHABLE' });
  socket.destroy();
});

test('an oversized message is refused without closing the connection; a reader that never drains is cut off after the stall', async () => {
  const socket = new Socket();
  const transport = createNativeFrames(net(socket), () => {}, error => ({ type: 'error', code: (error as CodedError).code }), { maxFrame: 1024, maxMessage: 8_192, stallMs: 30 });
  assert.throws(() => transport.send({ text: 'x'.repeat(10_000) }), { code: 'SUPERVISOR_FRAME_LIMIT' });
  assert.equal(socket.destroyed, false); assert.equal(socket.ended, false);
  transport.send({ ok: 1 }); assert.equal(socket.writes.length, 1, 'the connection still works');
  socket.write = (frame: Buffer) => { socket.writes.push(frame); return false; };
  transport.send({ text: 'y'.repeat(4_000) });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(socket.ended, true, 'a reader that stops draining is closed');
  assert.deepEqual(deserialize(socket.writes.at(-1)!.subarray(4)), { type: 'error', code: 'SUPERVISOR_BACKPRESSURE' });
  assert.throws(() => transport.send({ later: true }), { code: 'OWNER_UNREACHABLE' });
});

test('a reassembled message beyond the message bound is a frame-limit failure', () => {
  const socket = new Socket();
  let failure: string | undefined;
  createNativeFrames(net(socket), () => {}, error => {
    failure = (error as CodedError).code;
    return { type: 'error', code: (error as CodedError).code };
  }, { maxFrame: 1024, maxMessage: 2_048 });
  const fragment = Buffer.alloc(1028);
  fragment.writeUInt32BE((1024 | 0x80000000) >>> 0);
  for (let i = 0; i < 3; i++) socket.emit('data', fragment);
  assert.equal(failure, 'SUPERVISOR_FRAME_LIMIT');
});

test('multi-megabyte messages cross a real socket in both directions with a slow reader, and small messages interleave in order', async () => {
  const { createServer, connect } = await import('node:net');
  const received: Array<{ tag?: string; blob?: Uint8Array; n?: number }> = [];
  const big = { blob: new Uint8Array(12 * 1024 * 1024).map((_, i) => i % 253), tag: 'big' };
  const server = createServer(socket => {
    const transport = createNativeFrames(socket, value => {
      const msg = value as { tag?: string; blob: Uint8Array; n?: number };
      received.push(msg);
      if (msg.tag === 'big') transport.send({ echo: msg.blob.length, blob: msg.blob });
    }, error => { throw error; });
    socket.pause(); setTimeout(() => socket.resume(), 100);   // a reader that starts slowly: the writer waits for drain
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
  const replies: Array<{ echo: number; blob: Uint8Array }> = [];
  const transport = createNativeFrames(client, value => replies.push(value as { echo: number; blob: Uint8Array }), error => { throw error; });
  await new Promise<void>(resolve => { client.once('connect', resolve); });
  transport.send(big); transport.send({ tag: 'small', n: 1 });
  const deadline = Date.now() + 20_000;
  while (replies.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(received.length, 2); assert.equal(received[0].tag, 'big'); assert.deepEqual(received[1], { tag: 'small', n: 1 });
  assert.equal(received[0].blob!.length, big.blob.length); assert.deepEqual(received[0].blob!.subarray(0, 1000), big.blob.subarray(0, 1000));
  assert.equal(replies[0].echo, big.blob.length); assert.equal(replies[0].blob.at(-1), big.blob.at(-1));
  client.destroy(); await new Promise<void>(resolve => { server.close(() => resolve()); });
});
