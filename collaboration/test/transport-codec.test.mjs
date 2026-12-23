import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { serialize, deserialize } from 'node:v8';
import { createNativeFrames } from '../../session/native-transport.mjs';

class Socket extends EventEmitter {
  destroyed=false;writableLength=0;writes=[];ended=false;
  write(value){this.writes.push(value);return true;}
  end(value){if(value)this.write(value);this.ended=true;return this;}
  pause(){return this;}resume(){return this;}
  destroy(){if(this.destroyed)return this;this.destroyed=true;this.emit('close');return this;}
}
/** The stand-in passed where the transport takes a socket. @returns {import('node:net').Socket} */
const net=(/** @type {Socket} */ socket)=>fake(socket);

const wire=value=>{const body=serialize(value),header=Buffer.alloc(4);header.writeUInt32BE(body.length);return Buffer.concat([header,body]);};

test('a fatal frame rejection is flushed once before closing and cannot reopen admission',()=>{
  const socket=new Socket();let failures=0,messages=0;
  const transport=createNativeFrames(net(socket),()=>{messages++;},error=>{failures++;return{type:'error',code:/** @type {Error & { code?: string, status?: number }} */ (error).code};});
  socket.emit('data',Buffer.alloc(4));
  assert.equal(failures,1);assert.equal(socket.ended,true);assert.equal(socket.destroyed,false);
  assert.equal(socket.writes.length,1);
  assert.deepEqual(deserialize(socket.writes[0].subarray(4)),{type:'error',code:'SUPERVISOR_FRAME_LIMIT'});
  assert.equal(socket.writes[0].readUInt32BE(0),socket.writes[0].length-4);
  socket.emit('data',wire({method:'command'}));assert.equal(messages,0);assert.equal(failures,1);
  assert.throws(()=>transport.send({value:'late'}),{code:'OWNER_UNREACHABLE'});
  socket.destroy();
});

test('an oversized message is refused without closing the connection; a reader that never drains is cut off after the stall', async () => {
  const socket = new Socket();
  const transport = createNativeFrames(net(socket), () => {}, error => ({ type: 'error', code: /** @type {Error & { code?: string, status?: number }} */ (error).code }), { maxFrame: 1024, maxMessage: 8_192, stallMs: 30 });
  assert.throws(() => transport.send({ text: 'x'.repeat(10_000) }), { code: 'SUPERVISOR_FRAME_LIMIT' });
  assert.equal(socket.destroyed, false); assert.equal(socket.ended, false);
  transport.send({ ok: 1 }); assert.equal(socket.writes.length, 1, 'the connection still works');
  socket.write = frame => { socket.writes.push(frame); return false; };
  transport.send({ text: 'y'.repeat(4_000) });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(socket.ended, true, 'a reader that stops draining is closed');
  assert.deepEqual(deserialize(socket.writes.at(-1).subarray(4)), { type: 'error', code: 'SUPERVISOR_BACKPRESSURE' });
  assert.throws(() => transport.send({ later: true }), { code: 'OWNER_UNREACHABLE' });
});

test('a reassembled message beyond the message bound is a frame-limit failure', () => {
  const socket = new Socket(); let failure;
  createNativeFrames(net(socket), () => {}, error => { failure = /** @type {Error & { code?: string, status?: number }} */ (error).code; return { type: 'error', code: /** @type {Error & { code?: string, status?: number }} */ (error).code }; }, { maxFrame: 1024, maxMessage: 2_048 });
  const fragment = Buffer.alloc(1028); fragment.writeUInt32BE((1024 | 0x80000000) >>> 0);
  for (let i = 0; i < 3; i++) socket.emit('data', fragment);
  assert.equal(failure, 'SUPERVISOR_FRAME_LIMIT');
});

test('multi-megabyte messages cross a real socket in both directions with a slow reader, and small messages interleave in order', async () => {
  const { createServer, connect } = await import('node:net');
  const received = [], big = { blob: new Uint8Array(12 * 1024 * 1024).map((_, i) => i % 253), tag: 'big' };
  const server = createServer(socket => {
    const transport = createNativeFrames(socket, value => { received.push(value); const { tag, blob } = /** @type {{ tag?: string, blob: Uint8Array }} */ (value); if (tag === 'big') transport.send({ echo: blob.length, blob }); },
      error => { throw error; });
    socket.pause(); setTimeout(() => socket.resume(), 100);   // a reader that starts slowly: the writer waits for drain
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const client = connect(server.address().port, '127.0.0.1'), replies = [];
  const transport = createNativeFrames(client, value => replies.push(value), error => { throw error; });
  await new Promise(resolve => client.once('connect', resolve));
  transport.send(big); transport.send({ tag: 'small', n: 1 });
  const deadline = Date.now() + 20_000;
  while (replies.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(received.length, 2); assert.equal(received[0].tag, 'big'); assert.deepEqual(received[1], { tag: 'small', n: 1 });
  assert.equal(received[0].blob.length, big.blob.length); assert.deepEqual(received[0].blob.subarray(0, 1000), big.blob.subarray(0, 1000));
  assert.equal(replies[0].echo, big.blob.length); assert.equal(replies[0].blob.at(-1), big.blob.at(-1));
  client.destroy(); await new Promise(resolve => server.close(resolve));
});
