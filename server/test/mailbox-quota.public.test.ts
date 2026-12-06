// A full private mailbox evicts its oldest envelopes into the history archive (id kept, bytes moved
// to a ciphertext segment; dropped only past the spill budget), and a checkpoint's covered envelopes
// go the same way: full replicas never re-offer what the host moved out. Deleting evicted rows made every reconcile re-offer them and evict others, a livelock that
// starved control sync (and so admission) on large pages: 3,234 evictions and 307 s of mailbox
// writes in one large-page bench.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, decodeRecord, genesisLogId, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { encryptedEnvelopeDigest, MemoryBytesStore, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { MAILBOX_LIMITS } from '../src/mailbox';
import { readControlState } from '../src/control/replay';
import { archiveHistory } from '../src/history-archive';
import { create, inDO, req, type Handle } from './helpers';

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

async function privatePage({ checkpoints = false }: { checkpoints?: boolean } = {}) {
  const h = await create();
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = checkpoints
    ? await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] }
    : null;
  const created = await createPageGenesis({
    identity: device.identity, wrapKey: device.wrapKey.publicKey,
    ...(checkpoints
      ? { hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata!.admissionAccounts,
        admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: device.identity.publicKey } }] }
      : { authority: { mode: 'multisig', signers: [device.identity.publicKey], threshold: 1 } }),
    privateLog: true, topics: { db: { module: 'chronolog/sql' } },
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
  return { h, session, logId: bytesToHex(genesisLogId(created.genesisBytes)) };
}

async function author(session: ApplicationSession, n: number, bodyBytes = 16, from = 0) {
  await (await session.command('migrate', { statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)'] }, { operationId: 'schema' })).materialized();
  for (let i = from; i < from + n; i++) {
    const body = `note ${i} `.padEnd(bodyBytes, 'x');
    await (await session.command('exec', { statements: [{ sql: 'INSERT INTO notes(id, body) VALUES (?, ?)', params: [`n${i}`, body] }] }, { operationId: `note-${i}` })).materialized();
  }
}

const rows = (h: Handle) => inDO(h.id, t => t.db.all<{ digest: string; live: number; segment: string | null }>('SELECT digest, LENGTH(raw) > 0 AS live, segment FROM mailbox_envelopes ORDER BY digest'));
const archive = (h: Handle) => inDO(h.id, async t => archiveHistory(t, (await readControlState(t))!));
const liveBytes = (h: Handle) => inDO(h.id, t => t.db.one<{ n: number }>('SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM mailbox_envelopes')?.n ?? 0);

describe('a full private mailbox', () => {
  it('archives the oldest envelopes past its quota into ciphertext segments (nothing trimmed), and a re-sync changes nothing (no livelock)', async () => {
    const { h, session } = await privatePage();
    try {
      // ~70 envelopes of ~240 KB: past the 16 MiB total.
      const count = Math.ceil(MAILBOX_LIMITS.totalBytes / (240 * 1024)) + 4;
      await author(session, count, 240 * 1024);
      const first = await syncWithHost(h, session);
      await archive(h);
      const stored = await rows(h);
      expect(await liveBytes(h)).toBeLessThanOrEqual(MAILBOX_LIMITS.totalBytes);
      const tombstones = stored.filter(row => !row.live).length;
      expect(tombstones).toBeGreaterThan(0);
      // Evicted bytes went to the archive, not away.
      expect(stored.filter(row => !row.live).every(row => row.segment !== null)).toBe(true);
      expect((first.mailbox?.rejected ?? []).length, 'new updates always reach the host').toBe(0);
      expect(first.mailbox?.meta?.mailboxTrimmed).toBe(0);

      // The replica holds every envelope; the host lists the tombstones as held: a re-sync neither
      // stores nor evicts anything.
      await syncWithHost(h, session);
      expect(await rows(h)).toEqual(stored);
      // The newest envelopes are the live ones: one more note evicts exactly one more old one.
      await author(session, 1, 240 * 1024, count);
      const after = await syncWithHost(h, session);
      await archive(h);
      const latest = await rows(h);
      expect(latest.length).toBe(stored.length + 1);
      expect(latest.filter(row => !row.live).length).toBeGreaterThanOrEqual(tombstones + 1);
      expect(latest.filter(row => !row.live).every(row => row.segment !== null)).toBe(true);
      expect(after.mailbox?.meta?.mailboxTrimmed).toBe(0);
      // The archived ciphertext is served (to readers) from the manifest's envelope segments.
      const head = await req(`${h.page_url}_tendril/history/head`, { headers: { Origin: origin(h) } });
      expect(head.status).toBe(200);
      const manifest = decodeRecord<{ segments: { hash: string; kind: string; count: number }[] }>(
        decodeHttpSyncPayload(new Uint8Array(await head.arrayBuffer())).meta!.manifest as Uint8Array);
      const envelopeSegments = manifest.segments.filter(segment => segment.kind === 'envelopes');
      expect(envelopeSegments.reduce((sum, segment) => sum + segment.count, 0)).toBe(latest.filter(row => !row.live).length);
      const segment = await req(`${h.page_url}_tendril/history/segment/${envelopeSegments[0]!.hash}`, { headers: { Origin: origin(h) } });
      expect(segment.status).toBe(200);
      const digests = new Set(latest.map(row => row.digest));
      for (const raw of decodeRecord<{ ops: Uint8Array[] }>(new Uint8Array(await segment.arrayBuffer())).ops) {
        expect(digests.has(bytesToHex(encryptedEnvelopeDigest(raw)))).toBe(true);
      }
    } finally { await session.close(); }
  }, 180_000);

  it('keeps private envelope bytes when the checkpoint attests only public controls', async () => {
    const { h, session, logId } = await privatePage({ checkpoints: true });
    try {
      await author(session, 4);
      const { evidence } = await session.admission.createCheckpoint({ throughMs: BigInt(Date.now()) });
      await session.admission.submitEvidence([evidence]);
      await syncWithHost(h, session);
      const bundle = (await session.exportMaterializedSnapshot())!;
      const header = (await readSnapshotBundleHeader(bundle, logId))!;
      const upload = await req(`${h.page_url}_tendril/peers/snapshot`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bundle,
      });
      const body = await upload.json() as any;
      expect(upload.status, JSON.stringify(body)).toBe(201);
      expect(header.evidence, 'history inclusion is retained for replay, not trusted as computed state').toEqual([evidence]);
      expect(body.compacted).toBe(0);
      const tombstoned = (await rows(h)).filter(row => !row.live).map(row => row.digest).sort();
      expect(tombstoned).toEqual([]);
      expect((await rows(h)).filter(row => row.live).map(row => row.digest)).toEqual(expect.arrayContaining([...header.envelopes.ids]));

      // The replica already holds every retained envelope; another reconcile still changes nothing.
      await syncWithHost(h, session);
      expect((await rows(h)).filter(row => !row.live).map(row => row.digest).sort()).toEqual(tombstoned);

    } finally { await session.close(); }
  }, 120_000);
});
