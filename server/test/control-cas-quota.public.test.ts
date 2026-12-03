// Control CAS quota for large key groups (authority.ts `controlCasQuota`): a rotation of a group
// whose lockboxes exceed Chronolog's inline bound names a public-CAS lockbox set (`boxesRef`),
// and CAS grant boxes (`{ ref }`) replace inline grants in large groups. Both grow with members x
// rotations, so the host's retained-CAS quota grows with the accepted `$keys` state instead of
// refusing the set (which would leave the rotation's replay pending), within a hard ceiling.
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
import { synchronizeHost } from '../../session/host-sync.mjs';
import { CONTROL_CAS_LIMITS, controlCasQuota } from '../src/authority';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const hostFetch = (h: Handle) => ((url: string, init: RequestInit) => req(String(url), {
  ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
})) as typeof fetch;

async function privatePage() {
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
  const session = await createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  return { h, session };
}

const keysOf = (session: { topic(name: string): unknown }) =>
  (session.topic('$keys') as { groups: Record<string, { currentEpoch: number; epochs: Record<string, { boxesRef?: string; activeMembers?: string[] }> }> }).groups.default;

describe('control CAS quota', () => {
  it('earns an allowance per lockbox recipient and per CAS grant, within a hard ceiling', () => {
    const base = { nodes: CONTROL_CAS_LIMITS.nodes, totalBytes: CONTROL_CAS_LIMITS.totalBytes };
    const state = (keys: unknown, verifiedEvidence: unknown[] = []) => ({
      control: { topics: { $keys: keys }, admission: { verifiedEvidence } },
    }) as any;
    expect(controlCasQuota(state(null))).toEqual(base);
    const compact = [{ payload: { coverageRef: `cas:sha256-${'c'.repeat(64)}` } }];
    // A verified checkpoint earns room for its derivation and coverage graph, within the ceiling.
    expect(controlCasQuota(state(null, compact))).toEqual({
      nodes: Math.min(base.nodes + 4096, CONTROL_CAS_LIMITS.maxNodes),
      totalBytes: Math.min(base.totalBytes + 24 * 1024 * 1024, CONTROL_CAS_LIMITS.maxTotalBytes),
    });
    expect(controlCasQuota(state(null, [{ payload: { coverageRef: 'not-a-ref' } }]))).toEqual(base);
    const pk = (n: number) => n.toString(16).padStart(64, '0');
    const set = { boxesRef: `cas:sha256-${'a'.repeat(64)}`, activeMembers: Array.from({ length: 1000 }, (_, i) => pk(i)), boxes: {} };
    const grants = { boxes: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [pk(i), { ref: `cas:sha256-${pk(i + 1)}` }])) };
    const quota = controlCasQuota(state({ groups: { default: { epochs: { 0: grants, 1: set } } } }));
    expect(quota.nodes).toBe(base.nodes + CONTROL_CAS_LIMITS.lockboxSetNodes + 10);
    expect(quota.totalBytes).toBe(base.totalBytes + 1001 * CONTROL_CAS_LIMITS.lockboxBytes + 10 * CONTROL_CAS_LIMITS.lockboxBytes);
    // Whatever the state claims, the quota stays under the ceiling.
    const many = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [String(i), set]));
    const capped = controlCasQuota(state({ groups: { default: { epochs: many } } }));
    expect(capped).toEqual({ nodes: CONTROL_CAS_LIMITS.maxNodes, totalBytes: CONTROL_CAS_LIMITS.maxTotalBytes });
  });

  it('counts CAS grant boxes in every keyed-map form, including two levels beyond 128 buckets', () => {
    const base = { nodes: CONTROL_CAS_LIMITS.nodes, totalBytes: CONTROL_CAS_LIMITS.totalBytes };
    const state = (boxes: unknown) => ({
      control: { topics: { $keys: { groups: { default: { epochs: { 0: { boxes } } } } } }, admission: { verifiedEvidence: [] } },
    }) as any;
    // 300 keys spread over 256 distinct first bytes: more than 128 buckets, so Chronolog's
    // admission/groups write `boxes` as { [pk[0]]: { [pk[1]]: { [pk]: box } } }.
    const pks = Array.from({ length: 300 }, (_, i) => (i % 256).toString(16).padStart(2, '0') + i.toString(16).padStart(62, '0'));
    expect(new Set(pks.map(pk => pk.slice(0, 2))).size).toBeGreaterThan(128);
    const box = (pk: string) => ({ ref: `cas:sha256-${'f'.repeat(56)}${pk.slice(-8)}` });
    const flat = Object.fromEntries(pks.map(pk => [pk, box(pk)]));
    const bucketed: Record<string, Record<string, unknown>> = {};
    const twoLevel: Record<string, Record<string, Record<string, unknown>>> = {};
    for (const pk of pks) {
      (bucketed[pk.slice(0, 2)] ??= {})[pk] = box(pk);
      ((twoLevel[pk[0]!] ??= {})[pk[1]!] ??= {})[pk] = box(pk);
    }
    const expected = { nodes: base.nodes + 300, totalBytes: base.totalBytes + 300 * CONTROL_CAS_LIMITS.lockboxBytes };
    expect(controlCasQuota(state(flat))).toEqual(expected);
    expect(controlCasQuota(state(bucketed))).toEqual(expected);
    expect(controlCasQuota(state(twoLevel))).toEqual(expected);
  });

  it('keeps a rotation\'s CAS lockbox set when the base quota is full', async () => {
    const { h, session } = await privatePage();
    const peers = { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: hostFetch(h) } };
    const saved = { ...CONTROL_CAS_LIMITS };
    try {
      const members = [];
      for (let i = 0; i < 16; i++) {
        const identity = await createSigningIdentity(), wrap = await createWrapKeyPair();
        const member = { publicKey: identity.publicKey, wrapKey: wrap.publicKey, pqWrapKey: createPqWrapKeyPair().publicKey };
        const done = await (await session.admitMember({ ...member, reader: true, writer: true })).materialized();
        expect(`${done.outcome}:${done.rejectionCode ?? ''}`).toBe('accepted:');
        members.push(member);
      }
      await synchronizeHost(session, peers);
      // The base quota is exactly what the host holds now: only the allowance can admit more.
      await inDO(h.id, async t => {
        const held = t.db.one<{ n: number; bytes: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(bytes)), 0) AS bytes FROM control_cas')!;
        const limits = (await import('../src/authority')).CONTROL_CAS_LIMITS;
        limits.nodes = held.n; limits.totalBytes = held.bytes;
      });
      expect((await (await session.removeMember(members[0].publicKey, { rotateEpoch: true })).materialized()).outcome).toBe('accepted');
      const group = keysOf(session);
      const entry = group.epochs[String(group.currentEpoch)];
      expect(entry.boxesRef).toMatch(/^cas:sha256-[0-9a-f]{64}$/u);
      expect(entry.activeMembers?.length).toBe(16);
      await synchronizeHost(session, peers);
      const host = await inDO(h.id, async t => {
        const { readControlState } = await import('../src/control-replay');
        const state = (await readControlState(t))!;
        const root = entry.boxesRef!.slice('cas:sha256-'.length);
        return {
          root: Boolean(t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', root)),
          pending: state.control.pendingDependencies,
          epoch: (state.control.topics.$keys as any)?.groups?.default?.currentEpoch,
        };
      });
      expect(host).toEqual({ root: true, pending: [], epoch: group.currentEpoch });
    } finally {
      await inDO(h.id, async () => { Object.assign((await import('../src/authority')).CONTROL_CAS_LIMITS, saved); });
      await session.close();
    }
  }, 180_000);
});
