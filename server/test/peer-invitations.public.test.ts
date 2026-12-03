import { readSocketAttachment } from '../src/socket-state';
import { testPeerId, stub } from './helpers';
import { evictDurableObject } from 'cloudflare:test';
import { peerApi, peerApiJson, peerOwnerApi } from './peer-exchange';
import { expect, it } from 'vitest';
import { createPeerInvitationListener, PEER_INVITATION_LIMITS as LIMITS, PEER_INVITATION_PROTOCOL } from '../../contract/peers.mjs';
import { agentPrincipal, api, create, inDO, req } from './helpers';
import { createTestPage } from './public-fixture';
import { sendPeerInvitation } from '../src/peer-invitations';

// Every connection (tab) of a device has its own instance: docs/MULTI_TAB.md.
const TARGET = 'tab-aaaaaaaa', SOURCE = 'tab-bbbbbbbb';
const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_INVITATION_PROTOCOL };

it('accepts a late join through a hibernatable listener with no expiry timer or idle host requests', async () => {
  const page = await createTestPage({ application: { id: '0b4bafac142b1f628224036aeb8ef8ef2781259163d7f4ef6e8320527bde1116' } });
  const listener = createPeerInvitationListener(page.ownerInvitationSocket(testPeerId('existing-peer'), TARGET), testPeerId('existing-peer'), TARGET);
  try {
    await listener.ready;
    const idle = page.hostTraffic;
    await page.advance(10 * 60_000);
    expect(page.hostTraffic).toEqual(idle);
    const guest = await page.participant(), invitation = { peerId: testPeerId('existing-peer'), instance: TARGET, channel: 'late-channel', requesterPeerId: testPeerId('new-peer'), requesterInstance: SOURCE };
    expect((await guest.api('POST', 'peers/invite', invitation)).status).toBe(200);
    const reader = listener.invitations[Symbol.asyncIterator]();
    expect((await reader.next()).value).toEqual({ channel: 'late-channel', requesterPeerId: testPeerId('new-peer'), requesterInstance: SOURCE });
    expect((await guest.api('POST', 'peers/invite', invitation)).status).toBe(200);
    expect(listener.stats.receivedInvitations).toBe(1);
    expect(page.hostTraffic.httpRequests - idle.httpRequests).toBe(2);
    expect(page.hostTraffic.invitationUpgrades).toBe(1);
    expect(page.hostTraffic.rendezvousUpgrades).toBe(0);
    expect((await guest.api('POST', 'peers/invite', { ...invitation, command: { sql: 'not a host command' } })).status).toBe(400);
    listener.close(); expect((await reader.next()).done).toBe(true);
  } finally { listener.close(); }
});

it('bounds pending invitation work, coalesces exact retries and refuses an application-data frame', async () => {
  const h = await create({ application: { id: 'e13fc055bc3be9dffef39adc2d65236ae392e355b46a5b20b627e0c2c708800a' }, listener: false });
  const before = await inDO(h.id, async t => ({ alarm: await t.ctx.storage.getAlarm(), records: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='record_log_entries'"),
    application: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='application_changes'"), devices: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='devices'") }));
  const response = await api(h, 'GET', `peers/invitations?peerId=${testPeerId('target')}&instance=${TARGET}`, undefined, headers);
  expect(response.status).toBe(101);
  const socket = response.webSocket!, closed = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code)));
  socket.accept();
  const invite = async (index: number) => {
    const response = await peerApi(h, 'ephemeral/invite', { peerId: testPeerId('target'), instance: TARGET, channel: `join-${index}`, requesterPeerId: testPeerId('source'), requesterInstance: SOURCE });
    await response.arrayBuffer(); // Release the request before testing genuine object eviction.
    return response;
  };
  for (let i = 0; i < LIMITS.pending; i++) expect((await invite(i)).status).toBe(200);
  await inDO(h.id, t => {
    const ws = t.ctx.getWebSockets('peer-invitations')[0], retained = ws.deserializeAttachment();
    expect(new TextEncoder().encode(JSON.stringify(retained)).byteLength).toBeLessThan(2048);
    expect(retained.peerId).toBeUndefined(); expect(retained.pending).toBeUndefined();
    expect(readSocketAttachment<any>(t, ws)).toMatchObject({ peerId: testPeerId('target'),
      pending: Array.from({ length: LIMITS.pending }, (_, index) => expect.objectContaining({ channel: `join-${index}`, requesterPeerId: testPeerId('source') })) });
  });
  await evictDurableObject(stub(h.id));
  expect((await invite(LIMITS.pending)).status).toBe(429);
  expect((await invite(0)).status).toBe(200);
  socket.send(JSON.stringify({ t: 'received', channel: 'join-0', requesterPeerId: testPeerId('source'), requesterInstance: SOURCE }));
  await expect.poll(() => inDO(h.id, t => readSocketAttachment<any>(t, t.ctx.getWebSockets('peer-invitations')[0])!.pending.length), { timeout: 10_000 })
    .toBe(LIMITS.pending - 1);
  expect((await invite(LIMITS.pending)).status).toBe(200);
  expect(await inDO(h.id, async t => ({ alarm: await t.ctx.storage.getAlarm(), records: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='record_log_entries'"),
    application: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='application_changes'"), devices: t.db.one("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='devices'") }))).toEqual(before);
  socket.send(JSON.stringify({ t: 'command', program: 'application data' }));
  expect(await closed).toBe(1008);
  expect(await inDO(h.id, t => t.db.one("SELECT COUNT(*) AS n FROM meta WHERE k GLOB 'socket_state:*'"))).toEqual({ n: 0 });
});

it('authenticates native invitation listeners through private subprotocol headers and fences revoked recipients', async () => {
  const h = await create({ application: { id: '0f0657524ee8db10c0da9c20b3eaa55f0ee95486eddd6bb15675292c11974946' }, listener: false });
  expect((await req(`${h.api}/peers/invitations?peerId=${testPeerId('target')}&instance=${TARGET}`, { headers, anonymous: true })).status).toBe(401);
  const response = await req(`${h.api}/peers/invitations?peerId=${testPeerId('target')}&instance=${TARGET}`, { anonymous: true,
    headers: { ...headers, 'Sec-WebSocket-Protocol': `${PEER_INVITATION_PROTOCOL}, ${h.token}` } });
  expect(response.status).toBe(101);
  const socket = response.webSocket!, closed = new Promise<number>(resolve => socket.addEventListener('close', event => resolve(event.code)));
  socket.accept();
  await inDO(h.id, t => t.db.run('DELETE FROM agent_grants'));
  const attempted = await peerOwnerApi(h, 'ephemeral/invite', { peerId: testPeerId('target'), instance: TARGET, channel: 'after-revocation', requesterPeerId: testPeerId('owner'), requesterInstance: SOURCE });
  expect(attempted.status).toBe(404); expect(await closed).toBe(4003);
});

it('rechecks the sender after asynchronous recipient authorization before delivering an invitation', async () => {
  const h = await create({ application: { id: '02e6f58e00e0a74baa20e1ef12424acb40747cc17a3a94d036e0ca9d62da6b67' }, listener: false });
  const response = await req(`${h.page_url}_tendril/peers/invitations?peerId=${testPeerId('target')}&instance=${TARGET}`, { headers });
  const socket = response.webSocket!, listener = createPeerInvitationListener(socket, testPeerId('target'), TARGET); socket.accept(); await listener.ready;
  try {
    await inDO(h.id, async t => {
      const principal = agentPrincipal(t, h), original = t.env.ACCOUNTS;
      let changed = false;
      t.env.ACCOUNTS = { prepare(sql: string) {
        const statement = original.prepare(sql);
        if (!sql.includes('FROM accounts WHERE id')) return statement;
        return { bind(...args: unknown[]) { const bound = statement.bind(...args); return { async first() {
          const result = await bound.first(); changed = true; t.db.run('DELETE FROM agent_grants'); return result;
        } }; } };
      } } as D1Database;
      try {
        const url = new URL(`${h.api}/peers/invitations`), request = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peerId: testPeerId('target'), instance: TARGET, channel: 'revoked-during-check', requesterPeerId: testPeerId('source'), requesterInstance: SOURCE }) });
        await expect(sendPeerInvitation(t, principal, { peerId: testPeerId('target'), instance: TARGET, channel: 'revoked-during-check', requesterPeerId: testPeerId('source'), requesterInstance: SOURCE })).rejects.toMatchObject({ status: 403 }); expect(changed).toBe(true);
      } finally { t.env.ACCOUNTS = original; }
    });
    expect(listener.stats.receivedInvitations).toBe(0);
  } finally { listener.close(); }
});

it('limits invitation rate independently of consumed queue slots and resets only on a new request', async () => {
  const page = await createTestPage({ application: { id: 'a60604c22fb668458cf73b412976303903225f49e57f425145e72ff8cdba9d68' } });
  const listener = createPeerInvitationListener(page.ownerInvitationSocket(testPeerId('target'), TARGET), testPeerId('target'), TARGET);
  await listener.ready;
  const reader = listener.invitations[Symbol.asyncIterator]();
  const invite = (channel: string) => page.api('POST', 'peers/invite', { peerId: testPeerId('target'), instance: TARGET, channel, requesterPeerId: testPeerId('source'), requesterInstance: SOURCE });
  try {
    for (let i = 0; i < LIMITS.invitationsPerMinute; i++) {
      expect((await invite(`connection-${i}`)).status).toBe(200);
      expect((await reader.next()).value?.channel).toBe(`connection-${i}`);
    }
    expect((await invite('too-many')).status).toBe(429);
    const before = page.hostTraffic; await page.advance(60_000); expect(page.hostTraffic).toEqual(before);
    expect((await invite('next-window')).status).toBe(200);
    expect((await reader.next()).value?.channel).toBe('next-window');
  } finally { listener.close(); }
}, 20_000);

it('keeps two connections (tabs) of one device apart: both listen, an invitation reaches only its instance, a withdrawal leaves the other advertised', async () => {
  const page = await createTestPage({ application: { id: '3c1d8e2f5a7b4c6d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f' } });
  const peer = testPeerId('peer-a'), tabA = 'tab-aaaaaaaa', tabB = 'tab-bbbbbbbb', requester = 'tab-cccccccc';
  const advertisement = (instance: string) => ({ peerId: peer, instance, storageId: `store:${instance}`, routes: [{ kind: 'invitation', peerId: peer, instance }] });
  const watch = (instance: string) => {
    const socket = page.ownerDiscoverySocket(peer, instance), state = { closed: false };
    socket.addEventListener('close', () => { state.closed = true; });
    return { socket, state, ready: new Promise<void>((resolve, reject) => { socket.addEventListener('message', () => resolve(), { once: true }); socket.addEventListener('error', reject, { once: true }); }) };
  };
  const listenerA = createPeerInvitationListener(page.ownerInvitationSocket(peer, tabA), peer, tabA);
  const listenerB = createPeerInvitationListener(page.ownerInvitationSocket(peer, tabB), peer, tabB);
  const watchA = watch(tabA), watchB = watch(tabB);
  try {
    await Promise.all([listenerA.ready, listenerB.ready, watchA.ready, watchB.ready]);
    // Neither connection replaced the other.
    expect(watchA.state.closed).toBe(false); expect(watchB.state.closed).toBe(false);
    for (const instance of [tabA, tabB]) expect((await page.ownerApi('POST', 'peers/discovery', { action: 'advertise', advertisement: advertisement(instance) })).status).toBe(200);
    const listed = async () => ((await (await page.ownerApi('POST', 'peers/discovery', { action: 'read' })).json()) as { peers: { advertisement: { instance: string } }[] })
      .peers.map(row => row.advertisement.instance).sort();
    expect(await listed()).toEqual([tabA, tabB]);

    // An invitation to instance B reaches only B.
    const invitation = { channel: 'to-tab-b', requesterPeerId: testPeerId('source'), requesterInstance: requester };
    expect((await page.api('POST', 'peers/invite', { peerId: peer, instance: tabB, ...invitation })).status).toBe(200);
    expect((await listenerB.invitations[Symbol.asyncIterator]().next()).value).toEqual(invitation);
    expect(listenerB.stats.receivedInvitations).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(listenerA.stats.receivedInvitations).toBe(0);
    // An instance nobody listens at has no recipient.
    expect((await page.api('POST', 'peers/invite', { peerId: peer, instance: 'tab-dddddddd', ...invitation, channel: 'nobody' })).status).toBeGreaterThanOrEqual(400);
    expect(listenerA.stats.receivedInvitations).toBe(0);

    // Withdrawing A's advertisement leaves B's listed.
    expect((await page.ownerApi('POST', 'peers/discovery', { action: 'withdraw', peerId: peer, instance: tabA })).status).toBe(200);
    expect(await listed()).toEqual([tabB]);
    expect(watchB.state.closed).toBe(false);
  } finally { listenerA.close(); listenerB.close(); watchA.socket.close(); watchB.socket.close(); }
});
