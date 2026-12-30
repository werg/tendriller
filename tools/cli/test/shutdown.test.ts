import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { present } from '../../../scripts/test/helpers/present.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const cli = fileURLToPath(new URL('./support/run-cli.ts', import.meta.url));

async function fixture(t: TestContext) {
  const directory = ownedTempDir('tendril-cli-shutdown-'), sockets = new Set<Socket>();
  let closeFrames = 0;
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    const netSocket = socket as Socket;
    sockets.add(netSocket); netSocket.once('close', () => sockets.delete(netSocket));
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    // Deliberately keep TCP open and never answer the client's WebSocket close.
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8) closeFrames++; });
    socket.on('error', () => {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  const session = join(directory, 'session.mjs'), cleanup = join(directory, 'cleanup.json'), calls = join(directory, 'calls.jsonl');
  await mkdir(join(directory, 'page')); await writeFile(join(directory, 'page/index.html'), '<!doctype html><p>Fixture</p>');
  await writeFile(session, `
import { writeFile, appendFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
export async function attach({ signal, page }) {
  if (page !== 'fixture') throw Error('Expected the named page');
  const socket = new WebSocket('ws://127.0.0.1:${(server.address() as AddressInfo).port}');
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const record = value => appendFile(${JSON.stringify(calls)}, JSON.stringify(value)+'\\n');
  const saved = { applicationId:'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',author:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',authorTimestampMs:'1',opId:'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',operationId:'stable-op',stored:true,pending:'materializer',materialized:null,finalized:false,excluded:false };
  const lost = () => Object.assign(Error(process.env.LARGE_ERROR ? 'x'.repeat(1024*1024) : 'Reply lost'), { code:'ACK_LOST' });
  const handle={id:saved.opId,operationId:saved.operationId,stored:true,inspect:()=>saved,materialized:async()=>{throw lost();}};
  return { session: {
    extensions: { call: async (method, [, args]) => {
      if (method === 'tendril.write') { await record({command:args.operationId}); throw lost(); }
      if (process.env.LARGE_ERROR) throw lost(); return {value:process.env.LARGE_RESULT ? 'x'.repeat(1024*1024) : 'ready'};
    } },
    refusedWrites: { list: async () => [], dismiss: async () => {} },
    operations: { get:async()=>handle },
    async *changes() {
      yield {watch:'started'};
      await new Promise((resolve,reject) => { if(signal.aborted) reject(signal.reason); else signal.addEventListener('abort',()=>reject(signal.reason),{once:true}); });
    }
  }, control: {
    preparePublication:async ({operationId})=>{await record({prepare:operationId});return {opId:'signed-publication',operationId,record:'00'};},
    publish:async ()=>{await record({publish:'signed-publication'});if(process.env.COMMITTED)return {opId:'signed-publication',revision:6,version:7,finalized:false};throw lost();}
  }, async detach() {
    await delay(60); socket.close(1000);
    await writeFile(${JSON.stringify(cleanup)}, JSON.stringify({finished:true,readyState:socket.readyState}));
    if(process.env.CLOSE_FAIL)throw Object.assign(Error('Cleanup failed'),{code:'CLOSE_FAILED'});
  }};
}`);
  function start(args: string[], variables: Record<string, string> = {}, pause: ('stdout' | 'stderr')[] = []) {
    const child = spawn(process.execPath, [cli, '--fixture', session, ...args, '--page', 'fixture'], {
      cwd: directory, env: { ...process.env, ...variables }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    for (const stream of pause) child[stream].pause();
    const exited = once(child, 'exit'), closed = once(child, 'close');
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    return { child, async exit() {
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      try { const [code, signal] = await exited; assert.equal(signal, null, 'CLI must exit itself after settled cleanup, without waiting for the WebSocket close timeout'); return code; }
      finally { clearTimeout(timer); }
    }, async result() { const code = await this.exit(); for (const stream of pause) child[stream].resume(); await closed; return { code, stdout, stderr }; },
    output: () => ({ stdout, stderr }) };
  }
  return { directory, cleanup, calls, start, closeFrames: () => closeFrames };
}

test('finite owned query exits after awaited cleanup despite an actual half-open closing WebSocket', async t => {
  const f = await fixture(t), result = await f.start(['data', 'query', 'items']).result();
  assert.equal(result.code, 0); assert.deepEqual(JSON.parse(result.stdout), { value: 'ready' });
  assert.deepEqual(JSON.parse(await readFile(f.cleanup, 'utf8')), { finished: true, readyState: 2 });
  assert.equal(f.closeFrames(), 1);
});

test('uncertain command and secondary cleanup failure retain the original signed operation evidence and exit failure', async t => {
  const f = await fixture(t), result = await f.start(['data', 'run', 'addItem', '{}', '--operation-id', 'stable-op'], { CLOSE_FAIL: '1' }).result();
  const error = JSON.parse(result.stderr); assert.equal(result.code, 1); assert.equal(result.stdout, '');
  assert.equal(error.error.code, 'ACK_LOST'); assert.equal(error.cleanup.code, 'CLOSE_FAILED');
  assert.equal(error.operation.stored, true); assert.equal(error.operation.operationId, 'stable-op'); assert.equal(error.operation.opId, 'c'.repeat(64)); assert.equal(error.operation.materialized, null);
  assert.deepEqual((await readFile(f.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ command: 'stable-op' }]);
  assert.equal(JSON.parse(await readFile(f.cleanup, 'utf8')).finished, true);
});

test('cleanup failure after a successful query remains a failure without printing a success result', async t => {
  const f = await fixture(t), result = await f.start(['data', 'query', 'items'], { CLOSE_FAIL: '1' }).result();
  assert.equal(result.code, 1); assert.equal(result.stdout, ''); assert.equal(JSON.parse(result.stderr).error.code, 'CLOSE_FAILED');
  assert.equal(JSON.parse(await readFile(f.cleanup, 'utf8')).finished, true);
});

test('watch stays alive beyond the disposal budget, then awaits cleanup and exits only after interruption', async t => {
  const f = await fixture(t), invocation = f.start(['watch']);
  while (!invocation.output().stdout.includes('started')) { assert.equal(invocation.child.exitCode, null); await delay(10); }
  await delay(1200); assert.equal(invocation.child.exitCode, null); assert.equal(invocation.child.signalCode, null);
  invocation.child.kill('SIGTERM'); const result = await invocation.result();
  assert.equal(result.code, 0); assert.equal(JSON.parse(result.stderr).watch.reason, 'interrupted');
  assert.deepEqual(JSON.parse(await readFile(f.cleanup, 'utf8')), { finished: true, readyState: 2 });
});

test('bounded flush preserves complete large stdout and primary stderr through temporary pipe backpressure', async t => {
  const f = await fixture(t);
  const cases: [Record<string, string>, 'stdout' | 'stderr'][] = [[{ LARGE_RESULT: '1' }, 'stdout'], [{ LARGE_ERROR: '1' }, 'stderr']];
  for (const [variables, stream] of cases) {
    const invocation = f.start(['data', 'query', 'items'], variables, [stream]);
    await delay(250); present(invocation.child[stream]).resume(); const result = await invocation.result();
    assert.equal(result.code, stream === 'stdout' ? 0 : 1);
    const value = JSON.parse(result[stream]);
    assert.equal(stream === 'stdout' ? value.value.length : value.error.message.length, 1024 * 1024);
  }
});

test('a reader that never drains stderr cannot keep a settled failed executable alive', async t => {
  const f = await fixture(t), started = Date.now(), invocation = f.start(['data', 'query', 'items'], { LARGE_ERROR: '1' }, ['stderr']);
  assert.equal(await invocation.exit(), 1);
  assert(Date.now() - started >= 900, 'the bounded flush should be attempted before forced disposal');
  invocation.child.stderr.resume(); await invocation.result();
  assert.equal(JSON.parse(await readFile(f.cleanup, 'utf8')).finished, true);
});

test('closed stdout reports output failure after cleanup instead of crashing or returning success', async t => {
  const f = await fixture(t), invocation = f.start(['data', 'query', 'items']);
  invocation.child.stdout.destroy();
  const result = await invocation.result();
  assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error.code, 'EPIPE');
  assert.equal(JSON.parse(await readFile(f.cleanup, 'utf8')).finished, true);
});
