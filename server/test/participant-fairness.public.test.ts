import { readSocketAttachment } from '../src/socket-state';
import { testPeerId } from './helpers';
import { expect, it } from 'vitest';
import { api, create, grantAgent, inDO, joinAccountAgent, req, revokeGrant, ownerHeaders, type Handle } from './helpers';
import { peerApi, peerApiJson } from './peer-exchange';
import { PEER_DIRECTORY_LIMITS, PEER_INVITATION_LIMITS, PEER_INVITATION_PROTOCOL, PEER_RELAY_LIMITS, PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';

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

it('host metadata credentials cannot open discovery, invitation or relay participation', async () => {
  const handle = await create(), observer = await agent(handle, 'metadata-only', ['host:read']);
  expect((await peerApi(observer, 'discovery/read')).status).toBe(403);
  expect((await api(observer, 'GET', `peers/invitations?peerId=forbidden&instance=${INSTANCE}`, undefined,
    { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_INVITATION_PROTOCOL })).status).toBe(403);
  expect((await api(observer, 'GET', 'peers/bootstrap')).status).toBe(403);
  expect((await api(observer, 'GET', '')).status).toBe(200);
});
