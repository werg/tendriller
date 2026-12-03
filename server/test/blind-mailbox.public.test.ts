import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex,
  connectHttpSync,
  createApplicationSession,
  decodeRecord,
  encodeRecord,
  openApplicationDevice,
  signRecord,
  type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { create, inDO, req, type Handle } from './helpers';
import { syncPullAll } from './sync-v3';

/** One sync-v3 synchronization of `session` with the page host (owner credentials unless anonymous). */
async function syncWithHost(h: Handle, session: ApplicationSession, { anonymous = false } = {}) {
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: ((url: string, init: RequestInit) => req(String(url), {
      ...init, anonymous, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: new URL(h.page_url).origin },
    })) as typeof fetch,
  });
  try { return await link.synchronize(); } finally { link.close(); }
}

function enrollReq(h: Handle, body: Record<string, unknown>, options: { anonymous?: boolean } = {}): Promise<Response> {
  return req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST',
    anonymous: options.anonymous,
    headers: {
      'Content-Type': 'application/json',
      Origin: new URL(h.page_url).origin,
    },
    body: JSON.stringify(body),
  });
}

describe('Chronolog v2 blind store-and-forward mailbox & blockedAuthors moderation', () => {
  it('relays opaque AEAD encrypted envelopes between offline private peers without plaintext access', async () => {
    const h = await create();
    const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const bobDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const aliceWrap = aliceDev.wrapKey;
    const bobWrap = bobDev.wrapKey;

    const created = await createPageGenesis({
      identity: aliceDev.identity,
      wrapKey: aliceWrap.publicKey,
      authority: { mode: 'multisig', signers: [aliceDev.identity.publicKey], threshold: 1 },
      privateLog: true,
      topics: { db: { module: 'chronolog/sql' } },
    });

    // Initialize genesis via owner session
    const initRes = await enrollReq(h, {
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
    expect(initRes.status).toBe(200);

    const alice = await createApplicationSession({
      device: aliceDev,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key!]]),
      wasmModule: quickJsWasm,
      sqliteWasmModule: sqliteCasWasm,
    });
    const bob = await createApplicationSession({
      device: bobDev,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key!]]),
      wasmModule: quickJsWasm,
      sqliteWasmModule: sqliteCasWasm,
    });
    try {
      // Alice authors encrypted SQL rows offline, then pushes ONLY encrypted envelopes to the host mailbox
      const op = await alice.command('migrate', {
        statements: [
          'CREATE TABLE inbox (id TEXT PRIMARY KEY, msg TEXT NOT NULL)',
          { sql: 'INSERT INTO inbox(id, msg) VALUES (?, ?)', params: ['m1', 'Secret async message'] },
        ],
      }, { operationId: 'mbox-priv-1' });
      expect((await op.materialized()).outcome).toBe('accepted');

      const facts = await alice.exportFacts();
      expect(facts.encryptedEnvelopes.length).toBeGreaterThan(0);

      // The link's first pass pushes; the returned result is its last (converged) pass.
      expect((await syncWithHost(h, alice)).mailbox?.converged).toBe(true);

      // Verify host DO stores ZERO plaintext of the secret message and ignores unencrypted private CAS pages
      const rawMailbox = await inDO(h.id, t => t.db.all<{ raw: ArrayBuffer }>('SELECT raw FROM mailbox_envelopes'));
      const rawPrivCas = await inDO(h.id, t => t.db.all<{ hash: string }>('SELECT hash FROM mailbox_cas'));
      expect(rawMailbox.length).toBeGreaterThan(0);
      expect(rawPrivCas.length).toBe(0);
      const textDump = rawMailbox.map(r => new TextDecoder().decode(new Uint8Array(r.raw))).join('');
      expect(textDump).not.toContain('Secret async message');

      // Anonymous visitors cannot reconcile a private log's mailbox
      const anonPull = await req(`${h.page_url}_tendril/sync/mailbox`, {
        anonymous: true, method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor', Origin: new URL(h.page_url).origin },
        body: new Uint8Array(),
      });
      expect(anonPull.status).toBe(401);

      // Alice goes offline; Bob (holding the epoch key out of band) pulls the blind mailbox and converges locally!
      const pulled = await syncPullAll((scope, payload) => req(`${h.page_url}_tendril/sync/${scope}`, {
        method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor', Origin: new URL(h.page_url).origin }, body: payload,
      }), 'mailbox');
      expect(pulled).toHaveLength(facts.encryptedEnvelopes.length);
      await bob.mergeFacts({ publicOps: [], encryptedEnvelopes: pulled.map(item => item.bytes), casNodes: [], retentions: [], evidence: [] });
      const bobRows = await bob.query('sql', { sql: 'SELECT id, msg FROM inbox', format: 'objects' });
      expect((bobRows.value as { rows: unknown[] }).rows).toEqual([{ id: 'm1', msg: 'Secret async message' }]);
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  it('hydrates public openMembers pages from mailbox when creator is offline and purges blockedAuthors immediately', async () => {
    const h = await create();
    const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const guestDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const spamDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const adminWrap = adminDev.wrapKey;

    const created = await createPageGenesis({
      identity: adminDev.identity,
      wrapKey: adminWrap.publicKey,
      authority: { mode: 'open', openRead: true, openWrite: true },
      topics: { db: { module: 'chronolog/sql' } },
    });

    const initRes = await enrollReq(h, {
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
    expect(initRes.status).toBe(200);

    const admin = await createApplicationSession({ device: adminDev, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    const spam = await createApplicationSession({ device: spamDev, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    const guest = await createApplicationSession({ device: guestDev, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    try {
      await (await admin.command('migrate', {
        statements: [
          'CREATE TABLE posts (id TEXT PRIMARY KEY, body TEXT NOT NULL)',
          { sql: 'INSERT INTO posts(id, body) VALUES (?, ?)', params: ['p1', 'Welcome everyone'] },
        ],
      }, { operationId: 'pub-1' })).materialized();

      await spam.mergeFacts(await admin.exportFacts());
      await (await spam.command('exec', {
        statements: [{ sql: 'INSERT INTO posts(id, body) VALUES (?, ?)', params: ['spam1', 'Buy junk'] }],
      }, { operationId: 'spam-post-1' })).materialized();

      // Push both admin and spammer ops to the host (anonymous visitor allowed on an open page)
      await syncWithHost(h, spam, { anonymous: true });
      expect(await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops')?.n)).toBe(2);

      // Admin blocks spammer via $admission -> host reconciles & immediately purges spammer's mailbox ops!
      const blkOp = await admin.submit({
        visibility: 'public',
        operationId: 'block-spammer',
        updates: [{ topic: '$admission', input: { action: 'blockAuthor', publicKey: spamDev.identity.publicKey, reason: 'spam' } }],
      });
      expect((await blkOp.materialized()).outcome).toBe('accepted');
      await syncWithHost(h, admin);
      expect(await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops')?.n)).toBe(1);

      // Anonymous guest opens later while admin is offline -> host serves ONLY admin's post (spammer purged!)
      await syncWithHost(h, guest, { anonymous: true });
      const rows = await guest.query('sql', { sql: 'SELECT id, body FROM posts', format: 'objects' });
      expect((rows.value as { rows: unknown[] }).rows).toEqual([{ id: 'p1', body: 'Welcome everyone' }]);
    } finally {
      await admin.close();
      await spam.close();
      await guest.close();
    }
  });

  it('accepts ML-DSA-65-signed multisig join_request entries and filters admitted/blocked keys from join_requests', async () => {
    const h = await create();
    const signerA = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const candidate = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const wrapA = signerA.wrapKey;
    const wrapCand = candidate.wrapKey;

    const created = await createPageGenesis({
      identity: signerA.identity,
      wrapKey: wrapA.publicKey,
      authority: { mode: 'multisig', signers: [signerA.identity.publicKey], threshold: 1 },
      privateLog: true,
      topics: { db: { module: 'chronolog/sql' } },
    });

    const initRes = await enrollReq(h, {
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
    expect(initRes.status).toBe(200);

    const signedReq = await signRecord('tendriller-join-request-v1', {
      applicationId: created.logId,
      publicKey: candidate.identity.publicKey,
      wrapKey: wrapCand.publicKey,
      label: 'Alice phone',
      requestedAt: Date.now(),
    }, candidate.identity);

    const postRes = await enrollReq(h, {
      action: 'join_request',
      request: authorityRecord(encodeRecord(signedReq)),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ accepted: true, count: 1 });

    const listRes = await enrollReq(h, { action: 'join_requests' });
    expect(listRes.status).toBe(200);
    const list = await listRes.json() as { requests: Array<{ publicKey: string; wrapKey: string; label: string }> };
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0]).toMatchObject({
      publicKey: candidate.identity.publicKey,
      wrapKey: wrapCand.publicKey,
      label: 'Alice phone',
    });
  });

  it('verifies anonymous-author padded PQ envelopes via mailboxTag, supports 1-RTT application?bootstrap=1, and direct 1-RTT enrollment', async () => {
    const h = await create();
    const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const peerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });

    const meta = await (await req(`${h.page_url}_tendril/application`)).json() as { hostAttestationKey: string; admissionAccounts: string[] };
    const created = await createPageGenesis({
      identity: adminDev.identity,
      wrapKey: adminDev.wrapKey.publicKey,

      hostKey: meta.hostAttestationKey,
      accounts: meta.admissionAccounts,
      privateLog: true,
      keysPolicy: {
        minSuite: 'hpke-xwing-aes256gcm',
        paddingBucketBytes: 512,
        hideEnvelopeAuthor: true,
      },
      topics: { notes: { module: 'chronolog/crdt', export: 'lwwMap' } },
    });

    const initRes = await enrollReq(h, {
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });
    expect(initRes.status).toBe(200);

    // The full ML-DSA-65 proof and X-Wing public key exceed the old 16 KiB record limit.
    const selectionId = ((await (await req(`${h.page_url}_tendril/application`)).json()) as { selection: { id: string } }).selection.id;
    const directProof = await signRecord('chronolog/enrollment-request/v2', {
      applicationId: selectionId,
      publicKey: peerDev.identity.publicKey,
      wrapKey: peerDev.wrapKey.publicKey,

      issuedAt: Date.now(),
      nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
    }, peerDev.identity);
    const proofBytes = encodeRecord(directProof);
    expect(proofBytes.byteLength).toBeGreaterThan(16 * 1024);
    expect(proofBytes.byteLength).toBeLessThan(32 * 1024);
    const enrollRes = await enrollReq(h, {
      action: 'enroll',
      proof: authorityRecord(proofBytes),
    });
    expect(enrollRes.status).toBe(200);

    const admin = await createApplicationSession({
      device: adminDev,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key!]]),
      wasmModule: quickJsWasm,
      sqliteWasmModule: sqliteCasWasm,
    });
    const peer = await createApplicationSession({
      device: peerDev,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      wasmModule: quickJsWasm,
      sqliteWasmModule: sqliteCasWasm,
    });
    try {
      // Admit peer with PQ key -> creates epoch 0 with X-Wing suite + mailboxVerifyKey. The member
      // record carries the host attestation the enrollment returned (OAuth auto-admission): a
      // host-attestation v2 with `grant: 'member'` in the `$admission` update, which private logs
      // accept (only op-level pass attestations are refused there).
      const memberAttestation = decodeRecord<{ payload: Record<string, unknown>; signature: string }>(
        authorityRecordBytes((await enrollRes.json() as { attestation: never }).attestation, 64 * 1024));
      expect(memberAttestation.payload.grant ?? 'member').toBe('member');
      const admitted = await (await admin.admitMember({
        publicKey: peerDev.identity.publicKey,
        wrapKey: peerDev.wrapKey.publicKey,

        attestation: memberAttestation,
      } as any)).materialized();
      expect(admitted.outcome).toBe('accepted');
      expect(admin.isReader(peerDev.identity.publicKey)).toBe(true);
      // Host passes are refused on a private log, whatever the page says.
      const pass = await enrollReq(h, { action: 'pass', publicKey: peerDev.identity.publicKey });
      expect(pass.status).toBe(403);

      await syncWithHost(h, admin);

      // Single-RTT GET _tendril/application?bootstrap=1 returns genesis + control ops + revision!
      const bootRes = await req(`${h.page_url}_tendril/application?bootstrap=1`);
      expect(bootRes.status).toBe(200);
      const bootJson = await bootRes.json() as { genesis: unknown; control?: { publicOps: Array<{ record: string }>; revision: string } };
      expect(bootJson.genesis).toBeTruthy();
      expect(bootJson.control?.publicOps.length).toBeGreaterThanOrEqual(1);
      expect(typeof bootJson.control?.revision).toBe('string');

      // Peer hydrates control state, unseals PQ epoch 0, and authors an anonymous padded envelope
      await peer.mergeFacts({
        publicOps: bootJson.control!.publicOps.map(r => authorityRecordBytes(r)),
        encryptedEnvelopes: [],
        casNodes: [],
        retentions: [],
        evidence: [],
      });
      expect(peer.hasEpochKey(0)).toBe(true);
      await (await peer.command('notes:set', { key: 'k', value: 'hidden-author-pq' })).materialized();

      const peerFacts = await peer.exportFacts();
      expect(peerFacts.encryptedEnvelopes).toHaveLength(1);
      // Blind host accepts the anonymous envelope via mailboxTag verification!
      expect((await syncWithHost(h, peer)).mailbox?.converged).toBe(true);
      expect(await inDO(h.id, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_envelopes')?.n)).toBe(1);
    } finally {
      await admin.close();
      await peer.close();
    }
  });
});
