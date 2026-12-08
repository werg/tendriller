import { testPeerId } from './helpers';
import { expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, QuickJsSandbox, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { PEER_DIRECTORY_LIMITS, PEER_RELAY_LIMITS, PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';
import { admittedDevices, ALLOWANCES, budgetCap, pagePool } from '../src/capacity';
import { create, inDO, ownerHeaders, req } from './helpers';

/**
 * A page whose owner opened its log and holds `count` admitted devices on it (its own device
 * included), plus keys of other accounts that do not count for the owner.
 */
async function pageWithDevices(count: number) {
  const h = await create();
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity({ accountId: h.account! });
  const genesis = await createLog(host, { creator: owner });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  const admitted: string[] = [owner.publicKeyHex];
  try {
    for (let i = 1; i < count; i++) {
      const device = createLogIdentity({ accountId: h.account! });
      await app.admitMember({ principalHex: device.publicKeyHex, role: 'writer', accountId: h.account! });
      admitted.push(device.publicKeyHex);
    }
    // Devices of another account
    for (let i = 0; i < 3; i++) await app.admitMember({ principalHex: createLogIdentity().publicKeyHex, role: 'reader', accountId: 'someone-else' });
  } finally { await app.close(); }
  return { h, admitted };
}

it('an account holds discovery presence and relay sessions in proportion to its admitted devices, with Retry-After on refusal', async () => {
  const devices = 12;
  const { h } = await pageWithDevices(devices);
  const sockets: WebSocket[] = [];
  const watch = (peerId: string) => req(`${h.page_url}_tendril/peers/discovery/watch?peerId=${testPeerId(peerId)}&instance=tab-aaaaaaaa`,
    { headers: { ...ownerHeaders(h.page_url), Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'tendriller.discovery.v1' } });
  const relay = (index: number) => req(`${h.page_url}_tendril/peers/relay?${new URLSearchParams({ channel: `scale-${index}`, peerId: testPeerId('scaling-left'), remotePeerId: testPeerId('scaling-right'), lane: 'reliable' })}`,
    { headers: { ...ownerHeaders(h.page_url), Upgrade: 'websocket', 'Sec-WebSocket-Protocol': PEER_RELAY_PROTOCOL } });
  try {
    expect(await inDO(h.id, t => admittedDevices(t, `account:${t.db.get('owner_account', '')}`))).toBe(devices);
    // The flat limit was 8 per account; the admitted devices add one presence each (stray keys add none).
    const allowance = PEER_DIRECTORY_LIMITS.peersPerPrincipal + PEER_DIRECTORY_LIMITS.peersPerDevice * devices;
    for (let i = 0; i < allowance; i++) {
      const response = await watch(`device-${i}`);
      expect(response.status, `presence ${i}`).toBe(101);
      response.webSocket!.accept(); sockets.push(response.webSocket!);
    }
    const refused = await watch('one-too-many');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);

    // Relay: past the old flat 8 per account and 16 per page, bounded by fan-out per device and participant.
    const pageCap = await inDO(h.id, t => pagePool(t, 'relay'));
    expect(pageCap).toBe(PEER_RELAY_LIMITS.sessions + PEER_RELAY_LIMITS.sessionsPerParticipant * allowance);
    for (let i = 0; i < 24; i++) {
      const response = await relay(i);
      expect(response.status, `relay ${i}`).toBe(101);
      response.webSocket!.accept(); sockets.push(response.webSocket!);
    }
  } finally { for (const socket of sockets) try { socket.close(); } catch {} }
});

it('unadmitted accounts and anonymous visitors stay at the base allowance however many devices the owner has', async () => {
  const { h } = await pageWithDevices(6);
  await inDO(h.id, async t => {
    const owner = `account:${t.db.get('owner_account', '')}`;
    expect(await budgetCap(t, owner, 'presence')).toBe(ALLOWANCES.presence.perBudget + 6 * ALLOWANCES.presence.perDevice);
    // Another account with no admitted devices, an unknown agent: the base allowance.
    for (const budget of ['account:stranger', 'agent:unknown']) {
      expect(await admittedDevices(t, budget)).toBe(0);
      expect(await budgetCap(t, budget, 'presence')).toBe(ALLOWANCES.presence.perBudget);
    }
    // The page's anonymous visitors: one public pool, never scaled by devices.
    expect(await admittedDevices(t, `public:${t.tid}`)).toBe(0);
    expect(await budgetCap(t, `public:${t.tid}`, 'relay')).toBe(ALLOWANCES.relay.publicPool);
    // No participants online: page pools are their base.
    expect(pagePool(t, 'relay')).toBe(ALLOWANCES.relay.page);
  });
});
