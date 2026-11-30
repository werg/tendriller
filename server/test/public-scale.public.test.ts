import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession,
  decodeRecord, openApplicationDevice, type ApplicationSession, type OperationAttestation,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { validatePeerDirectory } from '../../contract/discovery.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { participantIdentity, type PagePrincipal } from '../src/access';
import { handleCasMirror, SYNC_LIMITS } from '../src/cas-mirror';
import { sha256Hex } from '../src/ids';
import { compactStoredControlOps, readControlState, replayStoredControl } from '../src/control-replay';
import { listPublicPacks, maybeRollupPublicPacks, PUBLIC_PACK_FORMAT, readPublicMailboxOps } from '../src/public-packs';
import { admitPageTraffic } from '../src/traffic-budget';
import { agentPrincipal, api, create, grantAgent, inDO, joinAccountAgent, ownerHeaders, req, type Handle } from './helpers';
import { peerApi, peerApiJson } from './peer-exchange';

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
  capabilityPolicy?: Record<string, unknown>;
} = {}) {
  const h = await create();
  const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const capPolicy = options.capabilityPolicy
    ? { ...options.capabilityPolicy, issuerKey: options.capabilityPolicy.issuerKey ?? hostAttestationPublicKey }
    : undefined;
  const created = await createPageGenesis({
    identity: adminDev.identity,
    wrapKey: adminDev.wrapKey.publicKey,
    privateLog: false,
    authority: {
      mode: 'open',
      openRead: options.openRead ?? true,
      openWrite: options.openWrite ?? false,
      ...(capPolicy ? { capabilityPolicy: capPolicy } : {}),
    },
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
      // 1. Verify admitPageTraffic({ chargeAccount: false }) does not call ACCOUNT_RATE.
      let accountCalls = 0, pageCalls = 0;
      const fakeEnv = {
        PAGE_RATE: { limit: async () => { pageCalls++; return { success: true }; } },
        ACCOUNT_RATE: { limit: async () => { accountCalls++; return { success: false }; } },
      } as any;
      await admitPageTraffic(fakeEnv, 'tid-1', 'acct-owner', undefined, { chargeAccount: false });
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
        // Hold 10 (> SYNC_LIMITS.perPrincipal = 8) concurrent anonymous public viewers simultaneously.
        const count = SYNC_LIMITS.perPrincipal + 2;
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

  it('serves immutable public snapshots, rolls up R2 public fact packs, and serves short-TTL public feed', async () => {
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
      expect(snapByHash.headers.get('Cache-Control')).toContain('public, max-age=31536000, immutable');
      expect(new Uint8Array(await snapByHash.arrayBuffer())).toEqual(snapBytes);

      // Roll up the first 4 public mailbox_ops into an immutable R2 pack and verify tombstoning + pack serving + feed.
      const rolled = await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        const packed = await maybeRollupPublicPacks(t, state, { packSize: 4 });
        const packs = listPublicPacks(t);
        const tombstoned = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE LENGTH(raw) = 0')!.n;
        const live = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE LENGTH(raw) > 0')!.n;
        return { packed, packs, tombstoned, live };
      });
      expect(rolled.packed).toBe(4);
      expect(rolled.packs).toHaveLength(1);
      expect(rolled.tombstoned).toBe(4);
      expect(rolled.live).toBe(2);

      const packHash = rolled.packs[0]!.hash;
      const packRes = await req(`${h.page_url}_tendril/public/pack/${packHash}`, { headers: { Origin: origin(h) } });
      expect(packRes.status).toBe(200);
      expect(packRes.headers.get('Cache-Control')).toContain('public, max-age=31536000, immutable');
      const decodedPack = decodeRecord(new Uint8Array(await packRes.arrayBuffer())) as { format: string; ops: Uint8Array[] };
      expect(decodedPack.format).toBe(PUBLIC_PACK_FORMAT);
      expect(decodedPack.ops).toHaveLength(4);

      // A new active peer uses ordinary sync, including bytes whose hot rows were packed.
      const freshDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
      const fresh = await createApplicationSession({
        device: freshDevice, genesis: created.genesisBytes, casNodes: created.casNodes,
        wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
      });
      try {
        expect((await syncWithHost(h, fresh)).control?.converged).toBe(true);
        expect(fresh.topic('notes')).toEqual(admin.topic('notes'));
      } finally { await fresh.close(); }

      const feedRes = await req(`${h.page_url}_tendril/public/feed`, { headers: { Origin: origin(h) } });
      expect(feedRes.status).toBe(200);
      expect(feedRes.headers.get('Cache-Control')).toContain('public, max-age=2');
      const feed = await feedRes.json() as any;
      expect(feed.snapshot?.hash).toBe(upBody.hash);
      expect(feed.packs).toHaveLength(1);
      expect(feed.packs[0].hash).toBe(packHash);
      expect(feed.tailOps).toHaveLength(2);

      // A suffix read skips an unavailable pack of older operations, while a cold replay
      // must report the gap. Arrival sequence is solely the pack lookup cursor.
      await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        const firstPackThrough = t.db.one<{ ts: number }>('SELECT MAX(author_ts) AS ts FROM mailbox_ops WHERE seq <= ?', rolled.packs[0]!.lastSeq)!.ts;
        await t.env.FILES!.delete(`t/${t.tid}/public-packs/${packHash}`);
        const suffix = await readPublicMailboxOps(t, state.logId, { afterMs: firstPackThrough });
        expect(suffix.every(row => row.author_ts > firstPackThrough)).toBe(true);
        expect(suffix).toHaveLength(2);
        await expect(readPublicMailboxOps(t, state.logId)).rejects.toMatchObject({ code: 'public_pack_unavailable' });
      });

      // Conditional ETag 304 on feed.
      const etag = feedRes.headers.get('ETag')!;
      const feed304 = await req(`${h.page_url}_tendril/public/feed`, {
        headers: { Origin: origin(h), 'If-None-Match': etag },
      });
      expect(feed304.status).toBe(304);
    } finally {
      await admin.close();
    }
  });

  it('mints stateless capability attestations for signed-in users and accepts attested writes without growing $admission.members', async () => {
    const { h, admin, created } = await createPublicPage({
      openRead: true,
      openWrite: false,
      capabilityPolicy: { allowedCapabilities: ['writer'], maxAgeMs: 600_000 },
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
      const capRes = await req(`${barePage.page_url}_tendril/peers/capability`, {
        method: 'POST',
        anonymous: true,
        headers: { 'Content-Type': 'application/json', Origin: origin(barePage), Cookie: cookie },
        body: JSON.stringify({ publicKey: visitorDev.identity.publicKey, capabilities: ['writer'] }),
      });
      expect(capRes.status).toBe(200);
      const capJson = await capRes.json() as {
        attestation: OperationAttestation;
        capabilities: string[];
      };
      expect(capJson.capabilities).toEqual(['writer']);
      const attestation = capJson.attestation;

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
    } finally {
      await visitor.close();
      await admin.close();
    }
  });

  it('compacts stored control ops behind a verified control checkpoint and prunes superseded scope checkpoints', async () => {
    const { h, admin, created } = await createPublicPage({ openRead: true, openWrite: false });
    try {
      // Author several control ops on $admission (e.g. setting antiSpam config or adding/removing moderators).
      const firstAuthorTime = Date.now() - 1_000;
      for (let i = 0; i < 6; i++) {
        const sub = await admin.submit({
          visibility: 'public',
          authorTimestampMs: BigInt(firstAuthorTime + i),
          updates: [{ topic: '$admission', input: { action: 'setAntiSpam', antiSpam: { minIntervalMs: 100 + i, maxPayloadBytes: 4096 } } }],
        });
        expect((await sub.materialized()).outcome).toBe('accepted');
      }
      await syncWithHost(h, admin);

      // Store >260 sequential checkpoints for the SAME scope_id to prove PK accumulation is fixed.
      await inDO(h.id, async t => {
        for (let ts = 1; ts <= 270; ts++) {
          t.db.run('DELETE FROM checkpoints WHERE scope_id = ? AND closed_through < ?', 'scope-a', ts);
          t.db.run('INSERT OR REPLACE INTO checkpoints(scope_id, closed_through, raw) VALUES(?, ?, ?)', 'scope-a', ts, new Uint8Array([1, 2, 3]));
        }
        const rows = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM checkpoints WHERE scope_id = ?', 'scope-a')!.n;
        expect(rows).toBe(1);
        // Clean up synthetic test checkpoint rows before real compaction replay.
        t.db.run('DELETE FROM checkpoints WHERE scope_id = ?', 'scope-a');
      });

      const before = await inDO(h.id, async t => {
        const state = (await readControlState(t))!;
        const count = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n;
        return { stateRoot: state.control.stateRoot, historyDigest: state.control.historyDigest, count };
      });
      expect(before.count).toBe(6);

      const compacted = await inDO(h.id, async t => {
        const removed = await compactStoredControlOps(t);
        const remaining = t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM control_ops')!.n;
        const replayed = await replayStoredControl(t, created.genesisBytes);
        const kept = (await readControlState(t))!;
        return {
          removed,
          remaining,
          replayedRoot: replayed.control.stateRoot,
          keptRoot: kept.control.stateRoot,
        };
      });
      expect(compacted.removed).toBe(6);
      expect(compacted.remaining).toBe(0);
      expect(compacted.replayedRoot).toBe(before.stateRoot);
      expect(compacted.keptRoot).toBe(before.stateRoot);
    } finally {
      await admin.close();
    }
  });

  it('returns bounded random peer directory samples without breaking strict directory validation', async () => {
    const h = await create();
    const agents = await Promise.all(
      Array.from({ length: 3 }, async (_, i) => grantAgent(h, await joinAccountAgent(h, `peer-agent-${i}`), ['host:read', 'participants:connect'])),
    );
    const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'tendriller.discovery.v1' };
    const sockets: WebSocket[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        const a = agents[i % agents.length]!;
        const peerId = (i + 1).toString(16).padStart(64, '0');
        const wsRes = await api(a, 'GET', `peers/discovery/watch?peerId=${peerId}`, undefined, headers);
        expect(wsRes.status).toBe(101);
        wsRes.webSocket!.accept();
        sockets.push(wsRes.webSocket!);
        const adv = await peerApi(a, 'discovery/advertise', {
          advertisement: { peerId, storageId: `store:${i}`, routes: [{ kind: 'invitation', peerId }] },
        });
        expect(adv.status).toBe(200);
      }
      const full = validatePeerDirectory(await peerApiJson(agents[0]!, 'discovery/read'));
      expect(full.peers).toHaveLength(8);

      const sampled = validatePeerDirectory(await peerApiJson(agents[0]!, 'discovery/read', { sample: 3 }));
      expect(sampled.peers).toHaveLength(3);
    } finally {
      for (const s of sockets) try { s.close(); } catch {}
    }
  });
});
