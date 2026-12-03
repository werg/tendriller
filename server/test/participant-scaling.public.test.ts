import { testPeerId } from './helpers';
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { bytesToHex, connectHttpSync, createApplicationSession, openApplicationDevice, type ApplicationSession } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { PEER_DIRECTORY_LIMITS, PEER_RELAY_LIMITS, PEER_RELAY_PROTOCOL } from '../../contract/peers.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { admittedDevices, ALLOWANCES, budgetCap, pagePool } from '../src/capacity';
import { create, inDO, ownerHeaders, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;

async function syncWithHost(h: Handle, session: ApplicationSession) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => req(String(url), {
      ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
    })) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

/** A private page whose creator admitted `count` reader devices, recorded as devices of the owner account. */
async function pageWithDevices(count: number) {
  const h = await create();
  const creator = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
  const created = await createPageGenesis({
    identity: creator.identity, wrapKey: creator.wrapKey.publicKey, hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey,
    accounts: metadata.admissionAccounts, privateLog: true, topics: { db: { module: 'chronolog/sql' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  const admin = await createApplicationSession({ device: creator, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  const admitted: string[] = [];
  for (let i = 0; i < count; i++) {
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    await (await admin.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true })).materialized();
    admitted.push(device.identity.publicKey);
    await device.close();
  }
  await syncWithHost(h, admin);
  await admin.close();
  // Host-attested devices of the owner account, plus keys recorded for it that were never admitted.
  const stray = Array.from({ length: 5 }, (_, i) => String(i).padStart(2, '0').repeat(1952));
  await inDO(h.id, t => {
    const owner = t.db.get<string>('owner_account', '');
    for (const key of [...admitted, ...stray]) t.db.run('INSERT INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, ?)', key, owner, t.now());
  });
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
    expect(await budgetCap(t, `public:${t.tid}`, 'sync')).toBe(ALLOWANCES.sync.publicPool);
    // No participants online: page pools are their base.
    expect(pagePool(t, 'relay')).toBe(ALLOWANCES.relay.page);
  });
});
