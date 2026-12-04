import { readSocketAttachment } from '../src/socket-state';
import { testPeerId } from './helpers';
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import { createPeerRelay, PEER_RELAY_LIMITS as LIMITS, PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';
import { advance, api, create, inDO, req, runAlarm, stub, type Handle } from './helpers';
import { closeRelay, handleRelayMessage, nextRelayDeadline } from '../src/peer-relay';
import { createTestPage } from './public-fixture';

const left = testPeerId('left'), right = testPeerId('right'), other = testPeerId('other');
const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_RELAY_PROTOCOL };
const path = (channel: string, peerId = left, remotePeerId = right, lane = 'reliable') =>
  `peers/relay?${new URLSearchParams({ channel, peerId, remotePeerId, lane })}`;
async function open(h: Handle, channel: string, peerId: string, remotePeerId: string, lane: 'reliable' | 'live') {
  const response = await api(h, 'GET', path(channel, peerId, remotePeerId, lane), undefined, headers);
  expect(response.status).toBe(101);
  const socket = response.webSocket!, messages: (string | ArrayBuffer)[] = [];
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('message', event => { messages.push(event.data); });
  const closed = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code)));
  socket.accept(); return { socket, messages, closed };
}
async function pair(h: Handle, channel = 'test') {
  const a = { reliable: await open(h, channel, left, right, 'reliable'), live: await open(h, channel, left, right, 'live') };
  const b = { reliable: await open(h, channel, right, left, 'reliable'), live: await open(h, channel, right, left, 'live') };
  const all = [a.reliable, a.live, b.reliable, b.live];
  await expect.poll(() => all.every(value => value.messages.length === 1)).toBe(true);
  const session = JSON.parse(a.reliable.messages[0] as string).session;
  return { a, b, all, session, close() { for (const value of all) try { value.socket.close(); } catch {} } };
}
function packet(sequence: number, size = 8): ArrayBuffer {
  const bytes = new Uint8Array(4 + size); new DataView(bytes.buffer).setUint32(0, sequence); bytes.fill(0x37, 4); return bytes.buffer;
}

async function policy(id: string, check: (query: string, read: () => Promise<unknown>) => Promise<unknown>) {
  let restore!: () => void;
  await inDO(id, t => {
    const original = t.env.ACCOUNTS;
    const wrap = (statement: D1PreparedStatement, query: string): D1PreparedStatement => new Proxy(statement, { get(target, key) {
      if (key === 'bind') return (...bindings: unknown[]) => wrap(target.bind(...bindings), query);
      if (key === 'first') return (...args: unknown[]) => check(query, () => Reflect.apply(target.first, target, args));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    t.env.ACCOUNTS = new Proxy(original, { get(target, key) {
      if (key === 'prepare') return (query: string) => wrap(target.prepare(query), query);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    restore = () => { t.env.ACCOUNTS = original; };
  });
  return () => inDO(id, restore);
}
function receipt(session: string, message: ArrayBuffer): string {
  const bytes = new Uint8Array(message);
  return JSON.stringify({ t: 'received', session, sequence: new DataView(message).getUint32(0),
    receipt: Array.from(bytes.subarray(4, 20), byte => byte.toString(16).padStart(2, '0')).join('') });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it('forwards opaque binary over isolated reliable and live lanes through real authenticated upgrades', async () => {
  const page = await createTestPage(), guest = await page.participant();
  const relay = (target: typeof page | typeof guest, peerId: string, remotePeerId: string) => createPeerRelay({
    reliable: target.relaySocket('public-relay', peerId, remotePeerId, 'reliable'), live: target.relaySocket('public-relay', peerId, remotePeerId, 'live'),
  }, { peerId, remotePeerId });
  const a = relay(page, left, right), b = relay(guest, right, left), history: ArrayBuffer[] = [], live: ArrayBuffer[] = [];
  b.reliable.addEventListener('message', event => { history.push(event.data); }); b.live.addEventListener('message', event => { live.push(event.data); });
  try {
    const [first, second] = await Promise.all([a.ready, b.ready]); expect(first).toEqual(second);
    const payload = new Uint8Array(16 * 1024).fill(0x31), disposable = new Uint8Array(16_448).fill(0x49);
    a.reliable.send(payload); a.live.send(disposable);
    await expect.poll(() => history.length).toBe(1); await expect.poll(() => live.length).toBe(1);
    expect(new Uint8Array(history[0])).toEqual(payload); expect(new Uint8Array(live[0])).toEqual(disposable);
    await expect.poll(() => a.reliable.bufferedAmount + a.live.bufferedAmount).toBe(0);
    expect(page.hostTraffic.relayUpgrades).toBe(4);
    expect(page.hostTraffic.relaySentBytes).toBeGreaterThan(payload.length + disposable.length);
    expect(page.hostTraffic.relayReceivedBytes).toBeGreaterThan(payload.length + disposable.length);
    expect(page.hostTraffic.rendezvousUpgrades).toBe(0);
    expect(page.hostTraffic.requestBodyBytes).toBe(0);
  } finally { a.close(); b.close(); }
});

it('delivers a live reply of several hundred KB in order through the negotiated window without refusing a piece', async () => {
  const page = await createTestPage(), guest = await page.participant(), window = { liveWindow: String(LIMITS.livePendingPackets) };
  const relay = (target: typeof page | typeof guest, peerId: string, remotePeerId: string) => createPeerRelay({
    reliable: target.relaySocket('reply-relay', peerId, remotePeerId, 'reliable', window), live: target.relaySocket('reply-relay', peerId, remotePeerId, 'live', window),
  }, { peerId, remotePeerId });
  const a = relay(page, left, right), b = relay(guest, right, left), live: Uint8Array[] = [];
  b.live.addEventListener('message', event => { live.push(new Uint8Array(event.data)); });
  try {
    await Promise.all([a.ready, b.ready]);
    const pieces = Array.from({ length: 40 }, (_value, index) => new Uint8Array(16_448).fill(index));
    for (const piece of pieces) {
      // Chronolog's live channel refuses a frame once bufferedAmount + frame exceeds 64 KiB.
      expect(a.live.bufferedAmount + piece.length).toBeLessThanOrEqual(65_536);
      a.live.send(piece);
    }
    await expect.poll(() => live.length, { timeout: 10_000 }).toBe(pieces.length);
    expect(live.map(value => value[0])).toEqual(pieces.map((_value, index) => index));
    expect(live.every(value => value.length === 16_448)).toBe(true);
    await expect.poll(() => a.live.stats.pendingPackets + a.live.stats.queuedPackets).toBe(0);
  } finally { a.close(); b.close(); }
});

it('requires authenticated protocol admission and exact reciprocal peer/lane pairing', async () => {
  const h = await create({ listener: false });
  expect((await req(`${h.api}/${path('auth')}`, { headers, anonymous: true })).status).toBe(401);
  expect((await api(h, 'GET', path('auth'), undefined, { ...headers, 'Sec-WebSocket-Protocol': 'tendriller.rendezvous.v2' })).status).toBe(400);
  const response = await req(`${h.api}/${path('auth')}`, { anonymous: true,
    headers: { ...headers, 'Sec-WebSocket-Protocol': `${PEER_RELAY_PROTOCOL}, ${h.token}` } });
  expect(response.status).toBe(101); response.webSocket!.accept();
  expect((await api(h, 'GET', path('auth'), undefined, headers)).status).toBe(409);
  expect((await api(h, 'GET', path('auth', other, left, 'live'), undefined, headers)).status).toBe(409);
  expect((await api(h, 'GET', path('auth', right, left, 'wrong'), undefined, headers)).status).toBe(400);
  response.webSocket!.close();
});

it('reserves bounded control credit and rejects reliable overflow without retaining payloads', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'bound');
  try {
    expect(left).toHaveLength(3904); expect(right).toHaveLength(3904);
    expect(left.slice(0, 3894)).toBe(right.slice(0, 3894));
    await inDO(h.id, async t => {
      const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const a = readSocketAttachment<any>(t, ws); return a.peerId === left && a.lane === 'reliable'; })!;
      for (let i = 1; i <= LIMITS.pendingPackets; i++) await t.webSocketMessage(sender, packet(i));
      const retained = sender.deserializeAttachment();
      expect(retained.pending.byteLength).toBe(24 * LIMITS.pendingPackets);
      // Cloudflare also enforces its actual structured-serialization limit on every write.
      expect(new TextEncoder().encode(JSON.stringify({ ...retained, pending: undefined })).byteLength + retained.pending.byteLength).toBeLessThan(2048);
      expect(retained.peerId).toBeUndefined(); expect(retained.remotePeerId).toBeUndefined(); expect(retained.principal).toBeUndefined();
      const durable = t.db.get<any>(`socket_state:${retained.stateRef}`, null);
      expect(durable).toMatchObject({ peerId: left, remotePeerId: right });
      expect(durable.pending).toBeUndefined(); expect(durable.received).toBeUndefined();
      expect(t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('record_log_entries','application_changes','devices')")).toEqual({ n: 0 });
      await t.webSocketMessage(sender, packet(LIMITS.pendingPackets + 1));
    });
    expect(await p.a.reliable.closed).toBe(1008);
    expect(await p.b.live.closed).toBe(1008);
    expect(await inDO(h.id, t => t.db.one("SELECT COUNT(*) AS n FROM meta WHERE k GLOB 'socket_state:*'"))).toEqual({ n: 0 });
    await expect.poll(() => p.b.reliable.messages.filter(value => value instanceof ArrayBuffer).length).toBe(LIMITS.pendingPackets);
  } finally { p.close(); }
});

it('requires an unpredictable recipient receipt before releasing send credit', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'receipt');
  try {
    p.a.reliable.socket.send(packet(1));
    await expect.poll(() => p.b.reliable.messages.length).toBe(2);
    const delivered = p.b.reliable.messages[1] as ArrayBuffer;
    expect(delivered.byteLength).toBe(28);
    expect(new Uint8Array(delivered).slice(20)).toEqual(new Uint8Array(8).fill(0x37));
    p.b.reliable.socket.send(JSON.stringify({ t: 'received', session: p.session, sequence: 1, receipt: '00'.repeat(16) }));
    expect(await p.a.reliable.closed).toBe(1008); expect(await p.b.live.closed).toBe(1008);
    expect(p.a.reliable.messages.length).toBe(1);
  } finally { p.close(); }
});

it('drops excess disposable packets without stalling the reliable lane', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'live');
  try {
    for (let sequence = 1; sequence <= LIMITS.livePendingPackets + 1; sequence++) p.a.live.socket.send(packet(sequence));
    p.a.reliable.socket.send(packet(1));
    await expect.poll(() => p.a.live.messages.length).toBe(2);
    expect(JSON.parse(p.a.live.messages[1] as string)).toEqual({ t: 'credit', session: p.session, sequence: LIMITS.livePendingPackets + 1 });
    await expect.poll(() => p.b.reliable.messages.length).toBe(2);
    expect(p.b.live.messages.filter(value => value instanceof ArrayBuffer).length).toBe(LIMITS.livePendingPackets);
  } finally { p.close(); }
});

it('bounds pending sessions per principal and expires unpaired and stalled relay sockets', async () => {
  const h = await create({ listener: false }), pending = [];
  for (let index = 0; index < LIMITS.sessionsPerPrincipal; index++) pending.push(await open(h, `quota:${index}`, left, right, 'reliable'));
  expect((await api(h, 'GET', path('quota:overflow'), undefined, headers)).status).toBe(429);
  await advance(h.id, LIMITS.pairingMs + 1); await runAlarm(h.id);
  for (const value of pending) expect(await value.closed).toBe(1008);
  const p = await pair(h, 'progress');
  try {
    p.a.reliable.socket.send(packet(1)); await expect.poll(() => p.b.reliable.messages.length).toBe(2);
    await advance(h.id, LIMITS.progressMs + 1); await runAlarm(h.id);
    expect(await p.b.live.closed).toBe(1008);
  } finally { p.close(); }
});

it('fences local revocation on every packet and rechecks account policy before expired traffic', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'revoked');
  await inDO(h.id, t => t.db.run('DELETE FROM agent_grants'));
  p.a.reliable.socket.send(packet(1)); expect(await p.a.live.closed).toBe(1008);
  expect(p.b.reliable.messages.length).toBe(1); p.close();
  const second = await create({ listener: false }), q = await pair(second, 'account');
  const account = await inDO(second.id, t => t.db.get('owner_account', ''));
  await env.ACCOUNTS.prepare('UPDATE accounts SET suspended_at=? WHERE id=?').bind(Date.now(), account).run();
  await advance(second.id, LIMITS.authorizationMs + 1);
  q.a.reliable.socket.send(packet(1));
  expect(await q.a.reliable.closed).toBe(4003); expect(await q.b.live.closed).toBe(4003); q.close();
  const third = await create({ listener: false }), r = await pair(third, 'policy-outage');
  await advance(third.id, LIMITS.authorizationMs + 1);
  await inDO(third.id, async t => {
    const original = t.env.ACCOUNTS;
    t.env.ACCOUNTS = { prepare() { throw new Error('Injected account policy outage'); } } as unknown as D1Database;
    const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable'; })!;
    try { await handleRelayMessage(t, sender, packet(1)); } finally { t.env.ACCOUNTS = original; }
  });
  expect(await r.a.reliable.closed).toBe(4003); expect(await r.b.live.closed).toBe(4003); r.close();
});

it('does no idle authorization work and retains only actual relay deadlines', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'lifetime');
  let checks = 0;
  const restore = await policy(h.id, async (_query, read) => { checks++; return read(); });
  try {
    const expiry = await inDO(h.id, t => {
      const deadline = t.ctx.getWebSockets('peer-relay')[0].deserializeAttachment().expiresAt;
      expect(nextRelayDeadline(t)).toBe(deadline);
      return deadline;
    });
    // A conservative alarm left over from pairing can run once, but never renews policy.
    await advance(h.id, LIMITS.authorizationMs + 1); await runAlarm(h.id);
    await inDO(h.id, async t => {
      expect(nextRelayDeadline(t)).toBe(expiry);
      expect(await t.ctx.storage.getAlarm()).toBe(expiry - t.skew);
    });
    expect(checks).toBe(0);
    p.a.reliable.socket.send(packet(1)); await expect.poll(() => p.b.reliable.messages.length).toBe(2);
    expect(checks).toBe(1);
    p.b.reliable.socket.send(receipt(p.session, p.b.reliable.messages[1] as ArrayBuffer));
    await expect.poll(() => p.a.reliable.messages.length).toBe(2);
    await advance(h.id, LIMITS.lifetimeMs); await runAlarm(h.id);
    expect(await p.a.reliable.closed).toBe(1008); expect(await p.b.live.closed).toBe(1008);
    expect(checks).toBe(1);
  } finally { await restore(); p.close(); }
});

it('shares one traffic-triggered policy read across a full bidirectional burst and preserves lane order and receipts', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'burst-refresh');
  const started = deferred(), release = deferred();
  let checks = 0;
  const restore = await policy(h.id, async (_query, read) => {
    checks++; const result = await read(); started.resolve(); await release.promise; return result;
  });
  try {
    await advance(h.id, LIMITS.authorizationMs + 1);
    // Exercise all existing sender credit in both directions while one D1 read is pending.
    for (let i = 1; i <= LIMITS.pendingPackets; i++) {
      p.a.reliable.socket.send(packet(i, LIMITS.pendingBytes / LIMITS.pendingPackets));
      p.b.reliable.socket.send(packet(i, LIMITS.pendingBytes / LIMITS.pendingPackets));
    }
    for (let sequence = 1; sequence <= LIMITS.livePendingPackets; sequence++) {
      p.a.live.socket.send(packet(sequence, LIMITS.packetBytes)); p.b.live.socket.send(packet(sequence, LIMITS.packetBytes));
    }
    await started.promise;
    expect(p.all.every(value => value.messages.length === 1)).toBe(true);
    expect(checks).toBe(1);
    release.resolve();
    // Drain the full two-megabyte burst through real Worker sockets. The default
    // one-second assertion window is shorter than a contended test transport;
    // this bound remains well inside the relay's 30-second progress lease.
    await expect.poll(() => p.a.reliable.messages.length + p.b.reliable.messages.length, { timeout: 5000 }).toBe(2 + 2 * LIMITS.pendingPackets);
    await expect.poll(() => p.a.live.messages.length + p.b.live.messages.length, { timeout: 5000 }).toBe(2 + 2 * LIMITS.livePendingPackets);
    await inDO(h.id, async t => {
      for (const [peerId, lanes] of [[left, p.a], [right, p.b]] as const) for (const lane of ['reliable', 'live'] as const) {
        const delivered = lanes[lane].messages.slice(1) as ArrayBuffer[];
        expect(delivered.map(message => new DataView(message).getUint32(0))).toEqual(
          Array.from({ length: delivered.length }, (_, index) => index + 1));
        const sender = t.ctx.getWebSockets('peer-relay').find(ws => {
          const value = readSocketAttachment<any>(t, ws); return value.peerId === peerId && value.lane === lane;
        })!;
        for (const message of delivered) await t.webSocketMessage(sender, receipt(p.session, message));
      }
    });
    await expect.poll(() => p.all.reduce((sum, value) => sum + value.messages.filter(message => typeof message === 'string').length, 0), { timeout: 5000 })
      .toBe(4 + 2 * (LIMITS.pendingPackets + LIMITS.livePendingPackets));
    expect(checks).toBe(1);
    // A later authorization window must read policy again; no account-policy TTL outlives it.
    await advance(h.id, LIMITS.authorizationMs + 1);
    await inDO(h.id, async t => {
      const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable'; })!;
      await t.webSocketMessage(sender, packet(LIMITS.pendingPackets + 1));
    });
    await expect.poll(() => p.b.reliable.messages.filter(message => message instanceof ArrayBuffer).length, { timeout: 5000 }).toBe(LIMITS.pendingPackets + 1);
    expect(checks).toBe(2);
  } finally { release.resolve(); await restore(); p.close(); }
});

it.each(['local revocation', 'owner change', 'authorization window', 'disconnect'] as const)(
  'discards a pending renewal after %s and ignores its late policy result', async reason => {
    const h = await create({ listener: false }), p = await pair(h, `late-${reason.replaceAll(' ', '-')}`);
    const started = deferred(), release = deferred();
    const restore = await policy(h.id, async (_query, read) => {
      const result = await read(); started.resolve(); await release.promise; return result;
    });
    try {
      await advance(h.id, LIMITS.authorizationMs + 1);
      const handled = inDO(h.id, t => {
        const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable'; })!;
        return t.webSocketMessage(sender, packet(1));
      });
      await started.promise;
      if (reason === 'local revocation') await inDO(h.id, t => t.db.run('DELETE FROM agent_grants'));
      if (reason === 'owner change') {
        await env.ACCOUNTS.batch([
          env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts(id,created_at) VALUES(?,?)').bind('replacement-owner',Date.now()),
          env.ACCOUNTS.prepare('UPDATE tendrils SET owner_account=? WHERE id=?').bind('replacement-owner',h.id),
        ]);
        await inDO(h.id, t => t.db.set('owner_account', 'replacement-owner'));
      }
      if (reason === 'authorization window') await advance(h.id, LIMITS.authorizationMs);
      if (reason === 'disconnect') {
        await inDO(h.id, t => closeRelay(t, t.ctx.getWebSockets('peer-relay')[0]));
        await handled; // Close releases the waiting handler without needing the D1 result.
      }
      release.resolve(); await handled;
      await p.b.reliable.closed;
      expect(p.b.reliable.messages.length).toBe(1);
      await inDO(h.id, t => {
        if (reason === 'owner change') expect(t.db.get('owner_account',null)).toBe('replacement-owner');
        expect(t.ctx.getWebSockets('peer-relay').filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN)).toHaveLength(0);
      });
    } finally { release.resolve(); await restore(); p.close(); }
  },
);

it('rechecks local guest authority after the separate account-policy query yields', async () => {
  const page = await createTestPage(), guest = await page.participant();
  const { id } = await (await page.api('GET', '')).json() as { id: string };
  const relay = (socket: typeof page.relaySocket, peerId: string, remotePeerId: string) => createPeerRelay({
    reliable: socket('guest-refresh', peerId, remotePeerId, 'reliable'), live: socket('guest-refresh', peerId, remotePeerId, 'live'),
  }, { peerId, remotePeerId });
  const a = relay(page.relaySocket, left, right), b = relay(guest.relaySocket, right, left);
  await Promise.all([a.ready, b.ready]);
  const started = deferred(), release = deferred();
  let checks = 0, delivered = 0;
  b.reliable.addEventListener('message', () => { delivered++; });
  const restore = await policy(id, async (query, read) => {
    checks++; const result = await read();
    if (query.startsWith('SELECT 1 FROM accounts')) { started.resolve(); await release.promise; }
    return result;
  });
  try {
    await advance(id, LIMITS.authorizationMs + 1);
    a.reliable.send(new Uint8Array([1]));
    await started.promise;
    expect(checks).toBe(2); // One page-policy read and one distinct participant account.
    await inDO(id, t => t.db.run('DELETE FROM guest_accounts'));
    release.resolve();
    await expect.poll(() => a.signal.aborted && b.signal.aborted).toBe(true);
    expect(delivered).toBe(0);
  } finally { release.resolve(); await restore(); a.close(); b.close(); }
});

it('uses the page-policy owner check for both lanes of an owner participant', async () => {
  const page = await createTestPage();
  const { id } = await (await page.api('GET', '')).json() as { id: string };
  const relay = (socket: typeof page.relaySocket, peerId: string, remotePeerId: string) => createPeerRelay({
    reliable: socket('owner-refresh', peerId, remotePeerId, 'reliable'), live: socket('owner-refresh', peerId, remotePeerId, 'live'),
  }, { peerId, remotePeerId });
  const a = relay(page.relaySocket, left, right), b = relay(page.ownerRelaySocket, right, left);
  await Promise.all([a.ready, b.ready]);
  let checks = 0, delivered = 0;
  b.reliable.addEventListener('message', () => { delivered++; });
  const restore = await policy(id, async (_query, read) => { checks++; return read(); });
  try {
    await advance(id, LIMITS.authorizationMs + 1);
    a.reliable.send(new Uint8Array([1]));
    await expect.poll(() => delivered).toBe(1);
    await expect.poll(() => a.reliable.bufferedAmount).toBe(0);
    expect(checks).toBe(1);
    const account = await inDO(id, t => t.db.get('owner_account', ''));
    await env.ACCOUNTS.prepare('UPDATE accounts SET suspended_at=? WHERE id=?').bind(Date.now(), account).run();
    await advance(id, LIMITS.authorizationMs + 1);
    a.reliable.send(new Uint8Array([2]));
    await expect.poll(() => a.signal.aborted && b.signal.aborted).toBe(true);
    expect(checks).toBe(2); expect(delivered).toBe(1);
  } finally { await restore(); a.close(); b.close(); }
});

it('counts a timely receipt during authorization and only releases credit after approval', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'receipt-during-refresh');
  const started = deferred(), release = deferred();
  try {
    p.a.reliable.socket.send(packet(1));
    await expect.poll(() => p.b.reliable.messages.length).toBe(2);
    await inDO(h.id, t => {
      for (const ws of t.ctx.getWebSockets('peer-relay')) {
        const attachment = ws.deserializeAttachment();
        ws.serializeAttachment({ ...attachment, authorizedUntil: t.now() - 1,
          progressAt: t.now() - LIMITS.progressMs + 1000 });
      }
    });
    const restore = await policy(h.id, async (_query, read) => {
      const result = await read(); started.resolve(); await release.promise; return result;
    });
    try {
      p.b.reliable.socket.send(receipt(p.session, p.b.reliable.messages[1] as ArrayBuffer));
      await started.promise;
      expect(p.a.reliable.messages).toHaveLength(1);
      await advance(h.id, 1100);
      release.resolve();
      await expect.poll(() => p.a.reliable.messages.length).toBe(2);
      expect(JSON.parse(p.a.reliable.messages[1] as string)).toMatchObject({ t: 'credit', sequence: 1 });
    } finally { release.resolve(); await restore(); }
  } finally { p.close(); }
});

it('times out stalled reauthorization, settles waiting traffic, and cannot forward a late D1 result', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'refresh-timeout');
  const started = deferred(), release = deferred(), returned = deferred();
  const restore = await policy(h.id, async (_query, read) => {
    const result = await read(); started.resolve(); await release.promise; returned.resolve(); return result;
  });
  try {
    await advance(h.id, LIMITS.authorizationMs + 1);
    const handled = inDO(h.id, t => {
      const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable'; })!;
      return t.webSocketMessage(sender, packet(1));
    });
    await started.promise;
    expect(await p.b.reliable.closed).toBe(4003);
    await handled;
    expect(p.b.reliable.messages.length).toBe(1);
    release.resolve(); await returned.promise;
    await inDO(h.id, t => {
      expect(t.ctx.getWebSockets('peer-relay').filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN)).toHaveLength(0);
    });
    expect(p.b.reliable.messages.length).toBe(1);
  } finally { release.resolve(); await restore(); p.close(); }
});

it('bounds queued events and bytes while a shared policy request is stalled', async () => {
  for (const size of [1, LIMITS.packetBytes]) {
    const h = await create({ listener: false }), p = await pair(h, `refresh-bound-${size}`);
    const release = deferred();
    let checks = 0;
    const restore = await policy(h.id, async (_query, read) => {
      checks++; const result = await read(); await release.promise; return result;
    });
    try {
      await advance(h.id, LIMITS.authorizationMs + 1);
      const handled = inDO(h.id, t => {
        const sender = t.ctx.getWebSockets('peer-relay').find(ws => { const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable'; })!;
        const waiting = handleRelayMessage(t, sender, packet(1, size));
        // Tiny frames hit the event cap; maximal frames hit the byte cap first.
        for (let sequence = 2; sequence <= 4 * (LIMITS.pendingPackets + LIMITS.livePendingPackets) + 1; sequence++) handleRelayMessage(t, sender, packet(sequence, size));
        return waiting;
      });
      expect(await p.b.reliable.closed).toBe(1008);
      await handled;
      expect(checks).toBe(1);
      expect(p.b.reliable.messages.length).toBe(1);
    } finally { release.resolve(); await restore(); p.close(); }
  }
});

it('reconstructs expired admission from hibernation attachments and reauthorizes on the next traffic', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'hibernate-refresh');
  try {
    // Persist an expired lease in the attachment, then really evict the object.
    await inDO(h.id, t => {
      for (const ws of t.ctx.getWebSockets('peer-relay')) ws.serializeAttachment({ ...ws.deserializeAttachment(), authorizedUntil: 0 });
    });
    await evictDurableObject(stub(h.id));
    let checks = 0;
    const restore = await policy(h.id, async (_query, read) => { checks++; return read(); });
    try {
      p.a.reliable.socket.send(packet(1)); await expect.poll(() => p.b.reliable.messages.length).toBe(2);
      expect(checks).toBe(1);
      await inDO(h.id, t => t.db.run('DELETE FROM agent_grants'));
      p.a.reliable.socket.send(packet(2));
      expect(await p.b.reliable.closed).toBe(1008);
      expect(p.b.reliable.messages.length).toBe(2);
    } finally { await restore(); }
  } finally { p.close(); }
});

it('retains the live window and outstanding receipts across hibernation', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'hibernate-live');
  // Real Worker socket delivery shares the test transport with all parallel suites.
  // Allow the same 5-second observation budget as the full-window burst test;
  // production authorization, progress and lifetime deadlines stay unchanged.
  const delivery = { timeout: 5000 };
  try {
    for (let sequence = 1; sequence <= LIMITS.livePendingPackets; sequence++) p.a.live.socket.send(packet(sequence, LIMITS.packetBytes));
    await expect.poll(() => p.b.live.messages.length, delivery).toBe(1 + LIMITS.livePendingPackets);
    await evictDurableObject(stub(h.id));
    await inDO(h.id, t => {
      const socket = t.ctx.getWebSockets('peer-relay').find(ws => {
        const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'live';
      })!;
      expect(readSocketAttachment(t, socket)).toMatchObject({ peerId: left, remotePeerId: right });
      const sender = socket.deserializeAttachment();
      expect(sender.liveWindow).toBe(LIMITS.livePendingPackets);
      expect(sender.received).toBe(LIMITS.livePendingPackets);
      expect(sender.pending.byteLength).toBe(24 * LIMITS.livePendingPackets);
    });
    for (const message of p.b.live.messages.slice(1)) p.b.live.socket.send(receipt(p.session, message as ArrayBuffer));
    await expect.poll(() => p.a.live.messages.length, delivery).toBe(1 + LIMITS.livePendingPackets);
    expect(p.a.live.messages.slice(1).map(message => JSON.parse(message as string).sequence)).toEqual(
      Array.from({ length: LIMITS.livePendingPackets }, (_, index) => index + 1));
    p.a.live.socket.send(packet(LIMITS.livePendingPackets + 1));
    await expect.poll(() => p.b.live.messages.length, delivery).toBe(2 + LIMITS.livePendingPackets);
  } finally { p.close(); }
});

it('fails closed when durable relay authority is unavailable after hibernation', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'missing-authority');
  try {
    await inDO(h.id, t => {
      const sender = t.ctx.getWebSockets('peer-relay').find(ws => {
        const value = readSocketAttachment<any>(t, ws); return value.peerId === left && value.lane === 'reliable';
      })!;
      t.db.del(`socket_state:${sender.deserializeAttachment().stateRef}`);
    });
    await evictDurableObject(stub(h.id));
    p.a.reliable.socket.send(packet(1));
    expect(await p.a.reliable.closed).toBe(4003);
    expect(p.b.reliable.messages).toHaveLength(1);
  } finally { p.close(); }
});

it('rejects oversized and out-of-order packets before forwarding their payloads', async () => {
  for (const invalid of [packet(1, LIMITS.packetBytes + 1), packet(2)]) {
    const h = await create({ listener: false }), p = await pair(h, 'invalid');
    try {
      p.a.reliable.socket.send(invalid);
      expect(await p.b.reliable.closed).toBe(1008); expect(p.b.reliable.messages.length).toBe(1);
    } finally { p.close(); }
  }
});

it('closes all lanes on disconnect and isolates stale close events from a reused channel', async () => {
  const h = await create({ listener: false }), p = await pair(h, 'reused');
  let retired!: WebSocket;
  await inDO(h.id, t => { retired = t.ctx.getWebSockets('peer-relay')[0]; });
  p.a.reliable.socket.close(); await Promise.all(p.all.map(value => value.closed));
  const next = await pair(h, 'reused');
  try {
    expect(next.session).not.toBe(p.session);
    await inDO(h.id, t => closeRelay(t, retired));
    next.a.reliable.socket.send(packet(1)); await expect.poll(() => next.b.reliable.messages.length).toBe(2);
  } finally { next.close(); }
});
