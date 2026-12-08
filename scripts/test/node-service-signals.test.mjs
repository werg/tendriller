import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import * as log from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session';
import { createNodeLogServiceServer } from '../../server/node-service.mjs';

const poll = async (read, expected, timeoutMs = 10_000) => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { if (await read() === expected) return; await sleep(50); }
  assert.equal(await read(), expected);
};

test('the Node service pushes notices of new facts on its signal socket: a reader syncs without its timer', async () => {
  const server = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  let pulls = 0;
  const counted = (input, init) => { if (String(input).endsWith('/pullAfter')) pulls++; return fetch(input, init); };
  const host = log.connectLogService(`${server.url}/log`, { fetch: counted });
  try {
    const owner = log.createLogIdentity(), bob = log.createLogIdentity();
    const genesis = await log.createLog(host, { creator: owner, domains: [{ domain: 'notes', label: 'public', isDefaultDomain: true, topics: ['notes'], order: 'arrival' }] });
    const cas = new log.ContentAddressedStore({ store: new MemoryBytesStore() });
    const setup = new log.LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: new log.QuickJsSandbox() } });
    await setup.bootFromHost();
    const module = `cas:sha256-${await cas.put(new TextEncoder().encode('export default { reduce(s, tx) { return { ok: true, state: [...(s ?? []), tx.payload] } } }'), [], 'public')}`;
    assert.equal((await setup.bindTopic({ domain: 'notes', topic: 'notes', module, initialState: [] })).ok, true);
    // A timer far too slow to explain what follows
    const open = identity => log.LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 600_000 });
    const a = await open(owner);
    await a.sync();
    await a.admitMember({ principalHex: bob.publicKeyHex, role: 'writer' });
    const b = await open(bob);
    try {
      await b.sync();
      // Both watches are up once a signal from one reaches the other
      const heard = (async () => { for await (const signal of b.signals.subscribe({ topics: ['hello'], mode: 'all' })) return signal; })();
      let delivered;
      for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
        await a.signals.send('hello', 'up', { ttlMs: 10_000 });
        delivered = await Promise.race([heard, sleep(200).then(() => null)]);
      }
      assert.equal(delivered?.payload, 'up');
      assert.equal(delivered.authorId, owner.publicKeyHex, 'The service names the authenticated sender');
      const settledAtB = n => poll(() => b.topic('notes').length, n);
      await (await a.write('notes', 'add', { text: 'pushed' })).finalized();
      await settledAtB(1);
      // Quiet while nothing settles: no timer pulls
      const before = pulls;
      await sleep(500);
      assert.equal(pulls, before, 'A reader with an open signal socket does not poll');
      await (await a.write('notes', 'add', { text: 'again' })).finalized();
      await settledAtB(2);
    } finally { await a.close(); await b.close(); }
  } finally { await server.close(); }
});

test('the Node signal socket refuses a missing protocol and an unsigned watch', async () => {
  const server = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  try {
    const url = `${server.url.replace(/^http/, 'ws')}/log/signals`;
    const failed = await new Promise(resolve => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => { ws.close(); resolve(false); });
      ws.addEventListener('error', () => resolve(true));
    });
    assert.equal(failed, true, 'A socket without the versioned protocol is refused');
    const answer = await new Promise((resolve, reject) => {
      const ws = new WebSocket(url, log.LOG_SIGNAL_PROTOCOL);
      const frames = [];
      ws.addEventListener('open', () => ws.send(JSON.stringify({ logId: 'nope', body: {} })));
      ws.addEventListener('message', event => frames.push(String(event.data)));
      ws.addEventListener('close', event => resolve({ frames, code: event.code }));
      ws.addEventListener('error', () => {});
      setTimeout(() => reject(Error('no close')), 5000);
    });
    assert.equal(answer.code, 1008);
    assert.match(answer.frames[0], /error/);
  } finally { await server.close(); }
});
