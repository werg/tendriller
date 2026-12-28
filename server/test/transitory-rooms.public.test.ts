import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { advance, create, inDO, ownerHeaders, req, runAlarm } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import {
  connectLogService,
  createLog,
  createLogIdentity,
  decodeLogWire,
  encodeLogWire,
  signHostRequest,
} from '@chronolog/peer-session/log-service';
import { handleLogSignalMessage, closeLogSignalSocket, noteAuthorityMark, pushSignal } from '../src/log-service';
import { sharedFileKey } from '../src/shared-files';

async function publishPublicDemoPage() {
  const handle = await create();
  const headers = ownerHeaders(handle.page_url);
  const fetcher = (input: string | URL | Request, init?: RequestInit) => req(
    input instanceof Request ? input.url : String(input),
    { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } },
  );
  const host = connectLogService(`${handle.page_url}_tendril/log`, { fetch: fetcher });
  await createLog(host, { creator: createLogIdentity(), creatorAccountId: handle.account! });
  const files = [
    ['index.html', '<!doctype html><h1>Chronolog OS Demo</h1>', 'text/html'],
    ['alias.html', '<!doctype html><h1>Chronolog OS Demo</h1>', 'text/html'],
    ['configuration.json', JSON.stringify({
      applicationId: handle.application.id,
      page_url: handle.page_url,
      privateLog: false,
      params: { title: 'Chronolog OS Demo', demoMode: true },
    }), 'application/json'],
  ];
  await inDO(handle.id, async t => {
    t.db.set('open_readers', true);
    t.db.set('open_writers', true);
    const rows = new Map();
    for (const [path, value, type] of files) {
      if (!path || !value || !type) throw new Error('Expected tuple');
      const bytes = new TextEncoder().encode(value);
      const hash = await sha256Hex(bytes);
      await storeContent(t, bytes.slice().buffer, type);
      rows.set(path, { path, hash, type, size: bytes.length });
    }
    await createVersion(t, rows, null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
  });
  return handle;
}

it('creates anonymous open & closed transitory shared rooms, syncs room-meta to parent, and gates closed rooms to invite links', async () => {
  const parent = await publishPublicDemoPage();
  const parentOrigin = new URL(parent.page_url).origin;

  // 1. Anonymous visitor (no cookie / no session) creates an OPEN transitory room on bare URL.
  const openRes = await req(`${parentOrigin}/_tendril/forks`, {
    method: 'POST',
    headers: { Origin: parentOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'anon-open-room-1',
      name: 'Retro Lounge',
      description: 'Hacking on Python and Life together',
      mode: 'closed',
      announce: true,
      keepParentWriters: false,
      transitory: true,
      visibility: 'open',
      participantCap: 10,
      style: { wallpaper: 'dusk', accent: 'amber', theme: 'dark', chrome: 'glass' },
    }),
  });
  expect(openRes.status).toBe(201);
  type RoomForkJson = { id: string; transitory: boolean; visibility: string; participantCap: number; bare_url: string; invite_url: string; page_url: string; forkHandoff: Record<string, unknown> };
  const openRoom = await openRes.json() as RoomForkJson;
  expect(openRoom.transitory).toBe(true);
  expect(openRoom.visibility).toBe('open');
  expect(openRoom.participantCap).toBe(10);
  expect(openRoom.bare_url).toBe(`${new URL(openRoom.page_url).origin}/`);
  expect(openRoom.invite_url).toBe(openRoom.page_url);
  expect(openRoom.forkHandoff).toMatchObject({ requestId: 'anon-open-room-1', sourceOrigin: parentOrigin, mode: 'closed' });

  await inDO(openRoom.id, t => {
    const hash = (path: string) => t.db.one<{ hash: string }>(
      'SELECT hash FROM version_files WHERE version = 1 AND path = ?', path,
    )?.hash;
    expect(hash('index.html')).toBeTruthy();
    expect(hash('alias.html')).toBe(hash('index.html'));
  });

  // Verify rewritten configuration.json puts the fork immediately in shared mode.
  const cfgRow = await inDO(openRoom.id, t =>
    t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
  );
  const cfg = JSON.parse(await (await env.FILES.get(sharedFileKey(cfgRow!.hash)))!.text());
  expect(cfg.privateLog).toBe(false);
  expect(cfg.transitoryRoom).toBe(true);
  expect(cfg.params).toMatchObject({
    title: 'Retro Lounge',
    description: 'Hacking on Python and Life together',
    roomVisibility: 'open',
    initialScope: 'shared',
    transitoryRoom: true,
    participantCap: 10,
    roomStyle: { wallpaper: 'dusk', accent: 'amber', theme: 'dark', chrome: 'glass' },
  });

  // Parent public room list immediately exposes the open room's metadata.
  const list1 = await (await req(`${parentOrigin}/_tendril/forks`)).json() as { forks: Record<string, unknown>[] };
  expect(list1.forks).toHaveLength(1);
  expect(list1.forks[0]).toMatchObject({
    id: openRoom.id,
    name: 'Retro Lounge',
    description: 'Hacking on Python and Life together',
    style: { wallpaper: 'dusk', accent: 'amber', theme: 'dark', chrome: 'glass' },
    visibility: 'open',
    participants: 0,
    participantCap: 10,
    transitory: true,
  });

  // Anonymous visitor can query _tendril/log/page (mayCreate: true) and openLog on the transitory room!
  const openOrigin = new URL(openRoom.page_url).origin;
  const pageInfo = await (await req(`${openOrigin}/_tendril/log/page`)).json() as { logId: string | null; mayCreate: boolean; room: Record<string, unknown> };
  expect(pageInfo.logId).toBeNull();
  expect(pageInfo.mayCreate).toBe(true);
  expect(pageInfo.room).toMatchObject({ participants: 0, participantCap: 10, visibility: 'open', transitory: true });

  const anonHost = connectLogService(`${openOrigin}/_tendril/log`, {
    fetch: (input, init) => req(typeof input === 'string' ? input : String(input), {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: openOrigin },
    }),
  });
  const createdGenesis = await createLog(anonHost, { creator: createLogIdentity() });
  expect(createdGenesis.logId).toMatch(/^[0-9a-f]{64}$/);

  // PATCH _tendril/room-meta updates name, description & style and syncs live to parent!
  const patchRes = await req(`${openOrigin}/_tendril/room-meta`, {
    method: 'PATCH',
    headers: { Origin: openOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Midnight Matrix',
      description: 'Updated live from inside the OS',
      style: { wallpaper: 'matrix', accent: 'emerald', theme: 'dark', chrome: 'retro' },
    }),
  });
  expect(patchRes.status).toBe(200);
  const meta = await patchRes.json() as Record<string, unknown>;
  expect(meta).toMatchObject({
    name: 'Midnight Matrix',
    description: 'Updated live from inside the OS',
    style: { wallpaper: 'matrix', accent: 'emerald', theme: 'dark', chrome: 'retro' },
    visibility: 'open',
    inviteUrl: openRoom.page_url,
  });

  const list2 = await (await req(`${parentOrigin}/_tendril/forks`)).json() as { forks: Record<string, unknown>[] };
  expect(list2.forks[0]).toMatchObject({
    id: openRoom.id,
    name: 'Midnight Matrix',
    description: 'Updated live from inside the OS',
    style: { wallpaper: 'matrix', accent: 'emerald', theme: 'dark', chrome: 'retro' },
  });

  // Flipping visibility to 'closed' removes it from the parent public directory and gates bare URL!
  const closeToggle = await req(`${openOrigin}/_tendril/room-meta`, {
    method: 'PATCH',
    headers: { Origin: openOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ visibility: 'closed' }),
  });
  expect(closeToggle.status).toBe(200);
  const list3 = await (await req(`${parentOrigin}/_tendril/forks`)).json() as { forks: Record<string, unknown>[] };
  expect(list3.forks).toHaveLength(0);
  // Bare URL is now refused (401/403), while the /s/<key>/ invite link works anonymously!
  expect([401, 403]).toContain((await req(`${openOrigin}/`)).status);
  expect([401, 403]).toContain((await req(`${openOrigin}/_tendril/log/page`)).status);
  expect((await req(openRoom.page_url)).status).toBe(200);
  expect((await req(`${openRoom.page_url}_tendril/room-meta`)).status).toBe(200);

  // 2. Anonymous visitor creates a CLOSED (invite-only) transitory room directly.
  const closedRes = await req(`${parentOrigin}/_tendril/forks`, {
    method: 'POST',
    headers: { Origin: parentOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'anon-closed-room-2',
      name: 'Secret Lab',
      mode: 'closed',
      announce: false,
      keepParentWriters: false,
      transitory: true,
      visibility: 'closed',
      participantCap: 10,
    }),
  });
  expect(closedRes.status).toBe(201);
  const closedRoom = await closedRes.json() as { page_url: string; visibility: string };
  const closedOrigin = new URL(closedRoom.page_url).origin;
  expect(closedRoom.visibility).toBe('closed');
  // Never announced publicly, bare URL denied, invite URL admitted anonymously!
  const list4 = await (await req(`${parentOrigin}/_tendril/forks`)).json() as { forks: Record<string, unknown>[] };
  expect(list4.forks).toHaveLength(0);
  expect([401, 403]).toContain((await req(`${closedOrigin}/`)).status);
  expect([401, 403]).toContain((await req(`${closedOrigin}/_tendril/log/page`)).status);
  expect((await req(closedRoom.page_url)).status).toBe(200);
  expect((await req(`${closedRoom.page_url}_tendril/log/page`)).status).toBe(200);

  // Regression: opening the closed room's log with @anyone: reader (so /s/<key>/ invite visitors can sync)
  // must NOT overwrite open_readers to true in DO/D1 or expose the bare URL.
  const closedRoomFull = closedRoom as { id: string; page_url: string; visibility: string };
  const closedInviteHost = connectLogService(`${closedRoomFull.page_url}_tendril/log`, {
    fetch: (input, init) => req(typeof input === 'string' ? input : String(input), {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: closedOrigin },
    }),
  });
  await createLog(closedInviteHost, {
    creator: createLogIdentity(),
    grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
  });
  const afterOpen = await inDO(closedRoomFull.id, t => ({
    openReaders: t.db.get<boolean>('open_readers', false),
    visibility: t.db.get<string | null>('room_visibility', null),
  }));
  expect(afterOpen).toEqual({ openReaders: false, visibility: 'closed' });
  const d1Closed = await env.ACCOUNTS.prepare('SELECT open_readers FROM tendrils WHERE id = ?').bind(closedRoomFull.id).first<{ open_readers: number }>();
  expect(d1Closed?.open_readers).toBe(0);
  expect([401, 403]).toContain((await req(`${closedOrigin}/`)).status);
  expect([401, 403]).toContain((await req(`${closedOrigin}/_tendril/log/page`)).status);
  expect((await req(closedRoomFull.page_url)).status).toBe(200);
  expect((await req(`${closedRoomFull.page_url}_tendril/log/page`)).status).toBe(200);
});

it('enforces a soft simultaneous participant cap with rejoin grace and syncs live counts to the parent', async () => {
  const parent = await publishPublicDemoPage();
  const parentOrigin = new URL(parent.page_url).origin;

  const res = await req(`${parentOrigin}/_tendril/forks`, {
    method: 'POST',
    headers: { Origin: parentOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'cap-room-test-1',
      name: 'Cap Room',
      mode: 'closed',
      announce: true,
      keepParentWriters: false,
      transitory: true,
      visibility: 'open',
      participantCap: 2,
    }),
  });
  expect(res.status).toBe(201);
  const room = await res.json() as { id: string; page_url: string };
  const roomOrigin = new URL(room.page_url).origin;

  // Initialize room log with open reader access so anonymous signal peers are authorized.
  const creator = createLogIdentity();
  const host = connectLogService(`${roomOrigin}/_tendril/log`, {
    fetch: (input, init) => req(typeof input === 'string' ? input : String(input), {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: roomOrigin },
    }),
  });
  const genesis = await createLog(host, {
    creator,
    grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
  });

  const makeSignalAuth = (identity: ReturnType<typeof createLogIdentity>) =>
    encodeLogWire(signHostRequest({
      action: 'signal_poll',
      to: host.address,
      logId: genesis.logId,
      body: { ring: null, after: 0 },
      issuedAtMs: Date.now(),
      signer: identity,
    }));

  // Fake WebSocket harness inside the DO to exercise handleLogSignalMessage + closeLogSignalSocket directly.
  const id1 = createLogIdentity();
  const id2 = createLogIdentity();
  const id3 = createLogIdentity();
  const auth1 = makeSignalAuth(id1);
  const auth1Tab2 = makeSignalAuth(id1);
  const auth1Rejoin = makeSignalAuth(id1);
  const auth2 = makeSignalAuth(id2);
  const auth3Denied = makeSignalAuth(id3);
  const auth3Admitted = makeSignalAuth(id3);
  const authRaceA = makeSignalAuth(createLogIdentity());
  const authRaceB = makeSignalAuth(createLogIdentity());

  const outcome = await inDO(room.id, async t => {
    type FakeWs = WebSocket & { sent: Array<{ signals: Array<{ topic: string }> }>; readonly closed: { code: number; reason: string } | null };
    const openSockets: FakeWs[] = [];
    const origGet = t.ctx.getWebSockets.bind(t.ctx);
    const mutableCtx = t.ctx as { getWebSockets: typeof t.ctx.getWebSockets };
    mutableCtx.getWebSockets = () => openSockets.filter(s => s.readyState === WebSocket.READY_STATE_OPEN);
    const makeFakeWs = (): FakeWs => {
      let attachment: unknown = null;
      const sent: Array<{ signals: Array<{ topic: string }> }> = [];
      let closed: { code: number; reason: string } | null = null;
      let readyState = WebSocket.READY_STATE_OPEN;
      const ws = {
        get readyState() { return readyState; },
        serializeAttachment(v: unknown) { attachment = v; },
        deserializeAttachment() { return attachment; },
        send(msg: string) { sent.push(decodeLogWire(msg) as { signals: Array<{ topic: string }> }); },
        close(code: number, reason: string) {
          closed = { code, reason };
          readyState = 3;
        },
        sent,
        get closed() { return closed; },
      } as FakeWs;
      openSockets.push(ws);
      return ws;
    };
    try {
      // Peer 1 and Peer 2 connect (fills 2/2 cap).
      const ws1 = makeFakeWs();
      await handleLogSignalMessage(t, ws1, auth1);
      // Two new visitors join at the same moment for the one seat left: one is admitted, one is full
      const raceA = makeFakeWs();
      const raceB = makeFakeWs();
      await Promise.all([handleLogSignalMessage(t, raceA, authRaceA), handleLogSignalMessage(t, raceB, authRaceB)]);
      const raceClosed = [raceA.closed, raceB.closed];
      for (const ws of [raceA, raceB]) if (!ws.closed) closeLogSignalSocket(t, ws);
      const ws2 = makeFakeWs();
      await handleLogSignalMessage(t, ws2, auth2);

      // Peer 1 opening a second tab still counts as 1 participant and is admitted!
      const ws1Tab2 = makeFakeWs();
      await handleLogSignalMessage(t, ws1Tab2, auth1Tab2);
      const ws1Tab2ClosedBeforeClose = ws1Tab2.closed;

      // Peer 3 (new visitor) is refused with ROOM_FULL + close 4009!
      const ws3Denied = makeFakeWs();
      await handleLogSignalMessage(t, ws3Denied, auth3Denied);

      // Peer 1 closes both tabs → active count drops to 1 → Peer 3 joins (now 2/2: Peer 2 + Peer 3).
      closeLogSignalSocket(t, ws1);
      closeLogSignalSocket(t, ws1Tab2);
      const ws3Admitted = makeFakeWs();
      await handleLogSignalMessage(t, ws3Admitted, auth3Admitted);

      // Soft cap: Peer 1 returns within the 30-min grace window even though room is 2/2 → ADMITTED!
      const ws1Rejoin = makeFakeWs();
      await handleLogSignalMessage(t, ws1Rejoin, auth1Rejoin);

      // A notice pushed while the log's authority changes is checked again under the new
      // authority and still reaches the listeners it is for, instead of being dropped for all
      const ws2Before = ws2.sent.length;
      const pushing = pushSignal(t, genesis.logId, { from: 'service', to: null, seq: 0, topic: '$log', payload: { entries: [] }, sentAtMs: Date.now() } as never);
      noteAuthorityMark(t, 'mark-changed-during-push');
      await pushing;
      const pushedDuringChange = ws2.sent.slice(ws2Before);
      const ws2ClosedAfterPush = ws2.closed;

      return {
        pushedDuringChange,
        ws2ClosedAfterPush,
        raceClosed,
        ws1Tab2ClosedBeforeClose,
        ws3DeniedSent: ws3Denied.sent,
        ws3DeniedClosed: ws3Denied.closed,
        ws3AdmittedClosed: ws3Admitted.closed,
        ws1RejoinClosed: ws1Rejoin.closed,
      };
    } finally {
      mutableCtx.getWebSockets = origGet;
    }
  });

  expect(outcome.ws2ClosedAfterPush).toBeNull();
  expect(outcome.pushedDuringChange).toHaveLength(1);
  expect(outcome.pushedDuringChange[0]!.signals[0]).toMatchObject({ topic: '$log' });
  expect(outcome.raceClosed.filter(c => c === null)).toHaveLength(1);
  expect(outcome.raceClosed).toContainEqual({ code: 4009, reason: 'Room is full' });
  expect(outcome.ws1Tab2ClosedBeforeClose).toBeNull();
  expect(outcome.ws3DeniedClosed).toEqual({ code: 4009, reason: 'Room is full' });
  expect(outcome.ws3DeniedSent[0]).toMatchObject({ error: 'ROOM_FULL', participants: 2, cap: 2 });
  expect(outcome.ws3AdmittedClosed).toBeNull();
  expect(outcome.ws1RejoinClosed).toBeNull();
});

it('parallel anonymous room requests from one visitor cannot pass one remaining hourly slot', async () => {
  const parent = await publishPublicDemoPage();
  const parentOrigin = new URL(parent.page_url).origin;
  const visitor = '203.0.113.9';
  // 31 of the visitor's 32 hourly rooms are already in progress or made
  await inDO(parent.id, t => {
    for (let i = 0; i < 31; i++) t.db.set(`fork:seeded-${i}`, { accountId: `anon:${visitor}`, request: {}, createdAt: t.now(), applicationId: 'seed', handoff: {} });
  });
  const ask = (n: number) => req(`${parentOrigin}/_tendril/forks`, {
    method: 'POST',
    anonymous: true,
    headers: { Origin: parentOrigin, 'Content-Type': 'application/json', 'CF-Connecting-IP': visitor },
    body: JSON.stringify({ requestId: `race-room-${n}`, name: `Race ${n}`, mode: 'closed', announce: false, keepParentWriters: false, transitory: true, visibility: 'closed' }),
  });
  const answers = await Promise.all([ask(1), ask(2), ask(3)]);
  for (const answer of answers) await answer.body?.cancel();
  expect(answers.map(a => a.status).sort()).toEqual([201, 429, 429]);
  // Another visitor is unaffected
  const other = await req(`${parentOrigin}/_tendril/forks`, {
    method: 'POST',
    anonymous: true,
    headers: { Origin: parentOrigin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
    body: JSON.stringify({ requestId: 'other-visitor-room', name: 'Other', mode: 'closed', announce: false, keepParentWriters: false, transitory: true, visibility: 'closed' }),
  });
  expect(other.status).toBe(201);
  await other.body?.cancel();
});

it('a page its owner released is not a transitory room: no anonymous visitor opens its log as creator', async () => {
  const { isTransitoryRoom } = await import('../src/access');
  const h = await create();
  const seen = await inDO(h.id, t => {
    t.db.set('owner_account', null);
    t.db.del('unclaimed_since');
    t.db.set('lifetime', 'ephemeral');
    const room = isTransitoryRoom(t);
    // What release (agent.ts `POST release`) leaves on a page
    t.db.set('unclaimed_since', t.now());
    const released = isTransitoryRoom(t);
    t.db.del('unclaimed_since');
    t.db.set('owner_account', 'acct_someone');
    const owned = isTransitoryRoom(t);
    return { room, released, owned };
  });
  expect(seen).toEqual({ room: true, released: false, owned: false });
});

it('owner and trusted agent can purge all anonymous transitory child rooms on demand', async () => {
  const { newAgentId, newAgentToken } = await import('../src/ids');
  const { agentReq } = await import('./helpers');
  const parent = await publishPublicDemoPage();
  const parentOrigin = new URL(parent.page_url).origin;

  const createRoom = async (requestId: string, name: string, visibility: 'open' | 'closed') => {
    const res = await req(`${parentOrigin}/_tendril/forks`, {
      method: 'POST',
      anonymous: true,
      headers: { Origin: parentOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, name, mode: 'closed', announce: visibility === 'open', keepParentWriters: false, transitory: true, visibility }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<{ id: string }>();
  };

  const openRoom = await createRoom('purge-open-1', 'Open Room', 'open');
  const closedRoom = await createRoom('purge-closed-1', 'Closed Room', 'closed');

  // Anonymous visitor cannot purge the parent's transitory rooms.
  const anonPurge = await req(`${parentOrigin}/_tendril/transitory-rooms`, {
    method: 'DELETE',
    anonymous: true,
    headers: { Origin: parentOrigin },
  });
  expect(anonPurge.status).toBe(403);

  // Page owner purges both open and closed anonymous rooms via DELETE _tendril/transitory-rooms.
  const ownerPurge = await req(`${parentOrigin}/_tendril/transitory-rooms`, {
    method: 'DELETE',
    headers: { Origin: parentOrigin, ...ownerHeaders(parent.page_url) },
  });
  expect(ownerPurge.status, await ownerPurge.clone().text()).toBe(200);
  const purged = await ownerPurge.json<{ parentId: string; deleted: string[]; failed: string[] }>();
  expect(purged.parentId).toBe(parent.id);
  expect(purged.failed).toEqual([]);
  expect(purged.deleted.sort()).toEqual([openRoom.id, closedRoom.id].sort());

  // Both child rows are gone from D1 and removed from parent's announced forks list.
  const remaining = await env.ACCOUNTS.prepare(
    `SELECT id FROM tendrils WHERE owner_account IS NULL AND json_extract(summary_json, '$.parent_id') = ?`,
  ).bind(parent.id).all<{ id: string }>();
  expect(remaining.results).toEqual([]);
  const forksRes = await req(`${parentOrigin}/_tendril/forks`, { anonymous: true });
  const forks = await forksRes.json<{ forks: { id: string }[] }>();
  expect(forks.forks).toEqual([]);

  // Trusted delegated agent can also purge via POST /api/agent/actions page.purge_transitory_rooms.
  const thirdRoom = await createRoom('purge-agent-3', 'Agent Purged Room', 'open');
  const token = newAgentToken();
  const agentId = newAgentId();
  await env.ACCOUNTS.prepare(
    'INSERT INTO agents(id,account_id,handle,token_hash,public_key,wrap_key,delegation,created_at,claimed_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).bind(agentId, parent.account, 'purger-' + agentId.slice(-6), await sha256Hex(token), 'A'.repeat(2603), 'a'.repeat(2368), 'trusted', Date.now(), Date.now()).run();
  const actionRes = await agentReq(token, 'POST', '/api/agent/actions', {
    action: 'page.purge_transitory_rooms',
    params: { pageId: parent.id },
  });
  expect(actionRes.status, await actionRes.clone().text()).toBe(200);
  const actionBody = await actionRes.json<{ state: string; result: { deleted: string[]; failed: string[] } }>();
  expect(actionBody.state).toBe('completed');
  expect(actionBody.result.failed).toEqual([]);
  expect(actionBody.result.deleted).toEqual([thirdRoom.id]);
});

it('a deleted room leaves the list of its parent, whether it expired, its goodbye was lost, or a socket closed late', async () => {
  const { syncForkStatusToParent } = await import('../src/log-service');
  const parent = await publishPublicDemoPage();
  const parentOrigin = new URL(parent.page_url).origin;
  const createRoom = async (requestId: string) => {
    const res = await req(`${parentOrigin}/_tendril/forks`, {
      method: 'POST',
      anonymous: true,
      headers: { Origin: parentOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId, name: requestId, mode: 'closed', announce: true, keepParentWriters: false, transitory: true, visibility: 'open' }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ id: string }>()).id;
  };
  const listed = async () => (await (await req(`${parentOrigin}/_tendril/forks`, { anonymous: true })).json<{ forks: { id: string }[] }>()).forks.map(f => f.id);
  const [expired, late, lost] = [await createRoom('room-expired'), await createRoom('room-late-close'), await createRoom('room-lost-goodbye')];
  expect((await listed()).sort()).toEqual([expired, late, lost].sort());

  await advance(expired, 25 * 3_600_000);
  await runAlarm(expired);
  expect(await inDO(expired, t => t.exists())).toBe(false);
  expect((await listed()).sort()).toEqual([late, lost].sort());

  // A visitor's socket closes while the room is being deleted, and reports the visitors left
  await inDO(late, async t => {
    const files = t.env.FILES;
    t.env.FILES = new Proxy(files, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== 'list') return typeof value === 'function' ? value.bind(target) : value;
        return async (options: R2ListOptions) => {
          await syncForkStatusToParent(t, { participants: 0 });
          return target.list(options);
        };
      },
    });
    try { await t.destroy(); } finally { t.env.FILES = files; }
  });
  expect(await listed()).toEqual([lost]);

  // The room never told its parent: its expiry alone takes it off the list
  await advance(parent.id, 25 * 3_600_000);
  expect(await listed()).toEqual([]);
});
