import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { encodeSnapshotBundle, openSnapshotBundle, snapshotCoverage } from '@chronolog/peer-session/testing';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { APP_SNAPSHOT_MIN_INTERVAL_MS, coldVisitBucket, recordColdVisit, servedSnapshotMeta, snapshotSyncMeta } from '../src/app-snapshot';
import type { ControlState } from '../src/control/state';
import { advance, create, inDO, req, type Handle } from './helpers';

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

async function upload(h: Handle, bytes: Uint8Array) {
  const response = await req(`${h.page_url}_tendril/peers/snapshot`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bytes,
  });
  const body = await response.json() as any;
  return { status: response.status, body, code: body?.error?.code as string | undefined };
}

const fetchStatus = async (h: Handle) => (await req(`${h.page_url}_tendril/peers/snapshot`, { headers: { Origin: origin(h) } })).status;

/** A private page whose creator is its administrator; every candidate requires independent replay. */
async function privatePage(attested = false) {
  const h = await create();
  const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
  const created = await createPageGenesis({
    identity: aliceDev.identity, wrapKey: aliceDev.wrapKey.publicKey,
    ...(attested ? { hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts } : { authority: { mode: 'multisig', signers: [aliceDev.identity.publicKey], threshold: 1 } }),
    privateLog: true, topics: { db: { module: 'chronolog/sql' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const alice = await createApplicationSession({
    device: aliceDev, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  return { h, alice, aliceDev, created };
}

let seq = 0;
async function author(session: ApplicationSession, n: number) {
  await (await session.command('migrate', { statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)'] }, { operationId: 'schema' })).materialized();
  for (let i = 0; i < n; i++) {
    const id = `n${seq++}`;
    await (await session.command('exec', { statements: [{ sql: 'INSERT INTO notes(id, body) VALUES (?, ?)', params: [id, id] }] }, { operationId: `note-${id}` })).materialized();
  }
}

describe('admin checkpoints on the blind host', () => {
  it('stores an administrator bundle, reports its frontier in sync replies, and refuses stale, early and uncovered replacements', async () => {
    const { h, alice } = await privatePage();
    try {
      expect((alice.topic('$admission') as any)?.snapshotTrust).toBeUndefined();
      await author(alice, 3);
      let synced = await syncWithHost(h, alice) as any;
      expect(synced.mailbox?.meta?.snapshotOps ?? synced.control?.meta?.snapshotOps).toBe(-1);
      const revisionBefore = (synced.mailbox?.meta ?? synced.control?.meta)?.mailboxRevision;
      const first = await upload(h, (await alice.exportMaterializedSnapshot())!);
      expect(first, JSON.stringify(first.body)).toMatchObject({ status: 201, body: { stored: true } });
      synced = await syncWithHost(h, alice) as any;
      const meta = synced.mailbox?.meta ?? synced.control?.meta;
      expect(meta.snapshotOps).toBe(first.body.opCount);
      // Storing a checkpoint pushes nothing: no revision moves, so no watcher runs a round for it.
      expect(typeof revisionBefore).toBe('string');
      expect(meta.mailboxRevision).toBe(revisionBefore);
      expect(meta.coldVisits).toBe(0);

      // Fewer than 16 more ops: stale.
      await author(alice, 3);
      await syncWithHost(h, alice);
      expect(await upload(h, (await alice.exportMaterializedSnapshot())!)).toMatchObject({ status: 200, body: { stored: false, reason: 'stale' } });
      // Enough ops but inside the rate window: rate, with the wait.
      await author(alice, 16);
      await syncWithHost(h, alice);
      const early = await upload(h, (await alice.exportMaterializedSnapshot())!);
      expect(early.body).toMatchObject({ stored: false, reason: 'rate' });
      expect(early.body.retryAfterMs).toBeGreaterThan(0);
      // Ops the host does not hold yet: coverage (before the rate check).
      await advance(h.id, APP_SNAPSHOT_MIN_INTERVAL_MS + 1000);
      await author(alice, 2);
      expect((await upload(h, (await alice.exportMaterializedSnapshot())!)).body).toMatchObject({ stored: false, reason: 'coverage' });
      await syncWithHost(h, alice);
      expect(await upload(h, (await alice.exportMaterializedSnapshot())!)).toMatchObject({ status: 201, body: { stored: true } });
      expect(await fetchStatus(h)).toBe(200);
    } finally { await alice.close(); }
  });

  it('paranoid mode disables optional hosted snapshot distribution, app or control', async () => {
    const { h, alice } = await privatePage(true);
    try {
      await author(alice, 2);
      await syncWithHost(h, alice);
      expect((await upload(h, (await alice.exportMaterializedSnapshot())!)).status).toBe(201);
      expect(await fetchStatus(h)).toBe(200);
      expect((await (await alice.submit({ visibility: 'public', updates: [{ topic: '$admission', input: { action: 'setMode', mode: 'paranoid' } }] })).materialized()).outcome).toBe('accepted');
      const synced = await syncWithHost(h, alice) as any;
      expect((synced.mailbox?.meta ?? synced.control?.meta).snapshotOps).toBe(-1);
      expect(await fetchStatus(h)).toBe(204);
      await author(alice, 20);
      await syncWithHost(h, alice);
      expect(await upload(h, (await alice.exportMaterializedSnapshot())!)).toMatchObject({ status: 403, code: 'snapshots_disabled' });
      const control = await alice.exportControlSnapshot({ minOps: 0 });
      if (control) {
        const res = await req(`${h.page_url}_tendril/peers/control-snapshot`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: control,
        });
        expect(res.status).toBe(403);
      }
    } finally { await alice.close(); }
  });

  it('checks current snapshot distribution policy after a slow upload body finishes', async () => {
    const { h, alice } = await privatePage(true);
    let finish!: () => void;
    let pending: Promise<Response> | undefined;
    try {
      await author(alice, 2);
      await syncWithHost(h, alice);
      const bundle = (await alice.exportMaterializedSnapshot())!;
      let reading!: () => void;
      const started = new Promise<void>(resolve => { reading = resolve; });
      const release = new Promise<void>(resolve => { finish = resolve; });
      const body = new ReadableStream<Uint8Array>({ async pull(controller) {
        reading();
        await release;
        controller.enqueue(bundle);
        controller.close();
      } }, { highWaterMark: 0 });
      pending = req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body,
      });
      await started;
      // Policy changes are not held up by the unfinished upload. Once it arrives, that upload
      // must use the newly committed policy, not the authority it had before reading the body.
      expect((await (await alice.submit({ visibility: 'public', updates: [{ topic: '$admission', input: { action: 'setMode', mode: 'paranoid' } }] })).materialized()).outcome).toBe('accepted');
      await syncWithHost(h, alice);
      finish();
      const response = await pending;
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'snapshots_disabled' } });
      expect(await inDO(h.id, t => t.db.get('latest_snapshot', null))).toBeNull();
    } finally { finish?.(); await pending?.catch(() => {}); await alice.close(); }
  });

  it('rejects invented private coverage and an envelope whose operation is not covered', async () => {
    const { h, alice, aliceDev, created } = await privatePage();
    try {
      await author(alice, 3);
      await syncWithHost(h, alice);
      const honest = (await alice.exportMaterializedSnapshot())!;
      const opened = (await openSnapshotBundle(honest, alice.logId, true, () => created.epoch0Key!))!;
      expect(opened).not.toBeNull();
      const forged = async (ops: readonly string[], envelopes: readonly string[]) => encodeSnapshotBundle({
        logId: alice.logId,
        cache: { ...opened.cache, frontierOpIds: ops, orderOpIds: [], outcomes: [] },
        casNodes: opened.casNodes, partitions: opened.header.partitions,
        envelopes: snapshotCoverage(envelopes), evidence: [], sealer: aliceDev.identity,
        encryption: { epoch: opened.header.epoch, key: created.epoch0Key! },
      });
      const fake = await forged([...opened.header.ops.ids, 'ab'.repeat(32)], []);
      expect(await readSnapshotBundleHeader(fake, alice.logId)).not.toBeNull();
      expect((await upload(h, fake)).body).toMatchObject({ stored: false, reason: 'coverage' });
      // A past compaction does not turn any future signed coverage claim into a valid receipt.
      await inDO(h.id, t => t.db.set('mailbox_compacted', true));
      expect((await upload(h, fake)).body).toMatchObject({ stored: false, reason: 'coverage' });
      const held = await inDO(h.id, t => t.db.all<{ digest: string; op_id: string }>('SELECT digest, op_id FROM mailbox_envelopes'));
      expect(held.length).toBeGreaterThan(1);
      const excluded = held[0];
      const misassociated = await forged(opened.header.ops.ids.filter(id => id !== excluded.op_id), [excluded.digest]);
      expect(await readSnapshotBundleHeader(misassociated, alice.logId)).not.toBeNull();
      expect((await upload(h, misassociated)).body).toMatchObject({ stored: false, reason: 'coverage' });
      expect((await upload(h, honest)).status).toBe(201);
    } finally { await alice.close(); }
  });

  it('retains exact checked receipts when covered mailbox envelopes are no longer stored', async () => {
    const { h, alice } = await privatePage();
    try {
      await author(alice, 3);
      await syncWithHost(h, alice);
      const first = await upload(h, (await alice.exportMaterializedSnapshot())!);
      expect(first.status).toBe(201);
      const evicted = await inDO(h.id, t => t.db.all<{ digest: string }>('SELECT digest FROM mailbox_envelopes').map(row => row.digest));
      await advance(h.id, APP_SNAPSHOT_MIN_INTERVAL_MS + 1);
      await author(alice, 16);
      await syncWithHost(h, alice);
      // Model bounded mailbox eviction after the first bundle's coverage was checked. The next
      // bundle can retain these exact known facts without accepting arbitrary missing facts.
      // Delete after sync so the client cannot refill the old rows before this assertion.
      await inDO(h.id, t => {
        for (const digest of evicted) t.db.run('DELETE FROM mailbox_envelopes WHERE digest = ?', digest);
      });
      const next = await upload(h, (await alice.exportMaterializedSnapshot())!);
      expect(next, JSON.stringify(next.body)).toMatchObject({ status: 201, body: { stored: true } });
      expect(next.body.opCount).toBeGreaterThan(first.body.opCount);
    } finally { await alice.close(); }
  });

  it('serves a candidate only while its sealer remains authorized to write', async () => {
    const h = await create();
    const sealer = 'ab'.repeat(1952);
    const stateWith = (administrators: string[], writers: string[] = []) => ({
      control: {
        // As `$admission` grants them: administrators write too.
        roster: { administrators, writers: [...writers, ...administrators], readers: [], publishers: administrators, expiresAtMs: {}, blockedAuthors: [], openWrite: false, admission: { mode: 'attested' }, members: [] },
        topics: { $admission: {} },
      },
    }) as unknown as ControlState;
    await inDO(h.id, t => {
      t.db.set('latest_snapshot', { hash: 'h', sealer, epoch: 0, stateRoot: 'r', historyDigest: 'd', opCount: 40, size: 1, uploadedAt: 1, admin: true });
      expect(servedSnapshotMeta(t, stateWith([sealer]))?.opCount).toBe(40);
      expect(snapshotSyncMeta(t, stateWith([sealer])).snapshotOps).toBe(40);
      // Removed (no longer an administrator): neither served nor reported, so writers replace it.
      expect(servedSnapshotMeta(t, stateWith([]))).toBeNull();
      expect(snapshotSyncMeta(t, stateWith([])).snapshotOps).toBe(-1);
      // Paranoid mode serves nothing even for a current administrator.
      const paranoid = stateWith([sealer]) as any;
      paranoid.control.roster.admission = { mode: 'paranoid' };
      expect(servedSnapshotMeta(t, paranoid)).toBeNull();
      // A writer's candidate remains distributable; every recipient must recompute it.
      expect(servedSnapshotMeta(t, stateWith([], [sealer]))?.opCount).toBe(40);
      expect(servedSnapshotMeta(t, stateWith([]))).toBeNull();
    });
  });

  it('counts cold visits in coarse buckets without identifiers and caps writes per hour', async () => {
    const h = await create();
    await inDO(h.id, t => {
      expect(coldVisitBucket(t)).toBe(0);
      recordColdVisit(t);
      expect(coldVisitBucket(t)).toBe(1);
      for (let i = 0; i < 5; i++) recordColdVisit(t);
      expect(coldVisitBucket(t)).toBe(2);
      for (let i = 0; i < 40; i++) recordColdVisit(t);
      // The hour saturates at 21 visits: still the 4–20+ range until another hour adds more.
      expect((t.db.get<{ counts: number[] }>('cold_visits', { counts: [] }).counts[0])).toBe(21);
      expect(coldVisitBucket(t)).toBe(3);
      t.skew += 25 * 3_600_000;
      expect(coldVisitBucket(t)).toBe(0);
    });
  });
});

describe('the account paranoid default on the host', () => {
  it('refuses a genesis that is not paranoid with paranoid_required, and accepts a paranoid one', async () => {
    for (const paranoid of [false, true]) {
      const h = await create();
      await env.ACCOUNTS.prepare('UPDATE accounts SET default_paranoid = 1 WHERE id = ?').bind(h.account).run();
      const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      const created = await createPageGenesis({
        identity: dev.identity, wrapKey: dev.wrapKey.publicKey,
        authority: { mode: 'multisig', signers: [dev.identity.publicKey], threshold: 1 }, privateLog: true, paranoid,
      } as any);
      const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
        body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
          casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
      });
      if (paranoid) expect(init.status, await init.clone().text()).toBe(200);
      else {
        expect(init.status).toBe(400);
        expect(((await init.json()) as any).error.code).toBe('paranoid_required');
      }
      const boot = await (await req(`${h.page_url}_tendril/application?bootstrap=1`, { headers: { Origin: origin(h) } })).json() as any;
      expect(boot.paranoidRequired).toBe(paranoid ? undefined : true);
    }
  });
});
