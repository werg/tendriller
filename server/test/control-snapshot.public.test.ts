import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, decodeRecord, genesisLogId, hexToBytes, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore, parseCasRef, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { readControlState } from '../src/control-replay';
import { archiveHistory } from '../src/history-archive';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;

async function syncWithHost(h: Handle, session: ApplicationSession, requestedCas?: Set<string>) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => {
      if (requestedCas) {
        expect(init.body).toBeInstanceOf(Uint8Array);
        for (const hash of decodeHttpSyncPayload(init.body as Uint8Array).casWant ?? []) requestedCas.add(hash);
      }
      return req(String(url), {
        ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
      });
    }) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

async function upload(h: Handle, bytes: Uint8Array) {
  const response = await req(`${h.page_url}_tendril/peers/control-snapshot`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bytes,
  });
  const body = await response.json() as any;
  return { status: response.status, body, code: body?.error?.code as string | undefined };
}

async function bootstrap(h: Handle) {
  const response = await req(`${h.page_url}_tendril/application?bootstrap=1`, { headers: { Origin: origin(h) } });
  expect(response.status).toBe(200);
  return (await response.json() as any).control as { publicOps: unknown[]; casNodes: { hash: string; bytes: string }[]; snapshot?: { bundle: { record: string }; opCount: number } };
}

/** A private page whose administrator (alice) admitted `members` devices, synced to the host; bob holds no membership. */
async function privatePage(members: number, snapshotTrust?: 'verify' | 'administrators') {
  const h = await create();
  const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const bobDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
  const created = await createPageGenesis({
    identity: aliceDev.identity,
    wrapKey: aliceDev.wrapKey.publicKey,
    hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey,
    accounts: metadata.admissionAccounts,
    privateLog: true,
    topics: { db: { module: 'chronolog/sql' } },
    ...(snapshotTrust ? { snapshotTrust } : {}),
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  const open = (device: typeof aliceDev, withKey = true) => createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes,
    ...(withKey ? { epochKeys: new Map([[0, created.epoch0Key!]]) } : {}), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  const alice = await open(aliceDev), bob = await open(bobDev);
  for (let i = 0; i < members; i++) {
    const m = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    await (await alice.admitMember({ publicKey: m.identity.publicKey, wrapKey: m.wrapKey.publicKey, pqWrapKey: m.pqWrapKey!.publicKey, reader: true, writer: false })).materialized();
    await m.close();
  }
  await syncWithHost(h, alice);
  const logId = bytesToHex(genesisLogId(created.genesisBytes));
  return { h, alice, bob, logId, open, created };
}

describe('control snapshot bundles on the blind host', () => {
  it('serves execution roots in a small bootstrap and lazily supplies suffix paths after a cold restart', async () => {
    const { h, alice, bob, logId, open } = await privatePage(17, 'administrators');
    try {
      const initial = await bootstrap(h);
      expect(initial.snapshot).toBeUndefined();
      const bundle = (await alice.exportControlSnapshot({ includeReachableCas: false }))!;
      const header = (await readSnapshotBundleHeader(bundle, logId))!;
      expect(header.scope).toBe('control');
      const executionRoot = await inDO(h.id, async t => parseCasRef((await (await import('../src/control-replay')).readControlState(t))!.control.executionState.public));

      // Refused: tampered, a non-member sealer, and a control bundle on the state route.
      const tampered = bundle.slice(); tampered[tampered.length - 1] ^= 1;
      expect((await upload(h, tampered)).code).toBe('invalid_snapshot');
      await bob.mergeFacts(await alice.exportPublicControlFacts().then(f => ({ ...f, encryptedEnvelopes: [], retentions: [] })));
      const foreign = await bob.exportControlSnapshot({ includeReachableCas: false });
      expect(foreign).not.toBeNull();
      expect(await upload(h, foreign!)).toMatchObject({ status: 403 });
      const stateRoute = await req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bundle,
      });
      expect(stateRoute.status).toBe(400);

      const stored = await upload(h, bundle);
      expect(stored, JSON.stringify(stored.body)).toMatchObject({ status: 201, body: { stored: true, opCount: header.ops.count } });
      const rootBootstrap = await bootstrap(h);
      expect(rootBootstrap.casNodes.some(node => node.hash === executionRoot), 'snapshot acceptance persists the verified execution root').toBe(true);
      const retainedNodes = await inDO(h.id, t => t.db.one<{ count: number }>('SELECT COUNT(*) AS count FROM control_cas')!.count);
      expect(retainedNodes).toBeGreaterThan(rootBootstrap.casNodes.length + 20);
      expect(rootBootstrap.casNodes).toHaveLength(initial.casNodes.length + 1);
      // The same coverage again (or fewer than STEP more ops) is stale.
      expect(await upload(h, bundle)).toMatchObject({ status: 200, body: { stored: false, reason: 'stale' } });

      // One newer control op: the bootstrap carries the bundle and only the ops it does not cover
      // (the covered ones left the page object for history segments); the device folds the newer one.
      const late = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      await (await alice.admitMember({ publicKey: late.identity.publicKey, wrapKey: late.wrapKey.publicKey, pqWrapKey: late.pqWrapKey!.publicKey, reader: true, writer: true })).materialized();
      await syncWithHost(h, alice);
      await inDO(h.id, async t => archiveHistory(t, (await readControlState(t))!));
      await inDO(h.id, t => { t.ctx.abort('Control snapshot cold restart'); }).catch(() => {});
      const control = await bootstrap(h);
      expect(control.snapshot?.opCount).toBe(header.ops.count);
      expect(control.publicOps).toHaveLength(1);
      expect(control.casNodes.some(node => node.hash === executionRoot), 'the served snapshot retains its execution root after the live root advances').toBe(true);
      expect(control.casNodes).toHaveLength(rootBootstrap.casNodes.length);

      // The device adopts the trusted base from its descriptor, then asks for
      // only the trie paths needed by the newer admission through ordinary sync.
      const fresh = await open(late, false);
      try {
        // The real browser installs the bootstrap's public CAS before adopting
        // its bundle; exact derivation and execution roots are resolved there.
        await fresh.mergeFacts({ publicOps: [], encryptedEnvelopes: [], casNodes: control.casNodes.map(node => ({
          hash: node.hash, bytes: hexToBytes(node.bytes), partition: 'public' as const,
        })), retentions: [], evidence: [] });
        expect(await fresh.importControlSnapshot(authorityRecordBytes(control.snapshot!.bundle, 8 * 1024 * 1024))).toBe(true);
        expect(fresh.status.controlSnapshot).toBe('trusted');
        expect(await fresh.exportControlSnapshot({ minOps: 0, includeReachableCas: false })).toBeNull();
        await fresh.mergeFacts({ publicOps: control.publicOps.map(r => authorityRecordBytes(r as never)), encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
        const requestedCas = new Set<string>();
        // Each ordinary sync bounds dependency traversal; later rounds continue
        // the same missing paths without downloading the rest of the graph.
        for (let round = 0; round < 4 && !fresh.isReader(late.identity.publicKey); round++) {
          await syncWithHost(h, fresh, requestedCas);
        }
        expect(requestedCas.size).toBeGreaterThan(0);
        expect(requestedCas.size).toBeLessThan(retainedNodes - rootBootstrap.casNodes.length);
        expect(fresh.isReader(late.identity.publicKey), JSON.stringify({ requested: requestedCas.size, missing: fresh.missingCasDependencies(), controlSnapshot: fresh.status.controlSnapshot })).toBe(true);
        expect(fresh.status.keyState).toBe('ready');
        expect(fresh.partitionRoots().public).toEqual(alice.partitionRoots().public);
        // The covered history comes from the archive's control segments. Receiving it does not turn
        // administrator trust into a locally verified checkpoint; only the explicit audit can do so.
        const headRes = await req(`${h.page_url}_tendril/history/head`, { headers: { Origin: origin(h) } });
        expect(headRes.status).toBe(200);
        const manifest = decodeRecord<{ segments: { hash: string; kind: string; covered?: boolean }[] }>(
          decodeHttpSyncPayload(new Uint8Array(await headRes.arrayBuffer())).meta!.manifest as Uint8Array);
        expect(manifest.segments.length).toBeGreaterThan(0);
        expect(manifest.segments.every(segment => segment.kind === 'control' && segment.covered === true)).toBe(true);
        for (const segment of manifest.segments) {
          const bytes = new Uint8Array(await (await req(`${h.page_url}_tendril/history/segment/${segment.hash}`, { headers: { Origin: origin(h) } })).arrayBuffer());
          await fresh.mergeFacts({ publicOps: decodeRecord<{ ops: Uint8Array[] }>(bytes).ops, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
        }
        expect(fresh.status.controlSnapshot).toBe('trusted');
        expect(await fresh.exportControlSnapshot({ minOps: 0, includeReachableCas: false })).toBeNull();
        expect(await fresh.auditSnapshot()).toBe('confirmed');
        expect(await fresh.exportControlSnapshot({ minOps: 0, includeReachableCas: false })).not.toBeNull();
      } finally { await fresh.close(); }
    } finally { await alice.close(); await bob.close(); }
  });

  it('refuses a bundle whose coverage is not the host\'s control log, or that is too small', async () => {
    const { h, alice } = await privatePage(17);
    try {
      const small = await privatePage(3);
      try {
        const tiny = (await small.alice.exportControlSnapshot({ includeReachableCas: false }))!;
        expect(await upload(small.h, tiny)).toMatchObject({ status: 200, body: { stored: false, reason: 'too_small' } });
      } finally { await small.alice.close(); await small.bob.close(); }

      const behind = (await alice.exportControlSnapshot({ includeReachableCas: false }))!;
      const m = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      await (await alice.admitMember({ publicKey: m.identity.publicKey, wrapKey: m.wrapKey.publicKey, reader: true })).materialized();
      await syncWithHost(h, alice);
      expect(await upload(h, behind)).toMatchObject({ status: 200, body: { stored: false, reason: 'coverage' } });

      expect((await bootstrap(h)).snapshot).toBeUndefined();
    } finally { await alice.close(); }
  });
});
