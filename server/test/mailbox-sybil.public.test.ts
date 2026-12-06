// Open-write pages share bounded hot storage across anonymous authors. Spilled operations remain
// retrievable in the archive: a member-signed history frontier controls late-operation inclusion,
// never authorizes deleting original computation evidence or trusting a serialized state.
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, decodeRecord, decodeSignedOperation, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { decodeDerivationNode, decodeOperationCore, derivationInput, MemoryBytesStore, parseCasRef } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPeersClient } from '../../contract/peers.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { closeHistoryOnce, resubmitExcluded } from '../../session/history-closing.mjs';
import { acquireHostSync } from '../../session/host-sync.mjs';
import { MAILBOX_SHARES } from '../src/capacity';
import { readControlState } from '../src/control/replay';
import type { ControlState } from '../src/control/state';
import { archiveHistory, beforeClosedFrontier, historyManifest } from '../src/history-archive';
import { hostAttestationKey } from '../src/host-attestation';
import { MAILBOX_LIMITS, storeMailboxOps } from '../src/mailbox';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const COUNTER = `export default { reduce(state, tx) { return { ok: true, state: (typeof state === 'number' ? state : 0) + 1, events: [] }; } };`;
const HOUR = 3_600_000;

async function syncWithHost(h: Handle, session: ApplicationSession, { anonymous = false } = {}) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => req(String(url), {
      ...init, anonymous, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
    })) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

/** Unlike raw Chronolog sync, the Tendriller link also retrieves archived originals. */
async function syncRetainedHistory(h: Handle, session: ApplicationSession, anonymous = false) {
  const base = `${h.page_url}_tendril`;
  const transport = ((url: string, init?: RequestInit) => req(String(url), {
    ...init, anonymous, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
  })) as typeof fetch;
  const peers = createPeersClient({ base, fetch: transport, request: async (path, options) => {
    const response = await transport(`${base}/${path}`, {
      method: options?.method ?? 'GET', signal: options?.signal,
      ...(options?.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
    });
    if (!response.ok) throw new Error(`Peer request ${path}: ${response.status}`);
    return response.json();
  } });
  const link = acquireHostSync(session, peers);
  try { await link.synchronize(); await link.synchronize(); } finally { link.release(); }
}

/** A public open-write page whose admin device signs the history-closing frontier. */
async function openWritePage() {
  const h = await create();
  const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: adminDev.identity, wrapKey: adminDev.wrapKey.publicKey, privateLog: false,
    authority: { mode: 'open', openRead: true, openWrite: true },
    admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: adminDev.identity.publicKey } }],
    imports: { 'app/counter': COUNTER },
    topics: { counter: { module: 'app/counter' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const open = async (device?: Awaited<ReturnType<typeof openApplicationDevice>>) => {
    const dev = device ?? await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    return { dev, session: await createApplicationSession({ device: dev, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm }) };
  };
  const admin = (await open(adminDev)).session;
  return { h, admin, adminIdentity: adminDev.identity, adminKey: adminDev.identity.publicKey, open };
}

const count = (session: ApplicationSession, authorTimestampMs?: bigint) =>
  session.submit({ visibility: 'public', updates: [{ topic: 'counter', input: {} }], ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }) })
    .then(sub => sub.materialized());

const authorOf = (bytes: Uint8Array) => bytesToHex(decodeOperationCore(decodeSignedOperation(bytes).coreBytes).author);

describe('history closing on open-write pages', () => {
  it('retains anonymous and member originals across a signed frontier; late ops are refused and explicitly resubmitted; cold devices independently converge', async () => {
    const { h, admin, adminIdentity, adminKey, open } = await openWritePage();
    const { dev: spamDev, session: spam } = await open();
    const spamKey = spamDev.identity.publicKey;
    const now = Date.now();
    try {
      // Member and anonymous ops stamped three hours ago, interleaved in segments of two.
      for (let i = 0; i < 3; i++) await count(admin, BigInt(now - 3 * HOUR + i));
      await syncWithHost(h, admin);
      await spam.mergeFacts(await admin.exportFacts());
      for (let i = 0; i < 5; i++) await count(spam, BigInt(now - 3 * HOUR + 10 + i));
      await syncWithHost(h, spam, { anonymous: true });
      await count(admin);
      await syncWithHost(h, admin);
      const archived = await inDO(h.id, async t => archiveHistory(t, (await readControlState(t))!, { segmentOps: 2, controlSegmentOps: 10_000 }));
      expect(archived).toBe(8);
      const before = await inDO(h.id, t => ({
        uploaders: t.db.all<{ uploader: string }>('SELECT DISTINCT uploader FROM mailbox_ops WHERE author = ?', spamKey).map(r => r.uploader),
        segments: t.db.all<{ segment: string }>('SELECT DISTINCT segment FROM mailbox_ops WHERE author = ?', spamKey).map(r => r.segment),
      }));
      expect(before.uploaders.every(u => u.startsWith('public-author:'))).toBe(true);

      // The admin device (the page's scheduled signer) closes history one hour behind now.
      const through = await closeHistoryOnce(admin, { now, lagMs: HOUR, cadenceMs: 1 });
      expect(through).toBe(BigInt(now - HOUR));
      await syncWithHost(h, admin);

      const closed = await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        await archiveHistory(t, state, { segmentOps: 2, controlSegmentOps: 10_000 });
        const objects: Uint8Array[] = [];
        for (const object of (await t.env.FILES.list({ prefix: `t/${t.tid}/history/` })).objects) {
          const body = await t.env.FILES.get(object.key);
          if (body) objects.push(new Uint8Array(await body.arrayBuffer()));
        }
        const opsInR2 = objects.flatMap(bytes => { try { return decodeRecord<{ ops?: Uint8Array[] }>(bytes).ops ?? []; } catch { return []; } });
        const evidence = t.db.all<{ raw: ArrayBuffer }>('SELECT raw FROM checkpoints').map(row => JSON.stringify(decodeRecord(new Uint8Array(row.raw)),
          (_k, v) => typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? bytesToHex(v) : v));
        const { manifest } = await historyManifest(t, (await readControlState(t))!);
        return {
          closedThroughMs: state.control.admission.closedThroughMs,
          spamRows: t.db.all<{ raw: ArrayBuffer; segment: string | null; spill: number }>('SELECT raw, segment, spill FROM mailbox_ops WHERE author = ?', spamKey),
          memberHeld: t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM mailbox_ops WHERE author = ? AND spill <> -1 AND (LENGTH(raw) > 0 OR segment IS NOT NULL)", adminKey)!.n,
          oldObjects: await Promise.all(before.segments.map(async s => (await t.env.FILES.head(`t/${t.tid}/history/${s}`)) !== null)),
          authorsInR2: opsInR2.map(authorOf),
          evidence, hostKey: hostAttestationKey(t.env), coverage: manifest.coverage.ops,
        };
      });
      expect(closed.closedThroughMs).toBe(BigInt(now - HOUR));
      // The frontier is signed by the member device, never by the host.
      expect(closed.evidence.some(e => e.includes(adminKey) && e.includes('coverageRef'))).toBe(true);
      if (closed.hostKey) expect(closed.evidence.some(e => e.includes(closed.hostKey!))).toBe(false);
      // Closing history never destroys original computation evidence, including anonymous authors.
      expect(closed.spamRows).toHaveLength(5);
      expect(closed.spamRows.every(row => row.spill !== -1 && (row.segment !== null || new Uint8Array(row.raw).byteLength > 0))).toBe(true);
      expect(closed.oldObjects.every(exists => exists)).toBe(true);
      expect(closed.authorsInR2.filter(author => author === spamKey)).toHaveLength(5);
      // Member ops are unaffected: all four still held, the three old ones still in R2.
      expect(closed.memberHeld).toBe(4);
      expect(closed.authorsInR2.filter(a => a === adminKey).length).toBeGreaterThanOrEqual(3);
      expect(closed.coverage).toMatchObject({ dropped: 0, closedThroughMs: String(now - HOUR) });

      // A late anonymous op stamped before the frontier is refused by the host...
      await count(spam, BigInt(now - 2 * HOUR));
      await syncWithHost(h, spam, { anonymous: true });
      const lateHeld = await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE author = ?', spamKey)!.n);
      expect(lateHeld).toBe(5);
      // ...excluded by its own client once it learns the frontier, and explicitly resubmitted as a new intent after it.
      await spam.mergeFacts(await admin.exportFacts());
      expect(spam.admission.status().excludedOpIds.size).toBe(1);
      const excluded = [...spam.admission.status().excludedOpIds][0]!;
      const resubmitted = await resubmitExcluded(spam, excluded);
      expect((await resubmitExcluded(spam, excluded)).id).toBe(resubmitted.id);
      await resubmitted.materialized();
      await syncWithHost(h, spam, { anonymous: true });
      expect(await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE author = ?', spamKey)!.n)).toBe(6);
      await syncWithHost(h, admin);
      expect(admin.topic('counter')).toBe(10);

      // A fresh device receives a candidate snapshot, then independently replays retained originals.
      const snapshot = (await admin.exportMaterializedSnapshot())!;
      const uploaded = await req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: snapshot,
      });
      expect(uploaded.status, await uploaded.clone().text()).toBeLessThan(300);
      const { session: fresh } = await open();
      try {
        const served = await req(`${h.page_url}_tendril/peers/snapshot`, { headers: { Origin: origin(h) } });
        expect(served.status).toBe(200);
        expect(await fresh.importMaterializedSnapshot(new Uint8Array(await served.arrayBuffer()))).toBe(true);
        await syncRetainedHistory(h, fresh, true);
        expect(fresh.topic('counter')).toBe(admin.topic('counter'));
      } finally { await fresh.close(); }

      // A fresh signer must recover every covered original before it can extend the checkpoint.
      // Prior signer assertions never become a state-only computation base.
      const resumedDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true, managedSigner: adminIdentity });
      const { session: resumed } = await open(resumedDevice);
      try {
        expect(await resumed.importMaterializedSnapshot(snapshot)).toBe(true);
        expect(resumed.status.snapshot).toBe('pending-verification');
        expect((await resumed.exportFacts()).publicOps).toHaveLength(0);
        await syncRetainedHistory(h, resumed);
        const first = resumed.admission.status();
        expect(first.includedOpIds.size).toBe(8);
        expect((await resumed.exportFactsById('public', [...first.includedOpIds])).publicOps).toHaveLength(first.includedOpIds.size);
        await resumed.settleProvisionalSnapshot();
        expect(resumed.status.snapshot).toBeUndefined();
        expect(resumed.topic('counter')).toBe(admin.topic('counter'));
        const timestamp = Date.now() + 1_000;
        expect((await count(resumed, BigInt(timestamp))).outcome).toBe('accepted');
        const next = await closeHistoryOnce(resumed, { now: timestamp + HOUR, lagMs: HOUR, cadenceMs: 1 });
        expect(next).toBe(BigInt(timestamp));
        expect(resumed.admission.status().includedOpIds.size).toBe(11);
        const payload = resumed.admission.status().latestCheckpoint!.payload as import('@chronolog/authority').AdmissionCheckpointPayload;
        expect(payload.coverageRef).toMatch(/^cas:sha256-/);
        const node = await resumed.cas.get(parseCasRef(payload.derivation.drvRef), 'public');
        const drv = decodeDerivationNode(node!.bytes);
        expect(derivationInput(drv, 'state')).toBeUndefined();
        expect(derivationInput(drv, 'base')).toBeUndefined();

        await syncRetainedHistory(h, resumed);
        const host = await inDO(h.id, async t => {
          const state = (await readControlState(t))!;
          return { closed: state.control.admission.closedThroughMs, included: [...state.control.admission.includedOpIds] };
        });
        expect(host.closed).toBe(next);
        expect(new Set(host.included)).toEqual(resumed.admission.status().includedOpIds);
      } finally { await resumed.close(); }
    } finally {
      await admin.close();
      await spam.close();
    }
  }, 120_000);

  it('hot storage: anonymous writes evict only inside the pooled share and spill to the archive; member ops are never evicted', async () => {
    const h = await create();
    const LOG = 'ab'.repeat(32);
    const state = {
      logId: LOG, genesis: { privateLog: false },
      control: { roster: { openWrite: true, writers: [], administrators: [], blockedAuthors: [] }, topics: {}, admissionSchedule: [], admission: { closedThroughMs: null, includedOpIds: new Set() } },
    } as unknown as ControlState;
    const hex = (n: number) => n.toString(16).padStart(64, '0');
    let next = 0;
    const op = (author: string, bytes: number) => ({ opId: hex(++next), author, authorTs: next, raw: new Uint8Array(bytes).fill(next % 251), logId: LOG });
    const size = 4096;
    const out = await inDO(h.id, t => {
      let result!: { members: number; refused: string[]; anonymousLive: number; spilled: number; perAuthorMax: number };
      t.transaction(() => {
        storeMailboxOps(t, state, Array.from({ length: 64 }, () => op('cd'.repeat(1952), size)), { uploader: 'account:member', owner: false });
        const refused: string[] = [];
        for (let k = 0; k < 400; k++) {
          refused.push(...storeMailboxOps(t, state, Array.from({ length: 40 }, () => op((10_000 + k).toString(16).padStart(3904, '0'), size)), { uploader: 'public:link', owner: false }).refused.map(r => r.reason));
        }
        const n = (where: string) => t.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM mailbox_ops WHERE ${where}`)!.n;
        result = {
          members: n("uploader = 'account:member' AND LENGTH(raw) > 0 AND spill = 0"),
          refused: [...new Set(refused)],
          anonymousLive: n("uploader LIKE 'public-author:%' AND LENGTH(raw) > 0 AND spill = 0"),
          spilled: n("uploader LIKE 'public-author:%' AND spill = 1"),
          perAuthorMax: t.db.one<{ n: number }>("SELECT MAX(c) AS n FROM (SELECT COUNT(*) AS c FROM mailbox_ops WHERE uploader LIKE 'public-author:%' AND LENGTH(raw) > 0 AND spill = 0 GROUP BY uploader)")!.n,
        };
      });
      return result;
    });
    // No anonymous op is refused for space: the pool evicts its own oldest rows to the archive.
    expect(out.refused).toEqual([]);
    expect(out.members).toBe(64);
    expect(out.anonymousLive).toBeLessThanOrEqual(Math.floor(MAILBOX_LIMITS.items * MAILBOX_SHARES.publicPool));
    expect(out.anonymousLive * size).toBeLessThanOrEqual(Math.floor(MAILBOX_LIMITS.totalBytes * MAILBOX_SHARES.publicPool));
    expect(out.spilled).toBeGreaterThan(0);
    expect(out.perAuthorMax).toBeLessThanOrEqual(Math.max(64, Math.floor(MAILBOX_LIMITS.items * MAILBOX_SHARES.publicAuthor)));
  }, 120_000);

  it('refuses an op before the closed frontier unless the checkpoint includes it', () => {
    const state = { control: { admission: { closedThroughMs: 1000n, includedOpIds: new Set(['in']) } } } as unknown as ControlState;
    expect(beforeClosedFrontier(state, 'late', 999)).toBe(true);
    expect(beforeClosedFrontier(state, 'late', 1000)).toBe(true);
    expect(beforeClosedFrontier(state, 'in', 999)).toBe(false);
    expect(beforeClosedFrontier(state, 'after', 1001)).toBe(false);
  });
});
