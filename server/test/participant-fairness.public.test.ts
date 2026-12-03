import { readSocketAttachment } from '../src/socket-state';
import { testPeerId, testWrapKey } from './helpers';
import { expect, it } from 'vitest';
import { agentPrincipal, api, create, grantAgent, inDO, joinAccountAgent, req, revokeGrant, ownerHeaders, type Handle } from './helpers';
import { peerApi, peerApiJson, peerOwnerApi } from './peer-exchange';
import { PEER_DIRECTORY_LIMITS, PEER_INVITATION_LIMITS, PEER_INVITATION_PROTOCOL, PEER_RELAY_LIMITS, PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';
import { type PagePrincipal } from '../src/access';
import { handleCasMirror } from '../src/cas-mirror';
import { ALLOWANCES, RETRY_AFTER } from '../src/capacity';
import { bytesToHex, createLogGenesis, createSigningIdentity } from '@chronolog/peer-session';
import { encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';

async function agent(handle: Handle, name: string, scopes = ['host:read', 'participants:connect']): Promise<Handle> {
  return grantAgent(handle, await joinAccountAgent(handle, name), scopes);
}
const INSTANCE = 'tab-aaaaaaaa'; // one connection per peer here: docs/MULTI_TAB.md
const advertisement = (peerId: string) => ({ peerId: testPeerId(peerId), instance: INSTANCE, storageId: `store:${peerId}`, routes: [{ kind: 'rendezvous', channel: `join:${peerId}` }] });

it('account agents and the human owner share discovery capacity while revocation stays narrow', async () => {
  const handle = await create(), one = await agent(handle, 'one'), two = await agent(handle, 'two'), three = await agent(handle, 'three');
  const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'tendriller.discovery.v1' }, sockets: WebSocket[] = [];
  const watch = async (h: Handle, id: string) => {
    const response = await api(h, 'GET', 'peers/discovery/watch?peerId=' + testPeerId(id) + '&instance=' + INSTANCE, undefined, headers);
    if (response.status === 101) { response.webSocket!.accept(); sockets.push(response.webSocket!); }
    return response;
  };
  try {
    for (let i = 0; i < PEER_DIRECTORY_LIMITS.peersPerPrincipal; i++) {
      expect((await watch(i % 2 ? one : two, `shared-${i}`)).status).toBe(101);
      expect((await peerApi(i % 2 ? one : two, 'discovery/advertise', { advertisement: advertisement(`shared-${i}`) })).status).toBe(200);
    }
    expect((await watch(three, 'additional-token')).status).toBe(429);
    expect((await req(handle.page_url + `_tendril/peers/discovery/watch?peerId=${testPeerId('same-human')}&instance=` + INSTANCE,
      { headers: { ...ownerHeaders(handle.page_url), ...headers } })).status).toBe(429);
    expect((await peerApi(one, 'discovery/withdraw', { peerId: testPeerId('shared-0'), instance: INSTANCE })).status).toBe(409);
    expect((await revokeGrant(handle, one.agent.id)).ok).toBe(true);
    const remaining = (await peerApiJson(two, 'discovery/read')).peers;
    expect(remaining).toHaveLength(PEER_DIRECTORY_LIMITS.peersPerPrincipal / 2);
    expect(remaining.every((row: any) => Array.from({ length: PEER_DIRECTORY_LIMITS.peersPerPrincipal / 2 }, (_, index) => testPeerId(`shared-${2 * index}`)).includes(row.advertisement.peerId))).toBe(true);
    expect((await watch(three, 'new-after-revoke')).status).toBe(101);
    expect((await peerApi(three, 'discovery/advertise', { advertisement: advertisement('new-after-revoke') })).status).toBe(200);
  } finally { for (const socket of sockets) socket.close(); }
});

it('listener and relay quotas cannot be multiplied by additional account agents', async () => {
  const handle = await create(), one = await agent(handle, 'one'), two = await agent(handle, 'two'), three = await agent(handle, 'three');
  const sockets: WebSocket[] = [], invitationHeaders = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_INVITATION_PROTOCOL };
  const relayHeaders = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_RELAY_PROTOCOL };
  const relay = (index: number) => `peers/relay?${new URLSearchParams({ channel: `fair-${index}`, peerId: testPeerId('left'), remotePeerId: testPeerId('right'), lane: 'reliable' })}`;
  try {
    for (let i = 0; i < PEER_INVITATION_LIMITS.listenersPerPrincipal; i++) {
      const response = await api(i % 2 ? one : two, 'GET', `peers/invitations?peerId=${testPeerId(`listener-${i}`)}&instance=${INSTANCE}`, undefined, invitationHeaders);
      expect(response.status).toBe(101); response.webSocket!.accept(); sockets.push(response.webSocket!);
    }
    expect((await api(three, 'GET', `peers/invitations?peerId=${testPeerId('listener-overflow')}&instance=${INSTANCE}`, undefined, invitationHeaders)).status).toBe(429);
    for (let i = 0; i < PEER_RELAY_LIMITS.sessionsPerPrincipal; i++) {
      const response = await api(i % 2 ? one : two, 'GET', relay(i), undefined, relayHeaders);
      expect(response.status).toBe(101); response.webSocket!.accept(); sockets.push(response.webSocket!);
    }
    expect((await api(three, 'GET', relay(99), undefined, relayHeaders)).status).toBe(429);
    expect((await revokeGrant(handle, one.agent.id)).ok).toBe(true);
    const replacement = await api(three, 'GET', `peers/invitations?peerId=${testPeerId('after-revocation')}&instance=${INSTANCE}`, undefined, invitationHeaders);
    expect(replacement.status).toBe(101); replacement.webSocket!.accept(); sockets.push(replacement.webSocket!);
    const nextRelay = await api(three, 'GET', relay(100), undefined, relayHeaders);
    expect(nextRelay.status).toBe(101); nextRelay.webSocket!.accept(); sockets.push(nextRelay.webSocket!);
    const retained = await inDO(handle.id, t => t.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN)
      .map(ws => readSocketAttachment<any>(t, ws)).filter(row => ['peer-relay', 'peer-invitations'].includes(row?.kind)));
    expect(retained.some(row => row.principal.agentId === one.agent.id)).toBe(false);
    expect(retained.filter(row => row.principal.agentId === two.agent.id)).toHaveLength(8);
  } finally { for (const socket of sockets) try { socket.close(); } catch {} }
});

it('a saturated account holds only its per-principal share of sync slots; the refusal carries Retry-After', async () => {
  const handle = await create(), first = await agent(handle, 'first'), second = await agent(handle, 'second'), third = await agent(handle, 'third');
  const signer = await createSigningIdentity();
  const created = await createLogGenesis({ privateLog: true, creator: { publicKey: signer.publicKey, wrapKey: testWrapKey() } });
  const init = await req(`${handle.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(handle.page_url).origin },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes), casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  await inDO(handle.id, async t => {
    const a = agentPrincipal(t, first), b = agentPrincipal(t, second), c = agentPrincipal(t, third);
    const empty = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] });
    const complete: (() => void)[] = [];
    // A request whose body has not arrived holds the mutation lane; the ones queued behind it hold their slots.
    const held = () => new Request('https://sync.invalid/', { method: 'POST', body: new ReadableStream<Uint8Array>({ start(controller) {
      let done = false;
      complete.push(() => { if (done) return; done = true; controller.enqueue(empty.slice()); controller.close(); });
    } }) });
    const now = () => new Request('https://sync.invalid/', { method: 'POST', body: empty.slice() });
    // Two agents of one account fill that account's share of the slots between them.
    const pending = Array.from({ length: ALLOWANCES.sync.perBudget }, (_, i) => handleCasMirror(t, held(), 'sync/control', i % 2 ? a : b));
    try {
      const busy = await handleCasMirror(t, now(), 'sync/control', c);
      expect(busy.status).toBe(429);
      expect(busy.headers.get('Retry-After')).toBe(String(RETRY_AFTER.sync));
      expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('sync_busy');
      const account = crypto.randomUUID(), sessionHash = crypto.randomUUID(), link = await t.createLink('guest', 'independent account', null);
      await t.env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(account, Date.now(), account + '@example.test').run();
      t.db.run('INSERT INTO guest_accounts(account_id,link_id,approved,created_at) VALUES(?,?,1,?)', account, link.id, t.now());
      t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)', sessionHash, account, 'guest', t.now() + 86400_000);
      const guest: PagePrincipal = { kind: 'page', role: 'guest', name: account, accountId: account, linkId: link.id, sessionHash };
      // An independent account still gets a slot.
      const other = handleCasMirror(t, now(), 'sync/control', guest);
      for (const finish of complete) finish();
      expect((await other).status).toBe(200);
    } finally { for (const finish of complete) finish(); await Promise.allSettled(pending); }
    expect((await handleCasMirror(t, now(), 'sync/control', c)).status).toBe(200);
  });
});

it('host metadata credentials cannot open discovery, invitation or relay participation', async () => {
  const handle = await create(), observer = await agent(handle, 'metadata-only', ['host:read']);
  expect((await peerApi(observer, 'discovery/read')).status).toBe(403);
  expect((await api(observer, 'GET', `peers/invitations?peerId=forbidden&instance=${INSTANCE}`, undefined,
    { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_INVITATION_PROTOCOL })).status).toBe(403);
  expect((await api(observer, 'GET', 'peers/bootstrap')).status).toBe(403);
  expect((await api(observer, 'GET', '')).status).toBe(200);
});
