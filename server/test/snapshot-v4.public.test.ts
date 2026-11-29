import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, genesisLogId, openApplicationDevice, type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore, readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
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

async function upload(h: Handle, bytes: Uint8Array) {
  const response = await req(`${h.page_url}_tendril/peers/snapshot`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Origin: origin(h) }, body: bytes,
  });
  const body = await response.json() as any;
  return { status: response.status, body, code: body?.error?.code as string | undefined };
}

/** Live envelopes (a compacted one stays as a zero-byte tombstone). */
const mailboxCount = (h: Handle) => inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_envelopes WHERE LENGTH(raw) > 0')?.n ?? 0);

/** A private multisig page with one admitted author (alice) holding epoch 0, plus a key holder that is no member (bob). */
async function privatePage({ admissionSchedule }: { admissionSchedule?: (signer: string) => readonly { effectiveAfterMs: number; policy: unknown }[] } = {}) {
  const h = await create();
  const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const bobDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  // With a history schedule: host-attested admission (the schedule lives in `$admission`); otherwise multisig.
  const metadata = admissionSchedule
    ? await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] }
    : null;
  const created = await createPageGenesis({
    identity: aliceDev.identity,
    wrapKey: aliceDev.wrapKey.publicKey,
    ...(admissionSchedule
      ? { hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata!.admissionAccounts, admissionSchedule: admissionSchedule(aliceDev.identity.publicKey) }
      : { authority: { mode: 'multisig', signers: [aliceDev.identity.publicKey], threshold: 1 } }),
    privateLog: true,
    topics: { db: { module: 'chronolog/sql' } },
  } as any);
  const init = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin(h) },
    body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }),
  });
  expect(init.status).toBe(200);
  const open = (device: typeof aliceDev) => createApplicationSession({
    device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
  });
  const alice = await open(aliceDev), bob = await open(bobDev);
  const logId = bytesToHex(genesisLogId(created.genesisBytes));
  return { h, alice, bob, logId };
}

async function author(session: ApplicationSession, n: number) {
  await (await session.command('migrate', { statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, body TEXT)'] }, { operationId: 'schema' })).materialized();
  for (let i = 0; i < n; i++) {
    await (await session.command('exec', { statements: [{ sql: 'INSERT INTO notes(id, body) VALUES (?, ?)', params: [`n${i}`, `note ${i}`] }] }, { operationId: `note-${i}` })).materialized();
  }
}

describe('Chronolog v4 snapshot bundles on the blind host', () => {
  it('reads the op count from the sealed header, refuses tampered bundles and non-member sealers, and keeps the mailbox without evidence', async () => {
    const { h, alice, bob, logId } = await privatePage();
    try {
      await author(alice, 3);
      await syncWithHost(h, alice);
      const before = await mailboxCount(h);
      expect(before).toBeGreaterThan(0);
      const bundle = (await alice.exportMaterializedSnapshot())!;
      const header = (await readSnapshotBundleHeader(bundle, logId))!;
      expect(header.sealer).toBe(alice.identity.publicKey);

      const tampered = bundle.slice(); tampered[tampered.length - 1] ^= 1;
      expect((await upload(h, tampered)).code).toBe('invalid_snapshot');
      const stored = await upload(h, bundle);
      expect(stored, JSON.stringify(stored.body)).toMatchObject({ status: 201, body: { stored: true, opCount: header.ops.count, compacted: 0 } });
      expect(await mailboxCount(h)).toBe(before);
      const fetched = await req(`${h.page_url}_tendril/peers/snapshot`, { headers: { Origin: origin(h) } });
      expect(fetched.status).toBe(200);
      expect(fetched.headers.get('X-Tendril-Snapshot-Ops')).toBeNull();
      expect(fetched.headers.get('X-Tendril-Snapshot-Epoch')).toBe('0');
      expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(bundle);

      // A key holder that is not an admitted writer may not seal the host's snapshot.
      await bob.mergeFacts(await alice.exportFacts());
      await bob.retryMaterialization();
      const foreign = await bob.exportMaterializedSnapshot();
      expect(foreign).not.toBeNull();
      expect(await upload(h, foreign!)).toMatchObject({ status: 403 });
    } finally { await alice.close(); await bob.close(); }
  });

  it('answers stale_epoch for a bundle sealed under a rotated-out epoch', async () => {
    const { h, alice, bob } = await privatePage();
    try {
      await author(alice, 1);
      await syncWithHost(h, alice);
      const old = (await alice.exportMaterializedSnapshot())!;
      // Rotate until the log's default group is past the bundle's epoch (the first publishes epoch 0 lockboxes when none exist yet).
      while (alice.currentEpoch() < 1) await (await alice.rotateEpoch()).operation.materialized();
      await syncWithHost(h, alice);
      expect(await upload(h, old)).toMatchObject({ status: 200, body: { stored: false, reason: 'stale_epoch', currentEpoch: 1 } });
    } finally { await alice.close(); await bob.close(); }
  });

  it('compacts only mailbox envelopes of covered ops when the embedded admission evidence verifies for a writing member sealer', async () => {
    const { h, alice, bob, logId } = await privatePage({
      admissionSchedule: signer => [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer } }],
    });
    try {
      await author(alice, 3);
      const through = BigInt(Date.now());
      const { evidence } = await alice.admission.createCheckpoint({ throughMs: through });
      await alice.admission.submitEvidence([evidence]);
      await author(alice, 0); // nothing new: the checkpoint covers every op
      await syncWithHost(h, alice);
      const before = await mailboxCount(h);
      expect(before).toBeGreaterThan(0);
      const bundle = (await alice.exportMaterializedSnapshot())!;
      const header = (await readSnapshotBundleHeader(bundle, logId))!;
      expect(header.evidence.length).toBeGreaterThan(0);
      expect(header.envelopes.count).toBeGreaterThan(0);
      // An envelope of an op outside the covered set stays.
      await (await alice.command('exec', { statements: [{ sql: 'INSERT INTO notes(id, body) VALUES (?, ?)', params: ['late', 'after checkpoint'] }] }, { operationId: 'late' })).materialized();
      await syncWithHost(h, alice);
      const stored = await upload(h, bundle);
      expect(stored, JSON.stringify(stored.body)).toMatchObject({ status: 201, body: { stored: true } });
      expect(stored.body.compacted).toBe(header.envelopes.count);
      const left = await inDO(h.id, t => t.db.all<{ digest: string }>('SELECT digest FROM mailbox_envelopes WHERE LENGTH(raw) > 0').map(row => row.digest));
      expect(left.length).toBe(before + 1 - header.envelopes.count);
      expect(left.some(digest => header.envelopes.ids.includes(digest))).toBe(false);
      // The covered envelopes stay as tombstones: no bytes, still known, so no replica re-offers them.
      const tombstones = await inDO(h.id, t => t.db.all<{ digest: string }>("SELECT digest FROM mailbox_envelopes WHERE LENGTH(raw) = 0").map(row => row.digest));
      expect(tombstones.sort()).toEqual([...header.envelopes.ids].sort());
    } finally { await alice.close(); await bob.close(); }
  });
});
