// Public CAS that control ops name reaches a syncing device with them (host-sync.mjs
// `fetchNamedCas`, sync-store.ts `readCasNodes`): an admission's CAS grant node and a rotation's
// CAS lockbox set (a root linking one bucket per first public-key byte) arrive in the control round
// that delivers the ops, so the device's replay never stops on them. Before, each was found missing
// one replay at a time (a replay stops at the first) and the host answered `casWant` with the asked
// node alone: one host round trip and one rematerialization per grant and per bucket, so a large
// page's writers waited minutes on `pending: dependency`.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, createApplicationSession, createPqWrapKeyPair, createSigningIdentity, createWrapKeyPair, openApplicationDevice,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { hostRoundsStarted, synchronizeHost } from '../../session/host-sync.mjs';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const hostFetch = (h: Handle, counter?: { control: number }) => ((url: string, init: RequestInit) => {
  if (counter && /\/sync\/control$/u.test(String(url))) counter.control++;
  return req(String(url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) } });
}) as typeof fetch;

describe('control CAS delivery', () => {
  it('a device syncing CAS grants and a rotation over a CAS lockbox set gets every node in that round', async () => {
    const h = await create();
    const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts?: string[] };
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const created = await createPageGenesis({
      identity: device.identity, wrapKey: device.wrapKey.publicKey, pqWrapKey: device.pqWrapKey?.publicKey,
      hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts ?? [], privateLog: true, topics: { db: { module: 'chronolog/sql' } },
    } as any);
    const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
      body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
        casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
    });
    expect(init.status).toBe(200);
    const open = async (dev: Awaited<ReturnType<typeof openApplicationDevice>>, epochKeys?: Map<number, Uint8Array>) => createApplicationSession({
      device: dev, genesis: created.genesisBytes, casNodes: created.casNodes, ...(epochKeys ? { epochKeys } : {}),
      wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
    });
    const admin = await open(device, new Map([[0, created.epoch0Key!]]));
    const observer = await open(await openApplicationDevice({ store: new MemoryBytesStore(), create: true }));
    try {
      const adminPeers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h) } };
      const members = [];
      // Past 64 holders an admission grants through a CAS grant node its op names (`epochBoxesRef`).
      for (let i = 0; i < 80; i++) {
        const identity = await createSigningIdentity(), wrap = await createWrapKeyPair();
        const member = { publicKey: identity.publicKey, wrapKey: wrap.publicKey, pqWrapKey: createPqWrapKeyPair().publicKey };
        expect((await (await admin.admitMember({ ...member, reader: true, writer: true })).materialized()).outcome).toBe('accepted');
        members.push(member);
      }
      // Before the rotation the epoch's later holders are granted through CAS grant nodes. (The key
      // chain prunes a non-current epoch's boxes after the next linked rotation, so count them now.)
      const before = (admin.topic('$keys') as any).groups.default;
      const grants = Object.values(before.epochs[String(before.currentEpoch)].boxes as Record<string, Record<string, unknown>>)
        .flatMap(bucket => Object.values(bucket)).filter(box => typeof (box as { ref?: unknown })?.ref === 'string').length;
      expect(grants).toBeGreaterThan(8);
      expect((await (await admin.removeMember(members[0].publicKey, { rotateEpoch: true })).materialized()).outcome).toBe('accepted');
      const keys = (admin.topic('$keys') as any).groups.default;
      const entry = keys.epochs[String(keys.currentEpoch)];
      expect(entry.boxesRef).toMatch(/^cas:sha256-[0-9a-f]{64}$/u);
      await synchronizeHost(admin, adminPeers);
      // The set's root links one bucket per first public-key byte: far more than the 8 `casWant`
      // retries one link round allows when each replay finds one missing node.
      const buckets = await inDO(h.id, async t => {
        const { decodeCasNode } = await import('@chronolog/peer-session/kernel');
        const root = t.db.one<{ bytes: ArrayBuffer }>('SELECT bytes FROM control_cas WHERE hash = ?', entry.boxesRef.slice('cas:sha256-'.length));
        return root ? decodeCasNode(new Uint8Array(root.bytes)).links.length : 0;
      });
      expect(buckets).toBeGreaterThan(8);

      const counter = { control: 0 };
      const observerPeers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h, counter) } };
      const result = await synchronizeHost(observer, observerPeers);
      expect(result.control?.converged).toBe(true);
      expect(observer.status.pendingDependencies ?? []).toEqual([]);
      expect((observer.topic('$keys') as any).groups.default.currentEpoch).toBe(keys.currentEpoch);
      expect(observer.partitionRoots().public?.stateRoot).toBe(admin.partitionRoots().public?.stateRoot);
      expect(hostRoundsStarted(observer)).toBe(1);
      // The reconcile and one `casWant` batch, not one request per bucket.
      expect(counter.control).toBeLessThan(buckets);
    } finally {
      await observer.close();
      await admin.close();
    }
  }, 300_000);
});
