import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession,
  decodeRecord, openApplicationDevice, type ApplicationSession, type OperationAttestation,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload, encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { participantIdentity, type PagePrincipal } from '../src/access';
import { handleCasMirror } from '../src/cas-mirror';
import { ALLOWANCES, chargesOwner } from '../src/capacity';
import { sha256Hex } from '../src/ids';
import { readControlState } from '../src/control-replay';
import { storeSyncFacts } from '../src/sync-store';
import { archiveHistory, HISTORY_SEGMENT_FORMAT, historySegmentKey, publicHistory, type HistoryManifest } from '../src/history-archive';
import { admitPageTraffic } from '../src/traffic-budget';
import { advance, create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;

const NOTES_REDUCER = `export default {
  reduce(state, tx) {
    const next = { ...(state && typeof state === 'object' ? state : {}) };
    if (tx.payload && typeof tx.payload.key === 'string') next[tx.payload.key] = tx.payload.value;
    return { ok: true, state: next, events: [] };
  },
};`;

async function syncWithHost(h: Handle, session: ApplicationSession, headers: Record<string, string> = {}) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => req(String(url), {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h), ...headers },
    })) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

const hostAttestationPublicKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;

async function createPublicPage(options: {
  openRead?: boolean;
  openWrite?: boolean;
  passes?: Record<string, unknown>;
} = {}) {
  const h = await create();
  const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: adminDev.identity,
    wrapKey: adminDev.wrapKey.publicKey,
    privateLog: false,
    authority: {
      mode: 'open',
      openRead: options.openRead ?? true,
      openWrite: options.openWrite ?? false,
      ...(options.passes ? { passes: options.passes } : {}),
    },
    hostKey: hostAttestationPublicKey,
    imports: { 'app/notes': NOTES_REDUCER },
    topics: { notes: { module: 'app/notes' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }),
  });
  expect(init.status, await init.clone().text()).toBe(200);
  const admin = await createApplicationSession({
    device: adminDev,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    wasmModule: quickJsWasm,
    sqliteWasmModule: sqliteCasWasm,
  });
  return { h, admin, adminDev, created, hostAttestationKey: hostAttestationPublicKey };
}

describe('public tendril & large-group scaling', () => {
  it('isolates openPublic traffic budgets from owner ACCOUNT_RATE and allows >8 concurrent public sync readers', async () => {
    const { h, admin } = await createPublicPage({ openRead: true, openWrite: false });
    try {
      // 1. Traffic on the public budget charges no account (chargesOwner), only the page.
      let accountCalls = 0, pageCalls = 0;
      const fakeEnv = {
        PAGE_RATE: { limit: async () => { pageCalls++; return { success: true }; } },
        ACCOUNT_RATE: { limit: async () => { accountCalls++; return { success: false }; } },
      } as any;
      await admitPageTraffic(fakeEnv, 'tid-1', chargesOwner(`public:tid-1`) ? 'acct-owner' : null);
      expect(pageCalls).toBe(1);
      expect(accountCalls).toBe(0);

      // 2. Verify participantIdentity isolates openPublic principals to public:<linkId> and >8 concurrent slots succeed.
      await inDO(h.id, async t => {
        const ownerLink = t.db.one<{ id: string }>("SELECT id FROM links WHERE role='owner' LIMIT 1")!;
        const ownerAccount = t.db.get<string>('owner_account', 'acct');
        const ownerSessionHash = crypto.randomUUID();
        t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)', ownerSessionHash, ownerAccount, 'owner', t.now() + 86_400_000);
        const pubPrincipal: PagePrincipal = {
          kind: 'page', role: 'guest', name: 'open-public', accountId: null, linkId: ownerLink.id, sessionHash: null, openPublic: true,
        };
        const ownerPrincipal: PagePrincipal = {
          kind: 'page', role: 'owner', name: ownerAccount, accountId: ownerAccount, linkId: ownerLink.id, sessionHash: ownerSessionHash,
        };
        expect(participantIdentity(t, pubPrincipal)).toEqual({
          route: `public:${ownerLink.id}`,
          budget: `public:${t.tid}`,
          openPublic: true,
        });
        expect(participantIdentity(t, ownerPrincipal).budget).toBe(`account:${ownerAccount}`);

        const empty = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], push: [], want: [] });
        const complete: (() => void)[] = [];
        const held = () => new Request('https://sync.invalid/', {
          method: 'POST',
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              let done = false;
              complete.push(() => { if (done) return; done = true; controller.enqueue(empty.slice()); controller.close(); });
            },
          }),
        });
        // Hold 10 (> ALLOWANCES.sync.perBudget = 8) concurrent anonymous public viewers simultaneously.
        const count = ALLOWANCES.sync.perBudget + 2;
        const pending = Array.from({ length: count }, () => handleCasMirror(t, held(), 'sync/control', pubPrincipal));
        try {
          // Owner still gets its own sync request cleanly without colliding with public bucket.
          const ownerReq = new Request('https://sync.invalid/', { method: 'POST', body: empty.slice() });
          const ownerPromise = handleCasMirror(t, ownerReq, 'sync/control', ownerPrincipal);
          for (const finish of complete) finish();
          const responses = await Promise.all([...pending, ownerPromise]);
          expect(responses.every(r => r.status === 200)).toBe(true);
        } finally {
          for (const finish of complete) finish();
          await Promise.allSettled(pending);
        }
      });
    } finally {
      await admin.close();
    }
  });

  it('serves the public snapshot, archives public ops into history segments, and serves the short-TTL history head', async () => {
    const { h, admin, created } = await createPublicPage({ openRead: true, openWrite: false });
    try {
      // D1 mirrors open_readers=1 and private_log=0 so the edge Worker can bypass the DO for immutable objects.
      const row = await env.ACCOUNTS.prepare('SELECT open_readers, private_log FROM tendrils WHERE id = ?')
        .bind(h.id).first<{ open_readers: number; private_log: number }>();
      expect(row).toEqual({ open_readers: 1, private_log: 0 });

      const firstAuthorTime = Date.now() - 1_000;
      for (let i = 0; i < 6; i++) {
        const sub = await admin.submit({
          visibility: 'public',
          authorTimestampMs: BigInt(firstAuthorTime + i),
          updates: [{ topic: 'notes', input: { key: `k${i}`, value: `v${i}` } }],
        });
        expect((await sub.materialized()).outcome).toBe('accepted');
        if (i === 3) await syncWithHost(h, admin);
      }
      await syncWithHost(h, admin);

      // Upload a materialized snapshot and verify public cache headers + content-addressed hash route + chunked coverage.
      const snapBytes = (await admin.exportMaterializedSnapshot())!;
      expect(snapBytes).toBeInstanceOf(Uint8Array);
      const up = await req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) },
        body: snapBytes,
      });
      expect(up.status).toBe(201);
      const upBody = await up.json() as { stored: boolean; hash: string; opCount: number };
      expect(upBody.stored).toBe(true);
      expect(upBody.hash).toMatch(/^[0-9a-f]{64}$/);

      // Check chunked coverage in DO meta (latest_snapshot_ops:0).
      await inDO(h.id, t => {
        const chunk0 = t.db.get<string[] | null>('latest_snapshot_ops:0', null);
        expect(Array.isArray(chunk0)).toBe(true);
        expect(chunk0!.length).toBeGreaterThanOrEqual(6);
      });

      const snapLatest = await req(`${h.page_url}_tendril/peers/snapshot`, { headers: { Origin: origin(h) } });
      expect(snapLatest.status).toBe(200);
      expect(snapLatest.headers.get('Cache-Control')).toContain('public, max-age=5');

      const snapByHash = await req(`${h.page_url}_tendril/peers/snapshot/${upBody.hash}`, { headers: { Origin: origin(h) } });
      expect(snapByHash.status).toBe(200);
      expect(snapByHash.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(new Uint8Array(await snapByHash.arrayBuffer())).toEqual(snapBytes);

      // Archive the first 4 public mailbox_ops into one history segment: their rows stay (ids,
      // quotas) without bytes, and the segment is served by hash while the manifest lists it.
      const rolled = await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        const archived = await archiveHistory(t, state, { segmentOps: 4, controlSegmentOps: 10_000 });
        const segments = t.db.all<{ hash: string; count: number }>("SELECT hash, count FROM history_segments WHERE kind = 'ops'");
        const archivedRows = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE LENGTH(raw) = 0 AND segment IS NOT NULL')!.n;
        const live = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE LENGTH(raw) > 0')!.n;
        return { archived, segments, archivedRows, live };
      });
      expect(rolled.archived).toBe(4);
      expect(rolled.segments).toHaveLength(1);
      expect(rolled.archivedRows).toBe(4);
      expect(rolled.live).toBe(2);

      const segmentHash = rolled.segments[0]!.hash;
      const segmentRes = await req(`${h.page_url}_tendril/history/segment/${segmentHash}`, { headers: { Origin: origin(h) } });
      expect(segmentRes.status).toBe(200);
      expect(segmentRes.headers.get('Cache-Control')).toBe('public, max-age=60');
      const decodedSegment = decodeRecord(new Uint8Array(await segmentRes.arrayBuffer())) as { format: string; ops: Uint8Array[] };
      expect(decodedSegment.format).toBe(HISTORY_SEGMENT_FORMAT);
      expect(decodedSegment.ops).toHaveLength(4);

      // An active peer syncs: archived ids are listed but unavailable by sync (they live in
      // segments), so sync converges with the tail; the segments come from the archive.
      const freshDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      const fresh = await createApplicationSession({
        device: freshDevice, genesis: created.genesisBytes, casNodes: created.casNodes,
        wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
      });
      try {
        const synced = await syncWithHost(h, fresh);
        expect(synced.control?.converged).toBe(true);
        expect(synced.control?.unavailable?.length).toBe(4);
        await fresh.mergeFacts({ publicOps: decodedSegment.ops, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
        expect(fresh.topic('notes')).toEqual(admin.topic('notes'));
      } finally { await fresh.close(); }

      // The edge cached the head the snapshot request read (before the archive) for 2 s.
      await new Promise(resolve => setTimeout(resolve, 2_100));
      const headRes = await req(`${h.page_url}_tendril/history/head`, { headers: { Origin: origin(h) } });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('Cache-Control')).toBe('public, max-age=2');
      expect(headRes.headers.get('Content-Type')).toBe('application/vnd.chronolog.sync-v3+cbor');
      const head = decodeHttpSyncPayload(new Uint8Array(await headRes.arrayBuffer()));
      const manifest = decodeRecord(head.meta!.manifest as Uint8Array) as HistoryManifest;
      expect(manifest.stateSnapshot?.outputRef).toBe(`cas:sha256-${upBody.hash}`);
      expect(manifest.segments.filter(s => s.kind === 'ops').map(s => s.hash)).toEqual([segmentHash]);
      const controlTail = Number(head.meta!.controlTail);
      expect(head.push.length - controlTail).toBe(2);

      // Conditional ETag 304 on the head.
      const etag = headRes.headers.get('ETag')!;
      const head304 = await req(`${h.page_url}_tendril/history/head`, {
        headers: { Origin: origin(h), 'If-None-Match': etag },
      });
      expect(head304.status).toBe(304);

      await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        await t.env.FILES!.delete(historySegmentKey(h.id, segmentHash));
        const suffix: number[] = [];
        for await (const row of publicHistory(t, state.logId, { afterMs: firstAuthorTime + 3 })) suffix.push(row.author_ts);
        expect(suffix.sort((a, b) => a - b)).toEqual([firstAuthorTime + 4, firstAuthorTime + 5]);
        await expect(publicHistory(t, state.logId).next()).rejects.toMatchObject({ code: 'history_segment_unavailable' });
      });
    } finally {
      await admin.close();
    }
  });

  it('mints stateless capability attestations for signed-in users and accepts attested writes without growing $admission.members', async () => {
    const { h, admin, created } = await createPublicPage({
      openRead: true,
      openWrite: false,
      passes: { capabilities: ['writer'], maxAgeMs: 600_000 },
    });
    const visitorDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const visitor = await createApplicationSession({
      device: visitorDev,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      wasmModule: quickJsWasm,
      sqliteWasmModule: sqliteCasWasm,
    });
    try {
      const visitorAccount = crypto.randomUUID(), token = crypto.randomUUID(), now = Date.now();
      await env.ACCOUNTS.batch([
        env.ACCOUNTS.prepare('INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)').bind(visitorAccount, 'public@example.test', now),
        env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
          .bind(await sha256Hex(token), visitorAccount, now, now + 60_000),
      ]);
      const signIn = await req(`/auth/page?tendril=${h.id}&bare=1`, {
        headers: { Cookie: `__Host-tendriller=${token}` }, anonymous: true, redirect: 'manual',
      });
      expect(signIn.status).toBe(303);
      const redeemed = await req(signIn.headers.get('Location')!, { anonymous: true, redirect: 'manual' });
      expect(redeemed.status).toBe(303);
      const barePage = { ...h, page_url: redeemed.headers.get('Location')! };
      const cookie = redeemed.headers.get('Set-Cookie')!.split(';')[0]!;
      // A pass is the host-attestation record with `grant: 'pass'`, issued by enrollment.
      const capRes = await req(`${barePage.page_url}_tendril/peers/enrollment`, {
        method: 'POST',
        anonymous: true,
        headers: { 'Content-Type': 'application/json', Origin: origin(barePage), Cookie: cookie },
        body: JSON.stringify({ action: 'pass', publicKey: visitorDev.identity.publicKey }),
      });
      expect(capRes.status).toBe(200);
      const capJson = await capRes.json() as {
        attestation: OperationAttestation;
        capabilities: string[];
      };
      expect(capJson.capabilities).toEqual(['writer']);
      const attestation = capJson.attestation;
      expect(attestation.payload).toMatchObject({ grant: 'pass', capabilities: ['writer'] });
      // The pass names no account: the host keeps the issuing account to itself.
      expect(attestation.payload).not.toHaveProperty('accountId');

      // Visitor is NOT a writer and NOT in $admission.members, yet can author and sync an attested op cleanly!
      expect(visitor.isWriter(visitorDev.identity.publicKey)).toBe(false);
      expect(Object.keys((visitor.topic('$admission') as any)?.members ?? {})).not.toContain(visitorDev.identity.publicKey);
      const sub = await visitor.submit({
        visibility: 'public',
        updates: [{ topic: 'notes', input: { key: 'guest-msg', value: 'hello-stateless' } }],
        attestation,
      });
      expect((await sub.materialized()).outcome).toBe('accepted');

      await syncWithHost(barePage, visitor, { Cookie: cookie });
      await syncWithHost(h, admin);
      expect((admin.topic('notes') as any)?.['guest-msg']).toBe('hello-stateless');
      // $admission.members stays empty (no visitor bloat!).
      expect(Object.keys((admin.topic('$admission') as any)?.members ?? {})).not.toContain(visitorDev.identity.publicKey);

      // The kernel judges a pass at the author-chosen time only; the host also judges arrival.
      // Relayed by any participant (here the host's own participant), an op arriving after expiry
      // (plus skew) is not stored though it is dated inside the window, and neither is one whose
      // account has been suspended since.
      const relay = async () => {
        const facts = await visitor.exportFacts();
        return inDO(h.id, async t => {
          const result = await storeSyncFacts(t, 'control', facts.publicOps, [], { principal: null, writer: { uploader: 'host', owner: false } });
          return { refused: result.refusedFacts.map(r => r.reason), stored: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops')!.n };
        });
      };
      const before = (await relay()).stored;
      await (await visitor.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'late', value: 'x' } }], attestation })).materialized();
      await advance(h.id, 600_000 + 5 * 60_000 + 1_000);
      expect(await relay()).toEqual({ refused: ['auth'], stored: before });
      await advance(h.id, -(600_000 + 5 * 60_000 + 1_000));
      expect((await relay()).stored).toBe(before + 1);

      await (await visitor.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key: 'suspended', value: 'x' } }], attestation })).materialized();
      await env.ACCOUNTS.prepare('UPDATE accounts SET suspended_at = ? WHERE id = ?').bind(Date.now(), visitorAccount).run();
      expect(await relay()).toEqual({ refused: ['auth'], stored: before + 1 });
    } finally {
      await visitor.close();
      await admin.close();
    }
  });
});
