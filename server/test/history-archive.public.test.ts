import { MLDSA65_SIGNATURE_BYTES } from '@chronolog/authority';
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, decodeRecord, decodeSignedOperation, genesisLogId, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { decodeOperationCore, MemoryBytesStore, parseCasRef, readSnapshotBundleHeader, verifyClaim } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { acquireHostSync } from '../../session/host-sync.mjs';
import { readControlState, replayStoredControl } from '../src/control-replay';
import { archiveHistory, loadControlCasRows, loadControlOpRows, publicHistory, replayRefs, verifiedSealClaim, type HistoryManifest } from '../src/history-archive';
import { missingControlCas, storeSyncFacts } from '../src/sync-store';
import type { Tendril } from '../src/tendril';
import { create, inDO, req, sleep, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;

/** Counts ops; never stores their payloads (a large history stays cheap to replay). */
const COUNTER = `export default { reduce(state, tx) { return { ok: true, state: (typeof state === 'number' ? state : 0) + 1, events: [] }; } };`;

async function syncWithHost(h: Handle, session: ApplicationSession, { anonymous = false } = {}) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => req(String(url), {
      ...init, anonymous, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
    })) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

async function openPage() {
  const h = await create();
  const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: adminDev.identity, wrapKey: adminDev.wrapKey.publicKey, privateLog: false,
    authority: { mode: 'open', openRead: true, openWrite: true },
    imports: { 'app/counter': COUNTER },
    topics: { counter: { module: 'app/counter' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const session = async () => {
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const opened = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    return { device, session: opened };
  };
  const admin = await createApplicationSession({ device: adminDev, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  return { h, admin, adminDev, session };
}

const count = (session: ApplicationSession, value: string | number = 1) =>
  session.submit({ visibility: 'public', updates: [{ topic: 'counter', input: { value } }] }).then(sub => sub.materialized());

async function head(h: Handle, query = '', headers: Record<string, string> = {}) {
  const res = await req(`${h.page_url}_tendril/history/head${query}`, { headers: { Origin: origin(h), ...headers } });
  if (res.status !== 200) return { res, payload: null, manifest: null };
  const payload = decodeHttpSyncPayload(new Uint8Array(await res.arrayBuffer()));
  const manifest = decodeRecord<HistoryManifest>(payload.meta!.manifest as Uint8Array);
  return { res, payload, manifest };
}

const archive = (h: Handle, options: { segmentOps?: number; controlSegmentOps?: number } = {}) =>
  inDO(h.id, async t => archiveHistory(t, (await readControlState(t))!, { controlSegmentOps: 10_000, ...options }));

const authorOf = (bytes: Uint8Array) => bytesToHex(decodeOperationCore(decodeSignedOperation(bytes).coreBytes).author);

describe('history archive', () => {
  it('serves the head and listed segments; a block rewrites the segment without the author and deletes the old object', async () => {
    const { h, admin, session } = await openPage();
    const { device: spamDev, session: spam } = await session();
    try {
      await count(admin); await count(admin);
      await spam.mergeFacts(await admin.exportFacts());
      await count(spam);
      await syncWithHost(h, spam, { anonymous: true });
      await count(admin);
      await syncWithHost(h, admin);
      expect(await archive(h, { segmentOps: 2 })).toBe(4);
      const segments = await inDO(h.id, t => t.db.all<{ hash: string; count: number }>("SELECT hash, count FROM history_segments WHERE kind = 'ops' ORDER BY first_seq"));
      expect(segments.map(s => s.count)).toEqual([2, 2]);
      const spamKey = spamDev.identity.publicKey;
      const spamSegment = (await inDO(h.id, t => t.db.one<{ segment: string }>('SELECT segment FROM mailbox_ops WHERE author = ?', spamKey)))!.segment;
      expect(segments.map(s => s.hash)).toContain(spamSegment);

      const listed = await head(h);
      expect(listed.res.headers.get('Cache-Control')).toBe('public, max-age=2');
      expect(listed.manifest!.segments.filter(s => s.kind === 'ops').map(s => s.hash)).toEqual(segments.map(s => s.hash));
      expect(listed.payload!.push).toHaveLength(0);
      const served = await req(`${h.page_url}_tendril/history/segment/${spamSegment}`, { headers: { Origin: origin(h) } });
      expect(served.status).toBe(200);
      expect(served.headers.get('Cache-Control')).toBe('public, max-age=60');
      await served.arrayBuffer();
      // A hash the manifest does not list is never served, at the edge or by the page object.
      const unlisted = await req(`${h.page_url}_tendril/history/segment/${'ab'.repeat(32)}`, { headers: { Origin: origin(h) } });
      expect(unlisted.status).toBe(404);
      await unlisted.body?.cancel();

      const blocked = await admin.submit({ visibility: 'public',
        updates: [{ topic: '$admission', input: { action: 'blockAuthor', publicKey: spamKey, reason: 'spam' } }] });
      expect((await blocked.materialized()).outcome).toBe('accepted');
      await syncWithHost(h, admin);
      await archive(h);
      const after = await inDO(h.id, async t => {
        const rows = t.db.all<{ hash: string; count: number }>("SELECT hash, count FROM history_segments WHERE kind = 'ops' ORDER BY first_seq");
        const objects: Record<string, Uint8Array | null> = {};
        for (const hash of [spamSegment, ...rows.map(r => r.hash)]) {
          const object = await t.env.FILES.get(`t/${t.tid}/history/${hash}`);
          objects[hash] = object ? new Uint8Array(await object.arrayBuffer()) : null;
        }
        return { rows, objects };
      });
      expect(after.rows.map(r => r.hash)).not.toContain(spamSegment);
      expect(after.rows.map(r => r.count).sort()).toEqual([1, 2]);
      expect(after.objects[spamSegment]).toBeNull();
      for (const row of after.rows) {
        const record = decodeRecord<{ ops: Uint8Array[] }>(after.objects[row.hash]!);
        expect(record.ops.map(authorOf)).not.toContain(spamKey);
      }
      // Once the edge's 2 s head expires, the old hash is refused there too.
      await sleep(2_100);
      const gone = await req(`${h.page_url}_tendril/history/segment/${spamSegment}`, { headers: { Origin: origin(h) } });
      expect(gone.status).toBe(404);
      await gone.body?.cancel();
      const relisted = await head(h);
      expect(relisted.manifest!.segments.map(s => s.hash)).not.toContain(spamSegment);
    } finally {
      await admin.close();
      await spam.close();
    }
  });

  it('caches the head by path alone (no cursor in the key) and answers a matching ETag with 304', async () => {
    const { h, admin } = await openPage();
    try {
      await count(admin);
      await syncWithHost(h, admin);
      const first = await head(h);
      const etag = first.res.headers.get('ETag')!;
      expect(first.payload!.push.length).toBeGreaterThan(0);
      await count(admin);
      await syncWithHost(h, admin);
      // Another query string reaches the same edge entry: the head is the same for every reader.
      const cursorQuery = await head(h, '?sinceSeq=5&sinceControl=x');
      expect(cursorQuery.res.headers.get('ETag')).toBe(etag);
      const notModified = await req(`${h.page_url}_tendril/history/head`, { headers: { Origin: origin(h), 'If-None-Match': etag } });
      expect(notModified.status).toBe(304);
      await sleep(2_100);
      const fresh = await head(h);
      expect(fresh.res.headers.get('ETag')).not.toBe(etag);
      expect(fresh.payload!.push.length).toBe(first.payload!.push.length + 1);
    } finally { await admin.close(); }
  });

  it('never archives a row that was evicted while the segment was being written', async () => {
    const { h, admin } = await openPage();
    try {
      for (let i = 0; i < 4; i++) await count(admin);
      await syncWithHost(h, admin);
      const result = await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        const env = t.env;
        const files = env.FILES;
        // Quota eviction runs between the put and the record.
        const racing = new Proxy(files, { get(target, prop) {
          if (prop === 'put') return async (...args: Parameters<R2Bucket['put']>) => {
            const put = await target.put(...args);
            t.db.run("UPDATE mailbox_ops SET raw = X'' WHERE seq = (SELECT MIN(seq) FROM mailbox_ops WHERE LENGTH(raw) > 0)");
            return put;
          };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        Object.defineProperty(t, 'env', { value: { ...env, FILES: racing }, configurable: true, writable: true });
        try {
          const archived = await archiveHistory(t, state, { segmentOps: 4, controlSegmentOps: 10_000 });
          return {
            archived,
            segments: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM history_segments')!.n,
            marked: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE segment IS NOT NULL')!.n,
            objects: (await files.list({ prefix: `t/${t.tid}/history/` })).objects.length,
          };
        } finally {
          Object.defineProperty(t, 'env', { value: env, configurable: true, writable: true });
        }
      });
      expect(result).toEqual({ archived: 0, segments: 0, marked: 0, objects: 0 });
    } finally { await admin.close(); }
  });

  it('streams archived public history past one in-memory read, one segment at a time', async () => {
    const { h, admin } = await openPage();
    // The old single read (readPublicMailboxOps) refused past 16 MiB; streaming has no such bound.
    const OLD_SINGLE_READ_BYTES = 16 * 1024 * 1024;
    try {
      const big = 'x'.repeat(240_000);
      const opsNeeded = Math.ceil(OLD_SINGLE_READ_BYTES / 240_000) + 4;
      for (let i = 0; i < opsNeeded; i++) await count(admin, big);
      const ops = (await admin.exportFacts()).publicOps.filter(bytes => bytes.byteLength > 200_000);
      expect(ops).toHaveLength(opsNeeded);
      // Push in batches the live mailbox can hold, archiving between them.
      for (let i = 0; i < ops.length; i += 16) {
        const batch = ops.slice(i, i + 16);
        await inDO(h.id, async (t: Tendril) => {
          const stored = await storeSyncFacts(t, 'control', batch, [], { principal: null, writer: { uploader: 'host', owner: true } });
          expect(stored.refusedFacts).toEqual([]);
          await archiveHistory(t, stored.state, { segmentOps: 8, controlSegmentOps: 10_000 });
        });
      }
      const streamed = await inDO(h.id, async t => {
        let total = 0, bytes = 0;
        for await (const row of publicHistory(t, (await readControlState(t))!.logId)) { total++; bytes += row.raw.byteLength; }
        return { total, bytes, live: t.db.one<{ n: number }>('SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM mailbox_ops')!.n };
      });
      expect(streamed.total).toBe(opsNeeded);
      expect(streamed.bytes).toBeGreaterThan(OLD_SINGLE_READ_BYTES);
      expect(streamed.live).toBeLessThan(streamed.bytes);
    } finally { await admin.close(); }
  }, 120_000); // Writes past 16 MiB through the archive: ~14 s alone, longer under a loaded gate.

  it('serves the snapshot by hash only while the manifest names it, never as immutable', async () => {
    const { h, admin } = await openPage();
    try {
      for (let i = 0; i < 4; i++) await count(admin);
      await syncWithHost(h, admin);
      const bytes = (await admin.exportMaterializedSnapshot())!;
      const up = await req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bytes,
      });
      expect(up.status).toBe(201);
      const { hash } = await up.json() as { hash: string };
      await archive(h, { segmentOps: 2 });
      const { manifest } = await head(h);
      expect(manifest!.stateSnapshot?.outputRef).toBe(`cas:sha256-${hash}`);
      expect(manifest!.stateSnapshot?.drvRef).toBeNull();
      // Every archived op is covered by the snapshot: a viewer that adopted it skips both segments.
      expect(manifest!.stateSnapshot!.coversThroughSeq).toBeGreaterThanOrEqual(Math.max(...manifest!.segments.filter(s => s.kind === 'ops').map(s => s.lastSeq)));
      const byHash = await req(`${h.page_url}_tendril/peers/snapshot/${hash}`, { headers: { Origin: origin(h) } });
      expect(byHash.status).toBe(200);
      expect(byHash.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(new Uint8Array(await byHash.arrayBuffer())).toEqual(bytes);
      const other = await req(`${h.page_url}_tendril/peers/snapshot/${'cd'.repeat(32)}`, { headers: { Origin: origin(h) } });
      expect(other.status).toBe(404);
      await other.body?.cancel();
    } finally { await admin.close(); }
  });
});

describe('history archive: control tier', () => {
  async function privatePage() {
    const h = await create();
    const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
    const created = await createPageGenesis({
      identity: aliceDev.identity, wrapKey: aliceDev.wrapKey.publicKey,
      hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts,
      privateLog: true, topics: { db: { module: 'chronolog/sql' } }, snapshotTrust: 'administrators',
    } as any);
    const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
      body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
        casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
    });
    expect(init.status).toBe(200);
    const alice = await createApplicationSession({
      device: aliceDev, genesis: created.genesisBytes, casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
    });
    return { h, alice, aliceKey: aliceDev.identity.publicKey, logId: bytesToHex(genesisLogId(created.genesisBytes)), genesisBytes: created.genesisBytes };
  }
  const controlOp = (alice: ApplicationSession, i: number, authorTimestampMs?: bigint) => alice.submit({
    visibility: 'public',
    updates: [{ topic: '$admission', input: { action: 'setAntiSpam', antiSpam: { minIntervalMs: 100 + i, maxPayloadBytes: 4096 } } }],
    ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }),
  } as any);
  /** Control ops the replica pushed in one synchronization. */
  async function pushed(h: Handle, session: ApplicationSession): Promise<number> {
    let count = 0;
    const link = connectHttpSync(session, {
      baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
      fetch: ((url: string, init: RequestInit) => {
        if (String(url).endsWith('/sync/control') && init.body instanceof Uint8Array) count += decodeHttpSyncPayload(init.body).push.length;
        return req(String(url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) } });
      }) as typeof fetch,
    });
    try { await link.synchronize(); } finally { link.close(); }
    return count;
  }

  it('moves control ops a trusted control bundle covers out of the page object; boot, quotas, sync and a late earlier op stay correct', async () => {
    const { h, alice, aliceKey, logId, genesisBytes } = await privatePage();
    try {
      let last;
      for (let i = 0; i < 40; i++) last = await controlOp(alice, i);
      await last!.materialized();
      await pushed(h, alice);
      const before = await inDO(h.id, async t => ({
        held: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n,
        byAlice: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops WHERE author = ?', aliceKey)!.n,
        root: (await readControlState(t))!.control.stateRoot,
      }));
      const bundle = (await alice.exportControlSnapshot({ includeReachableCas: false }))!;
      expect((await readSnapshotBundleHeader(bundle, logId))!.ops.count).toBe(before.held);
      const upload = await req(`${h.page_url}_tendril/peers/control-snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bundle,
      });
      expect(upload.status, await upload.clone().text()).toBe(201);
      await archive(h);

      const after = await inDO(h.id, t => ({
        held: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n,
        hot: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops WHERE LENGTH(raw) > 0')!.n,
        segmented: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM history_control')!.n,
        byAlice: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops WHERE author = ?', aliceKey)!.n,
      }));
      // Every covered op's bytes left; its row (id, author: quota counts, sync, coverage) stays.
      expect(after).toEqual({ held: before.held, hot: 0, segmented: before.held, byAlice: before.byAlice });

      // A cold boot that trusts the bundle needs no history: the bundle and the (empty) tail.
      await inDO(h.id, t => { t.ctx.abort('cold restart'); }).catch(() => {});
      const boot = await (await req(`${h.page_url}_tendril/application?bootstrap=1`, { headers: { Origin: origin(h) } })).json() as any;
      expect(boot.control.snapshot.opCount).toBe(before.held);
      expect(boot.control.publicOps).toHaveLength(0);
      // Sync stays settled: the archived ids are still listed.
      expect(await pushed(h, alice)).toBe(0);
      // The manifest names the bundle and marks its segments covered.
      const listed = await head(h);
      expect(listed.manifest!.controlSnapshot?.bundle.opCount).toBe(before.held);
      // The sealer's signed control claim, when the bundle claims a derivation, rides along verified.
      const sealClaim = listed.manifest!.controlSnapshot!.claim;
      if (sealClaim) {
        expect(verifyClaim(sealClaim, 'control')).toBe(true);
        expect(sealClaim.payload.drvRef).toBe(listed.manifest!.controlSnapshot!.drvRef);
      }
      const control = listed.manifest!.segments.filter(s => s.kind === 'control');
      expect(control.reduce((sum, s) => sum + s.count, 0)).toBe(before.held);
      expect(control.every(s => s.covered === true)).toBe(true);

      // A late op stamped before everything is folded in author-time order: the archived history
      // comes back from its segments (the host never pins a frontier).
      await (await controlOp(alice, -1, 1_000n)).materialized();
      expect(await pushed(h, alice)).toBe(1);
      const late = await inDO(h.id, async t => {
        const kept = (await readControlState(t))!;
        const replayed = await replayStoredControl(t, genesisBytes);
        return { kept: kept.control.stateRoot, replayed: replayed.control.stateRoot, rows: (await loadControlOpRows(t)).length };
      });
      expect(late.kept).toBe(late.replayed);
      expect(late.rows).toBe(before.held + 1);
      expect(late.kept).not.toBe(before.root);
    } finally { await alice.close(); }
  }, 120_000);

  it('coverage names the replay derivation\'s operations and history refs when the host holds its drv node', async () => {
    const h = await create();
    const { ContentAddressedStore, putDerivationNode } = await import('@chronolog/peer-session/kernel');
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const put = async (text: string) => `cas:sha256-${await cas.put(new TextEncoder().encode(text), [], 'public')}`;
    const [fn, operations, history] = [await put('replay fn'), await put('delta ops'), await put('cumulative history')];
    const { hash, ref } = await putDerivationNode(cas, {
      format: 'chronolog-drv/v2', profile: 'chronolog-replay-v1', fn,
      inputs: [{ name: 'history', ref: history }, { name: 'operations', ref: operations }],
      params: {}, limits: { maxMemoryBytes: 1 << 20, maxFuel: 1_000 }, verifiable: true,
    });
    const encoded = (await cas.getRaw(hash, 'public'))!;
    const refs = await inDO(h.id, t => {
      const before = replayRefs(t, ref);
      t.db.run('INSERT INTO control_cas(hash, bytes) VALUES(?, ?)', hash, encoded.slice().buffer);
      return { before, after: replayRefs(t, ref), none: replayRefs(t, null), bad: replayRefs(t, 'cas:sha256-zz') };
    });
    expect(refs.before).toEqual({ operations: null, history: null });
    expect(refs.after).toEqual({ operations, history });
    expect(refs.none).toEqual({ operations: null, history: null });
    expect(refs.bad).toEqual({ operations: null, history: null });
  });

  it('accepts a seal claim only when it verifies, is the sealer\'s, and states the header\'s derivation', async () => {
    const { createSigningIdentity } = await import('@chronolog/peer-session');
    const { signClaim } = await import('@chronolog/peer-session/kernel');
    const sealer = await createSigningIdentity(), other = await createSigningIdentity();
    const derivation = { drvRef: `cas:sha256-${'aa'.repeat(32)}`, outputRef: `cas:sha256-${'bb'.repeat(32)}`, runtime: 'chronolog/replay/v1' };
    const claim = await signClaim({ kind: 'control', ...derivation }, sealer.publicKey, sealer.privateKey);
    const header = { scope: 'control' as const, sealer: sealer.publicKey, derivation, claim };
    expect(verifiedSealClaim(header)).toEqual(claim);
    expect(verifiedSealClaim({ ...header, derivation: null, claim: null })).toBeNull();
    const refused = (h: Parameters<typeof verifiedSealClaim>[0]) => { try { verifiedSealClaim(h); return null; } catch (e) { return (e as { code?: string }).code; } };
    expect(refused({ ...header, scope: 'state' })).toBe('invalid_snapshot');
    expect(refused({ ...header, claim: { ...claim, signature: '00'.repeat(MLDSA65_SIGNATURE_BYTES) } })).toBe('invalid_snapshot');
    expect(refused({ ...header, claim: await signClaim({ kind: 'control', ...derivation }, other.publicKey, other.privateKey) })).toBe('invalid_snapshot');
    expect(refused({ ...header, derivation: { ...derivation, drvRef: `cas:sha256-${'cc'.repeat(32)}` } })).toBe('invalid_snapshot');
    expect(refused({ ...header, claim: null })).toBe('invalid_snapshot');
  });

  it('a pruned lockbox set goes cold: it leaves the hot control CAS for a `cas` segment, and a replay from genesis still matches', async () => {
    const h = await create();
    const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
    const created = await createPageGenesis({
      identity: aliceDev.identity, wrapKey: aliceDev.wrapKey.publicKey,
      hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts,
      privateLog: true, snapshotTrust: 'administrators', topics: {},
    } as any);
    const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
      body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
        casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
    });
    expect(init.status).toBe(200);
    const alice = await createApplicationSession({ device: aliceDev, genesis: created.genesisBytes, casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    const member = async () => {
      const m = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      const op = await alice.admitMember({ publicKey: m.identity.publicKey, wrapKey: m.wrapKey.publicKey, reader: true, writer: false });
      await m.close();
      return op.materialized();
    };
    // As a page's device syncs: host-sync also answers the host's `casWant` (control CAS it lacks).
    const hostSync = async () => {
      const link = acquireHostSync(alice, { syncEndpoint: { baseUrl: `${h.page_url}_tendril`, fetch: ((url: string, init: RequestInit) => req(String(url), {
        ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
      })) as typeof fetch } });
      try { await link.synchronize(); await link.synchronize(); } finally { link.release(); }
    };
    const epochs = () => (alice.topic('$keys') as { groups: { default: { epochs: Record<string, { boxesRef?: string }> } } }).groups.default.epochs;
    try {
      // Enough PQ members that each rotation writes a CAS lockbox set; the second rotation prunes the first.
      for (let i = 0; i < 16; i++) expect((await member()).outcome).toBe('accepted');
      await (await alice.rotateEpoch()).operation.materialized();
      const oldSet = parseCasRef(epochs()['1']!.boxesRef!);
      await (await alice.rotateEpoch()).operation.materialized();
      expect(epochs()['1']!.boxesRef).toBeUndefined();
      const currentSet = parseCasRef(epochs()['2']!.boxesRef!);
      await hostSync();
      const hotBefore = await inDO(h.id, t => ({
        old: t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', oldSet) !== null,
        rows: t.db.all<{ hash: string; n: number }>('SELECT hash, LENGTH(bytes) AS n FROM control_cas'),
      }));
      expect(hotBefore.old).toBe(true);

      // The administrator's control bundle is served; it becomes the kept replica's replay base.
      const bundle = (await alice.exportControlSnapshot({ includeReachableCas: false }))!;
      const uploaded = await req(`${h.page_url}_tendril/peers/control-snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bundle,
      });
      expect(uploaded.status, await uploaded.clone().text()).toBeLessThan(300);
      const cold = await inDO(h.id, async t => {
        await archiveHistory(t, (await readControlState(t))!, { controlSegmentOps: 10_000 });
        const segment = t.db.one<{ segment: string }>('SELECT segment FROM history_cas WHERE hash = ?', oldSet);
        return {
          base: t.db.get<{ ref: string } | null>('control_replay_base', null),
          hotOld: t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', oldSet) !== null,
          hotCurrent: t.db.one('SELECT 1 AS x FROM control_cas WHERE hash = ?', currentSet) !== null,
          segment: segment ? t.db.one<{ kind: string }>('SELECT kind FROM history_segments WHERE hash = ?', segment.segment)?.kind : null,
          object: segment ? (await t.env.FILES.head(`t/${t.tid}/history/${segment.segment}`)) !== null : false,
          hot: new Set(t.db.all<{ hash: string }>('SELECT hash FROM control_cas').map(row => row.hash)),
          loaded: (await loadControlCasRows(t)).some(row => row.hash === oldSet),
        };
      });
      expect(cold.base?.ref).toMatch(/^cas:sha256-/);
      expect(cold).toMatchObject({ hotOld: false, hotCurrent: true, segment: 'cas', object: true, loaded: true });
      // The hot quota frees: what went cold (the pruned set among it) no longer counts.
      const freed = hotBefore.rows.filter(row => !cold.hot.has(row.hash));
      expect(freed.map(row => row.hash)).toContain(oldSet);
      expect(freed.reduce((sum, row) => sum + row.n, 0)).toBeGreaterThan(0);

      // A replay from genesis fetches the cold set back and matches the kept replica.
      const roots = await inDO(h.id, async t => {
        const kept = (await readControlState(t))!;
        const full = await replayStoredControl(t, kept.genesisBytes);
        return { kept: kept.control.publicPartition, full: full.control.publicPartition, pending: full.control.pendingDependencies };
      });
      expect(roots.pending).toEqual([]);
      expect(roots.full).toEqual(roots.kept);
      expect(roots.kept.stateRoot).toBe(alice.partitionRoots().public?.stateRoot);

      // A late earlier op (stamped before the base) is judged from genesis and accepted: a
      // writer-only admission (no lockboxes, valid at any time).
      const writer = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      const lateOp = await (await alice.admitMember({ publicKey: writer.identity.publicKey, reader: false, writer: true, authorTimestampMs: 1n })).materialized();
      await writer.close();
      expect(lateOp.outcome).toBe('accepted');
      await hostSync();
      const late = await inDO(h.id, async t => {
        const kept = (await readControlState(t))!;
        const full = await replayStoredControl(t, kept.genesisBytes);
        return { ops: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n, kept: kept.control.publicPartition, full: full.control.publicPartition };
      });
      expect(late.full).toEqual(late.kept);
      expect(late.kept.stateRoot).toBe(alice.partitionRoots().public?.stateRoot);
    } finally {
      await alice.close();
    }
  }, 300_000);

  it('asks clients only for control CAS the replay reports missing and the host holds neither hot nor cold', async () => {
    const h = await create();
    const hash = (n: number) => n.toString(16).padStart(64, '0');
    const state = { control: { pendingDependencies: [
      `cas/${hash(1)}`, `module/${hash(2)}`, `sqlite/${hash(3)}`, `history/${hash(4)}`, `op/${hash(5)}`, `stuck/op:${hash(6)}`,
      `cas/${hash(7)}`, `cas/${hash(8)}`, `cas:sha256-${hash(9)}`,
    ] } } as unknown as Parameters<typeof missingControlCas>[1];
    const wanted = await inDO(h.id, t => {
      t.db.run('INSERT INTO control_cas(hash, bytes) VALUES(?, ?)', hash(7), new Uint8Array([1]).buffer);
      t.db.run('INSERT INTO history_cas(hash, segment) VALUES(?, ?)', hash(8), hash(99));
      return missingControlCas(t, state);
    });
    expect(wanted).toEqual([hash(1), hash(2), hash(3)]);
  });
});

