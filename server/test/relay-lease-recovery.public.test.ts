import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import { PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';
import { readSocketAttachment } from '../src/socket-state';
import { api, create, createPage, inDO, stub, testPeerId, type Handle } from './helpers';

const left = testPeerId('lease-left'), right = testPeerId('lease-right');
const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_RELAY_PROTOCOL };
type Lane = 'reliable' | 'live';
type LeaseRow = { session_id: string; page_id: string; expires_at: number };
const path = (channel: string, peerId: string, remotePeerId: string, lane: Lane) =>
  `peers/relay?${new URLSearchParams({ channel, peerId, remotePeerId, lane })}`;

async function open(h: Handle, channel: string, peerId: string, remotePeerId: string, lane: Lane) {
  const response = await api(h, 'GET', path(channel, peerId, remotePeerId, lane), undefined, headers);
  expect(response.status).toBe(101);
  const socket = response.webSocket!, messages: (string | ArrayBuffer)[] = [];
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('message', event => { messages.push(event.data); });
  const closed = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code)));
  socket.accept();
  return { socket, messages, closed };
}

async function pair(h: Handle, channel: string) {
  const a = { reliable: await open(h, channel, left, right, 'reliable'), live: await open(h, channel, left, right, 'live') };
  const b = { reliable: await open(h, channel, right, left, 'reliable'), live: await open(h, channel, right, left, 'live') };
  const all = [a.reliable, a.live, b.reliable, b.live];
  await expect.poll(() => all.every(value => value.messages.length === 1)).toBe(true);
  const session: string = JSON.parse(a.reliable.messages[0] as string).session;
  return { a, b, all, session, close() { for (const value of all) try { value.socket.close(); } catch {} } };
}
type Pair = Awaited<ReturnType<typeof pair>>;

async function exchange(p: Pair, sequence: number) {
  const before = p.b.reliable.messages.length;
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setUint32(0, sequence);
  bytes.fill(0x37, 4);
  p.a.reliable.socket.send(bytes.buffer);
  await expect.poll(() => p.b.reliable.messages.length).toBe(before + 1);
  const delivered = p.b.reliable.messages[before] as ArrayBuffer;
  expect(new Uint8Array(delivered).slice(20)).toEqual(bytes.slice(4));
  const receipt = Array.from(new Uint8Array(delivered).slice(4, 20), byte => byte.toString(16).padStart(2, '0')).join('');
  const credits = p.a.reliable.messages.length;
  p.b.reliable.socket.send(JSON.stringify({ t: 'received', session: p.session, sequence, receipt }));
  await expect.poll(() => p.a.reliable.messages.length).toBe(credits + 1);
  expect(JSON.parse(p.a.reliable.messages[credits] as string)).toEqual({ t: 'credit', session: p.session, sequence });
}

async function leases(account: string): Promise<LeaseRow[]> {
  const result = await env.ACCOUNTS!.prepare('SELECT session_id, page_id, expires_at FROM active_relay_leases WHERE account_id = ? ORDER BY session_id')
    .bind(account).all<LeaseRow>();
  return result.results;
}

async function storedSessionCount(h: Handle, session: string): Promise<number> {
  return inDO(h.id, t => t.db.all<{ k: string }>("SELECT k FROM meta WHERE k GLOB 'socket_state:*'")
    .filter(({ k }) => t.db.get<{ session?: string } | null>(k, null)?.session === session).length);
}

async function abort(h: Handle) {
  let requested = false;
  try { await inDO(h.id, t => { requested = true; t.ctx.abort('Relay lease crash recovery regression'); }); }
  catch (error) { if (!requested) throw error; }
  expect(requested).toBe(true);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Fail or pause only the selected real D1 operation; every other call stays real. */
async function interceptD1Runs(id: string, check: (query: string, execute: () => Promise<D1Result>) => Promise<D1Result>) {
  let restore!: () => void;
  await inDO(id, t => {
    const original = t.env.ACCOUNTS;
    const wrap = (statement: D1PreparedStatement, query: string): D1PreparedStatement => new Proxy(statement, { get(target, key) {
      if (key === 'bind') return (...bindings: unknown[]) => wrap(target.bind(...bindings), query);
      if (key === 'run') return (...args: unknown[]) => check(query, () => Reflect.apply(target.run, target, args));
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

async function expectAccountCap(h: Handle, channel: string) {
  // This page holds seven sessions: its eighth fits the per-page budget, but
  // the sibling page's eighth account-wide lease must still block pairing.
  const partial = [await open(h, channel, left, right, 'reliable'), await open(h, channel, left, right, 'live'),
    await open(h, channel, right, left, 'reliable')];
  try {
    const response = await api(h, 'GET', path(channel, right, left, 'live'), undefined, headers);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: 'quota_exceeded', quota: 'relay_concurrent', limit: 8, used: 8 } });
  } finally { for (const value of partial) try { value.socket.close(); } catch {} }
}

it('reclaims eight-slot account capacity after an abrupt page restart without releasing a live sibling page', async () => {
  const main = await create({ listener: false });
  const sibling = await createPage({ token: main.token, agent: main.agent });
  expect(await inDO(sibling.id, t => t.db.get('owner_account', null))).toBe(main.account);
  const original: Pair[] = [], replacement: Pair[] = [];
  const survivor = await pair(sibling, 'survivor');
  try {
    for (let i = 0; i < 7; i++) original.push(await pair(main, `before-crash-${i}`));
    const before = await leases(main.account!);
    expect(before.map(row => row.session_id)).toEqual([...original.map(p => p.session), survivor.session].sort());
    expect(before).toHaveLength(8);
    expect(before.every(row => row.expires_at > Date.now())).toBe(true);
    await evictDurableObject(stub(sibling.id));
    await exchange(survivor, 1);
    await abort(main);

    // Read D1 directly before waking the crashed page. These are real leases
    // whose normal WebSocket close handler did not run; no clock is advanced.
    expect(await leases(main.account!)).toEqual(before);
    for (let i = 0; i < 7; i++) replacement.push(await pair(main, `after-crash-${i}`));
    const after = await leases(main.account!);
    expect(after.map(row => row.session_id)).toEqual([...replacement.map(p => p.session), survivor.session].sort());
    expect(after).toHaveLength(8);
    expect(Date.now()).toBeLessThan(Math.min(...before.map(row => row.expires_at)));
    await exchange(replacement[0], 1);
    await exchange(survivor, 2);
    await expectAccountCap(main, 'still-eight');
    expect(await leases(main.account!)).toEqual(after);
  } finally { for (const p of [...original, ...replacement, survivor]) p.close(); }
});

it('preserves all eight hibernated leases when orphan metadata still names a live relay session', async () => {
  const h = await create({ listener: false }), pairs: Pair[] = [];
  try {
    for (let i = 0; i < 8; i++) pairs.push(await pair(h, `hibernated-${i}`));
    const before = await leases(h.account!);
    expect(before).toHaveLength(8);
    const orphanKey = await inDO(h.id, t => {
      const ws = t.ctx.getWebSockets('peer-relay').find(socket => readSocketAttachment<{ session: string }>(t, socket)?.session === pairs[0].session)!;
      const stored = t.db.get(`socket_state:${ws.deserializeAttachment().stateRef}`, null);
      expect(stored).not.toBeNull();
      // A stale row may outlive one lane's reference. It is not evidence that
      // the session died while another hibernatable lane still references it.
      const key = `socket_state:${crypto.randomUUID()}`;
      t.db.set(key, stored);
      return key;
    });
    await evictDurableObject(stub(h.id));
    await exchange(pairs[0], 1);
    await exchange(pairs[7], 1);
    expect(await leases(h.account!)).toEqual(before);
    await expect.poll(() => inDO(h.id, t => t.db.get(orphanKey, null))).toBeNull();
    expect(await storedSessionCount(h, pairs[0].session)).toBe(4);
    const refused = await api(h, 'GET', path('ninth-live', left, right, 'reliable'), undefined, headers);
    expect(refused.status).toBe(429);
    expect(await leases(h.account!)).toEqual(before);
  } finally { for (const p of pairs) p.close(); }
});

it('retains failed D1 lease cleanup across close and retries it before admitting another relay', async () => {
  const h = await create({ listener: false }), pairs: Pair[] = [];
  let failing = true, attempts = 0;
  let restore = async () => {};
  try {
    for (let i = 0; i < 8; i++) pairs.push(await pair(h, `release-failure-${i}`));
    expect(await leases(h.account!)).toHaveLength(8);
    const retired = pairs[0];
    restore = await interceptD1Runs(h.id, async (query, execute) => {
      if (/^DELETE\s+FROM\s+active_relay_leases\s+WHERE\s+session_id\s*=/i.test(query)) {
        attempts++;
        if (failing) throw new Error('Injected D1 lease release outage');
      }
      return execute();
    });
    retired.a.reliable.socket.close();
    await Promise.all(retired.all.map(value => value.closed));
    await expect.poll(() => attempts).toBeGreaterThan(0);
    expect((await leases(h.account!)).map(row => row.session_id)).toContain(retired.session);
    expect(await storedSessionCount(h, retired.session)).toBeGreaterThan(0);
    const attemptsBeforeAdmission = attempts;
    const refused = await api(h, 'GET', path('while-d1-unavailable', left, right, 'reliable'), undefined, headers);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: 'relay_recovery_unavailable' } });
    expect(attempts).toBeGreaterThan(attemptsBeforeAdmission);
    expect(await storedSessionCount(h, retired.session)).toBeGreaterThan(0);
    expect(await leases(h.account!)).toHaveLength(8);

    failing = false;
    const replacement = await pair(h, 'after-d1-recovery');
    pairs.push(replacement);
    const after = await leases(h.account!);
    expect(after).toHaveLength(8);
    expect(after.map(row => row.session_id)).not.toContain(retired.session);
    expect(after.map(row => row.session_id)).toContain(replacement.session);
    expect(await storedSessionCount(h, retired.session)).toBe(0);
    await exchange(replacement, 1);
    await exchange(pairs[7], 1);
  } finally {
    failing = false;
    await restore();
    for (const p of pairs) p.close();
  }
});

it('cannot publish a fourth lane or orphan its lease after its original endpoints close during D1 acquisition', async () => {
  const h = await create({ listener: false }), channel = 'delayed-insert';
  const partial: Awaited<ReturnType<typeof open>>[] = [];
  const release = deferred();
  let restore = async () => {};
  let pending: Promise<Response> | undefined, replacement: Pair | undefined;
  let paused = false, inserted = false;
  try {
    partial.push(await open(h, channel, left, right, 'reliable'));
    partial.push(await open(h, channel, left, right, 'live'));
    partial.push(await open(h, channel, right, left, 'reliable'));
    const session = await inDO(h.id, t => {
      const sessions = new Set(t.ctx.getWebSockets('peer-relay').map(ws => readSocketAttachment<{ session: string }>(t, ws)?.session));
      expect(sessions.size).toBe(1);
      const value = [...sessions][0];
      expect(typeof value).toBe('string');
      return value!;
    });
    expect(await leases(h.account!)).toEqual([]);
    restore = await interceptD1Runs(h.id, async (query, execute) => {
      if (!paused && /^INSERT\s+INTO\s+active_relay_leases\b/i.test(query)) {
        paused = true;
        await release.promise;
      }
      const result = await execute();
      if (/^INSERT\s+INTO\s+active_relay_leases\b/i.test(query)) inserted = result.success;
      return result;
    });
    pending = api(h, 'GET', path(channel, right, left, 'live'), undefined, headers);
    // Poll in the client test context instead of awaiting a promise resolved
    // inside the page DO, which would transfer ownership of the following I/O.
    await expect.poll(() => paused).toBe(true);
    partial[0].socket.close();
    await Promise.all(partial.map(value => value.closed));
    expect(await inDO(h.id, t => t.ctx.getWebSockets('peer-relay').filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN).length)).toBe(0);
    // The request is still about to commit a real lease. Its durable release
    // intent must survive even though every original endpoint has gone away.
    expect(await storedSessionCount(h, session)).toBe(3);
    expect(await leases(h.account!)).toEqual([]);
    release.resolve();
    const response = await pending;
    expect(inserted).toBe(true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'peer_channel_full' } });
    await expect.poll(() => leases(h.account!)).toEqual([]);
    await expect.poll(() => storedSessionCount(h, session)).toBe(0);
    expect(await inDO(h.id, t => t.ctx.getWebSockets('peer-relay').filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN).length)).toBe(0);
    replacement = await pair(h, channel);
    expect(replacement.session).not.toBe(session);
    expect((await leases(h.account!)).map(row => row.session_id)).toEqual([replacement.session]);
    await exchange(replacement, 1);
  } finally {
    release.resolve();
    await pending?.catch(() => undefined);
    await restore();
    for (const value of partial) try { value.socket.close(); } catch {}
    replacement?.close();
  }
});
