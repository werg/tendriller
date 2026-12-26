import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import * as log from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { MemoryBytesStore, createAuthorityEntry, signLogSignalFrame } from '@chronolog/peer-session';
import { createTestLogServiceServer } from '../../test/log-service.ts';

const poll = async <T>(read: () => T | Promise<T>, expected: T, timeoutMs = 10_000): Promise<void> => {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { if (await read() === expected) return; await sleep(50); }
  assert.equal(await read(), expected);
};

test('the Node service pushes notices of new facts on its signal socket: a reader syncs without its timer', async () => {
  const server = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  let pulls = 0;
  const counted: typeof fetch = (input, init) => { if (String(input).endsWith('/pullAfter')) pulls++; return fetch(input, init); };
  const host = log.connectLogService(`${server.url}/log`, { fetch: counted });
  try {
    const owner = log.createLogIdentity(), bob = log.createLogIdentity();
    // The service anchors the log on its own timers, as a page's host does (docs/TIME_AND_FINALITY.md)
    const { issuerPublicKeyHex: anchorKeyHex } = await host.info();
    const genesis = await log.createLog(host, { creator: owner, finality: log.notaryPolicy(anchorKeyHex, { quietMs: 3_000, intervalMs: 20 }), domains: [{ domain: 'notes', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
    const cas = new log.ContentAddressedStore({ store: new MemoryBytesStore() });
    const setup = new log.LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: new QuickJsSandbox() } });
    await setup.bootFromHost();
    const module = `cas:sha256-${await cas.put(new TextEncoder().encode('export default { reduce(s, tx) { return { ok: true, state: [...(s ?? []), tx.payload] } } }'), [], 'public')}`;
    assert.equal((await setup.bindTopic({ domain: 'notes', topic: 'notes', module, initialState: [] })).ok, true);
    // A timer far too slow to explain what follows
    const open = (identity: ReturnType<typeof log.createLogIdentity>) =>
      log.LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 600_000 });
    const a = await open(owner);
    await a.sync();
    await a.admitMember({ principalHex: bob.publicKeyHex, role: 'writer' });
    const b = await open(bob);
    try {
      await b.sync();
      // Both watches are up once a signal from one reaches the other
      const heard = (async () => { for await (const signal of b.signals.subscribe({ topics: ['hello'] })) return signal; })();
      let delivered: { payload?: unknown; authorId?: string } | null | undefined;
      for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
        await a.signals.send('hello', 'up', { ttlMs: 10_000 });
        delivered = await Promise.race([heard, sleep(200).then(() => null)]);
      }
      assert.equal(delivered?.payload, 'up');
      assert.equal(delivered?.authorId, owner.id, 'The service names the authenticated sender');
      const settledAtB = (n: number) => poll(() => (b.topic('notes') as unknown[]).length, n);
      const write = async (text: string) => {
        const op = await a.write('notes', 'add', { text });
        // Both readers have deliberately slow idle timers. Only the writer syncs explicitly and
        // waits for the service's anchors; the other device must still learn the write by push.
        await a.sync();
        await op.finalized({ signal: AbortSignal.timeout(10_000) });
      };
      await write('pushed');
      await settledAtB(1);
      // Quiet while nothing changes: no timer pulls. (The host's closing anchor statements, signed
      // one window after the last write, are changes too: let them pass first.)
      await sleep(4_500);
      const before = pulls;
      await sleep(500);
      assert.equal(pulls, before, 'A reader with an open signal socket does not poll');
      await write('again');
      await settledAtB(2);
    } finally { await a.close(); await b.close(); }
  } finally { await server.close(); }
});

test('signals travel over the Node signal socket only: a dropped socket reconnects within seconds and presence arrives with no signal request', { timeout: 60_000 }, async () => {
  const server = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  // Every signal request a session might make by HTTP, and every socket it opens
  const signalPosts: string[] = [];
  const counted: typeof fetch = (input, init) => { if (/\/log\/relaySignalFrame$/u.test(String(input))) signalPosts.push(String(input)); return fetch(input, init); };
  const sockets: Recorded[] = [];
  class Recorded extends WebSocket { constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); sockets.push(this); } }
  const connect = () => log.connectLogService(`${server.url}/log`, { fetch: counted, signals: Recorded });
  const host = connect();
  try {
    const owner = log.createLogIdentity(), bob = log.createLogIdentity();
    const genesis = await log.createLog(host, { creator: owner, domains: [{ domain: 'notes', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
    const open = (identity: ReturnType<typeof log.createLogIdentity>, through: ReturnType<typeof connect>) =>
      log.LogApplicationSession.open({ genesis, identity, host: through, store: new MemoryBytesStore(), syncIntervalMs: 600_000 });
    const a = await open(owner, host);
    await a.sync();
    await a.admitMember({ principalHex: bob.publicKeyHex, role: 'writer' });
    const b = await open(bob, connect());
    try {
      await b.sync();
      assert.equal(a.signals.canSend, true);
      // A frame from one device reaches the other over the sockets
      const heard = (async () => { for await (const signal of b.signals.subscribe({ topics: ['hello'] })) return signal; })();
      let delivered: { payload?: unknown } | null | undefined = null;
      for (let attempt = 0; attempt < 50 && !delivered; attempt++) {
        await a.signals.send('hello', 'up', { ttlMs: 10_000 }).catch(() => {});
        delivered = await Promise.race([heard, sleep(200).then(() => null)]);
      }
      assert.equal(delivered?.payload, 'up');
      // Every socket drops at once (a restart, a network change): each session opens another after
      // SIGNAL_STREAM_RETRY_MS, doubling up to SIGNAL_STREAM_RETRY_MAX_MS
      const before = sockets.length;
      const dropped = Date.now();
      for (const ws of sockets) ws.close();
      await poll(() => sockets.slice(before).filter(ws => ws.readyState === WebSocket.OPEN).length >= 2, true, 3_000);
      assert.ok(Date.now() - dropped <= 3_000, 'both sessions reconnect within three seconds');
      // A presence frame set after the reconnect arrives over the new sockets
      await a.presence.set({ status: 'back' });
      await poll(() => (b.presence.get(owner.id)?.state as { status?: string } | undefined)?.status ?? null, 'back', 10_000);
      assert.deepEqual(signalPosts, [], 'no signal goes by request');
    } finally { await a.close(); await b.close(); }
  } finally { await server.close(); }
});

test('the Node signal socket refuses a missing protocol and an unsigned watch', async () => {
  const server = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  try {
    const url = `${server.url.replace(/^http/, 'ws')}/log/signals`;
    const failed = await new Promise<boolean>(resolve => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => { ws.close(); resolve(false); });
      ws.addEventListener('error', () => resolve(true));
    });
    assert.equal(failed, true, 'A socket without the versioned protocol is refused');
    const answer = await new Promise<{ frames: string[]; code: number }>((resolve, reject) => {
      const ws = new WebSocket(url, log.LOG_SIGNAL_PROTOCOL);
      const frames: string[] = [];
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

test('a bystander signal socket skips device-addressed setup in catch-up and live traffic', { timeout: 20_000 }, async t => {
  const server = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  const host = log.connectLogService(server.url + '/log');
  const [owner, bob, observer] = Array.from({ length: 3 }, () => log.createLogIdentity());
  const genesis = await log.createLog(host, { creator: owner, domains: [{ domain: 'notes', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
  const open = (identity: ReturnType<typeof log.createLogIdentity>) =>
    log.LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 600_000 });
  const a = await open(owner);
  try {
    await a.sync();
    for (const peer of [bob, observer]) await a.admitMember({ principalHex: peer.publicKeyHex, role: 'writer' });
    await a.signals.send('setup', 'catch-up', { to: bob.id });
    const receivers = await Promise.all([bob, observer].map(open));
    try {
      const stop = new AbortController();
      const captures = receivers.map(app => {
        const wire: string[] = [];
        const watching = app.session.watchSignals({}, batch => { wire.push(...batch.signals.map(s => s.topic)); }, stop.signal).catch(e => { if (!stop.signal.aborted) throw e; });
        return { wire, watching };
      });
      try {
        await a.signals.send('barrier', 'ready');
        for (const c of captures) await poll(() => c.wire.includes('barrier'), true);
        await a.signals.send('setup', 'live', { to: bob.id });
        await a.signals.send('done', 'done');
        for (const c of captures) await poll(() => c.wire.includes('done'), true);
        assert.equal(captures[0].wire.filter(t => t === 'setup').length, 2);
        assert.equal(captures[1].wire.filter(t => t === 'setup').length, 0, 'bystander must receive zero directed frames on the wire');
      } finally { stop.abort(); await Promise.all(captures.map(c => c.watching)); }
    } finally { await Promise.all(receivers.map(app => app.close())); }
  } finally { await a.close(); }
});

test('the Node signal socket answers relayed frames on it and closes a removed listener with 4003 before pushing it more', { timeout: 30_000 }, async t => {
  const server = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  const host = log.connectLogService(`${server.url}/log`, { signals: false });
  const owner = log.createLogIdentity(), member = log.createLogIdentity();
  const genesis = await log.createLog(host, { creator: owner, domains: [{ domain: 'feed', privacy: { content: { group: 'default' } }, isDefaultDomain: true, topics: ['feed'] }] });
  await log.admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: member.publicKeyHex, role: 'reader' });
  const url = `${server.url.replace(/^http/, 'ws')}/log/signals`;
  type SocketFrame = { signals?: { topic: string }[]; relayed?: number; result?: { seq: number } };
  const watch = async (who: ReturnType<typeof log.createLogIdentity>) => {
    const ws = new WebSocket(url, log.LOG_SIGNAL_PROTOCOL);
    const frames: SocketFrame[] = [];
    let closed: { code: number; reason: string } | null = null;
    ws.addEventListener('message', event => frames.push(log.decodeLogWire(String(event.data)) as SocketFrame));
    ws.addEventListener('close', event => { closed = { code: event.code, reason: event.reason }; });
    ws.addEventListener('error', () => {});
    await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
    ws.send(log.encodeLogWire(log.signHostRequest({ action: 'signal_poll', to: new URL(server.url).origin, logId: genesis.logId, body: { ring: null, after: 0 }, issuedAtMs: Date.now(), signer: who })));
    await poll(() => frames.length > 0 && Array.isArray(frames[0].signals), true);
    return { ws, frames, closed: (): { code: number; reason: string } | null => closed };
  };
  let seq = 0;
  const frame = () => {
    const issuedAtMs = Date.now();
    return signLogSignalFrame(owner.signingSeed, { logId: genesis.logId, author: owner.id, session: 'ab'.repeat(16), seq: ++seq, issuedAtMs,
      expiresAtMs: issuedAtMs + 30_000, topic: 'ping', to: null, body: { kind: 'clear', text: '{"hi":1}' } }).bytes;
  };
  const listener = await watch(member), sender = await watch(owner);
  const pings = () => listener.frames.flatMap(f => (f.signals ?? []).filter(s => s.topic === 'ping'));
  sender.ws.send(log.encodeLogWire({ relay: 1, args: [genesis.logId, frame(), null] }));
  await poll(() => sender.frames.some(f => f.relayed === 1 && (f.result?.seq ?? 0) > 0), true);
  await poll(() => pings().length, 1);
  // Removed: the next push for it re-checks and closes its socket instead
  const removal = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'revoke_device', principalHex: member.id }] });
  assert.equal((await host.submitEntries(genesis.logId, { domain: 'authority', items: [removal] }))[0]?.ok, true);
  sender.ws.send(log.encodeLogWire({ relay: 2, args: [genesis.logId, frame(), null] }));
  await poll(() => sender.frames.some(f => f.relayed === 2 && (f.result?.seq ?? 0) > 0), true);
  await poll(() => listener.closed()?.code, 4003);
  assert.equal(listener.closed()?.reason, 'Signal access revoked');
  assert.equal(pings().length, 1);
  sender.ws.close();
});
