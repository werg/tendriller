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

test('terminal error flushing respects the output queue bound',()=>{
  const socket=new Socket();socket.writableLength=1024;
  createNativeFrames(net(socket),()=>{},error=>({type:'error',code:/** @type {Error & { code?: string, status?: number }} */ (error).code}),{maxFrame:1024,maxQueue:1024});
  socket.emit('data',Buffer.alloc(4));
  assert.equal(socket.destroyed,true);assert.equal(socket.writes.length,0);
});

test('fragmented native frames preserve exact wire values and close prevents further delivery',()=>{
  const socket=new Socket(),values=[],value={integer:9223372036854775807n,bytes:new Uint8Array([0,127,255]),args:['local-id']};
  const transport=createNativeFrames(net(socket),item=>values.push(item),error=>{throw error;});
  const frame=wire(value);
  for(let offset=0;offset<frame.length;offset+=3)socket.emit('data',frame.subarray(offset,offset+3));
  assert.deepEqual(values,[value]);
  transport.send(value);assert.deepEqual(deserialize(socket.writes[0].subarray(4)),value);
  transport.close();socket.emit('data',frame);assert.equal(values.length,1);socket.destroy();
});

test('a message larger than a frame travels as fragments under flow control and reassembles exactly', () => {
  const sender = new Socket(), receiver = new Socket(), values = [];
  const out = createNativeFrames(net(sender), () => {}, error => { throw error; }, { maxFrame: 1024 });
  createNativeFrames(net(receiver), value => values.push(value), error => { throw error; }, { maxFrame: 1024 });
  const big = { bytes: new Uint8Array(10_000).map((_, i) => i % 251), text: 'x'.repeat(5_000), n: 9223372036854775807n };
  // The socket reports a full buffer after every write: nothing more is written until it drains.
  sender.write = frame => { sender.writes.push(frame); return false; };
  out.send(big); out.send({ after: 1 });
  assert.equal(sender.writes.length, 1, 'one fragment, then the writer waits for drain');
  let seen = 0;
  while (sender.writes.length < 100 && (sender.emit('drain'), true)) { if (sender.writes.length === seen) break; seen = sender.writes.length; }
  for (const frame of sender.writes) { assert.ok(frame.length <= 1024 + 4); receiver.emit('data', frame); }
  assert.deepEqual(values, [big, { after: 1 }], 'fragments reassemble exactly, and later messages keep their order behind them');
  const headers = sender.writes.map(frame => frame.readUInt32BE(0)), flagged = headers.filter(header => (header & 0x80000000) !== 0).length;
  assert.ok(flagged >= 10 && flagged === headers.length - 2, 'every fragment but the last of the large message is flagged, the small message is plain');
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
