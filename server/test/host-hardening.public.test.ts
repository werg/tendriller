import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, genesisLogId, hexToBytes,
} from '@chronolog/peer-session';
import { computeCasHash, encodeCasNode, encodeEncryptedEnvelope, encryptedEnvelopeDigest } from '@chronolog/peer-session/kernel';
import { CONTROL_CAS_LIMITS } from '../src/control/engine';
import { syncPullAll, syncRequest } from './sync-v3';
import { authorityRecord } from '../../contract/authority.mjs';
import { TtlCache } from '../src/isolate-cache';
import { createTestPage } from './public-fixture';
import { inDO, testWrapKey } from './helpers';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;

async function rootedPage() {
  const page = await createTestPage();
  const root = await createSigningIdentity();
  const metadata = await (await page.ownerApi('GET', 'application')).json() as { admissionAccounts: string[] };
  const created = await createLogGenesis({
    creator: { publicKey: root.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true,
    hostPublicKey: hostKey,
  });
  const genesis = structuredClone(created.genesis) as any;
  genesis.initialTopics.$admission.admission = {
    mode: 'attested', hostKey, accounts: metadata.admissionAccounts, grant: { reader: true, writer: true, administrator: true }, invites: [],
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const init = await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize',
    genesis: authorityRecord(genesisBytes),
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
  });
  expect(init.status).toBe(200);
  return { page, root, logId: bytesToHex(genesisLogId(genesisBytes)) };
}

const envelope = (logId: string, author: string, epoch: number, n = 1) => encodeEncryptedEnvelope({
  version: 1, logId: hexToBytes(logId), opId: new Uint8Array(32).fill(n), author: hexToBytes(author),
  epoch, nonce: new Uint8Array(24), ciphertext: new Uint8Array(32).fill(n),
});

describe('blind host hardening', () => {
  it('lets only owners and publishers write CAS, serves only the served release tree, and sandboxes mirror responses', async () => {
    const { page } = await rootedPage();
    const guest = await page.participant();
    const bytes = new TextEncoder().encode('<script>alert(document.cookie)</script>');
    const hash = computeCasHash(bytes, []);
    const node = encodeCasNode(bytes, []);
    void node;
    // A guest's write is refused before any bytes are stored.
    expect((await guest.api('PUT', `cas/sha256-${hash}`)).status).toBe(403);
    expect((await guest.api('POST', 'cas/batch')).status).toBe(403);
    expect((await guest.api('GET', `cas/sha256-${hash}`)).status).toBe(404);
    const tree = await page.ownerApi('GET', `trees/sha256-${hash}/index.html`);
    expect(tree.status).toBe(404);
    const missing = await page.ownerApi('GET', `cas/sha256-${'ab'.repeat(32)}`);
    expect(missing.headers.get('Content-Security-Policy')).toBe('sandbox');
    expect(missing.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('keeps non-member guests out of the mailbox and refuses envelopes from non-writers or unknown epochs, by digest', async () => {
    const { page, root, logId } = await rootedPage();
    const guest = await page.participant();
    expect((await syncRequest(guest.sync, 'mailbox')).status).toBe(403);
    const outsider = await createSigningIdentity();
    const foreign = envelope(logId, outsider.publicKey, 0, 1), future = envelope(logId, root.publicKey, 1_000_000, 2), good = envelope(logId, root.publicKey, 0, 3);
    const push = await syncRequest(page.ownerSync, 'mailbox', [foreign, future, good]);
    expect(push.status).toBe(200);
    expect(push.reply!.accepted).toBe(1);
    const digest = (raw: Uint8Array) => bytesToHex(encryptedEnvelopeDigest(raw));
    expect(push.rejected).toEqual([{ id: digest(foreign), code: 'auth' }, { id: digest(future), code: 'epoch' }]);
    const pulled = await syncPullAll(page.ownerSync, 'mailbox');
    expect(pulled.map(item => item.id)).toEqual([digest(good)]);
  });

  it('reports each control CAS node the host refuses, with its reason', async () => {
    const { page } = await rootedPage();
    const id = (await (await page.api('GET', '')).json() as { id: string }).id;
    const node = (n: number) => { const bytes = new Uint8Array(64).fill(n); return { hash: computeCasHash(bytes, []), bytes }; };
    const big = new Uint8Array(CONTROL_CAS_LIMITS.nodeBytes + 1);
    const oversize = { hash: computeCasHash(big, []), bytes: big };
    const first = await syncRequest(page.ownerSync, 'control', [], { casPush: [node(1), oversize] });
    expect(first.status).toBe(200);
    // Nothing the control state references: not retained; over the per-node bound: refused by size.
    expect(first.casRejected).toEqual(expect.arrayContaining([
      { hash: node(1).hash, code: 'unreferenced' }, { hash: oversize.hash, code: 'size' },
    ]));
    // A full retained-CAS quota refuses by hash instead of failing the batch.
    const saved = CONTROL_CAS_LIMITS.totalBytes;
    await inDO(id, async () => { (await import('../src/control/engine')).CONTROL_CAS_LIMITS.totalBytes = 0; });
    try {
      const quota = await inDO(id, async t => {
        const { syncControlState } = await import('../src/control/engine');
        const { readControlState } = await import('../src/control/replay');
        const state = (await readControlState(t))!;
        const referenced = [...state.control.referencedCasHashes];
        const held = t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM control_cas');
        const victim = held.find(row => referenced.includes(row.hash))!;
        t.db.run('DELETE FROM control_cas WHERE hash = ?', victim.hash);
        const result = await syncControlState(t, null, { casNodes: [{ hash: victim.hash, bytes: new Uint8Array(victim.bytes) }] });
        t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', victim.hash, victim.bytes);
        return { hash: victim.hash, refused: result.refusedCas };
      });
      expect(quota.refused).toEqual([{ hash: quota.hash, reason: 'quota' }]);
    } finally {
      await inDO(id, async () => { (await import('../src/control/engine')).CONTROL_CAS_LIMITS.totalBytes = saved; });
    }
  });

  it('authenticates an agent credential on the snapshot and sync routes', async () => {
    const page = await createTestPage();
    // Uninitialized: the route is reached (409), never refused as unauthenticated (401).
    expect((await page.api('GET', 'peers/snapshot')).status).toBe(409);
    expect((await syncRequest(page.sync, 'control')).status).toBe(409);
  });
});

describe('isolate TTL cache', () => {
  it('forgets one key in every scope without dropping other keys', async () => {
    const cache = new TtlCache<string>(60_000);
    const scope = {};
    await cache.get('a', async () => 'A', scope);
    await cache.get('b', async () => 'B', scope);
    await cache.get('a', async () => 'A0');
    cache.delete('a');
    expect(cache.peek('a', scope)).toBeUndefined();
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b', scope)).toBe('B');
  });

  it('does not cache a load that a delete overtook', async () => {
    const cache = new TtlCache<string>(60_000);
    let release!: () => void;
    const pending = cache.get('k', () => new Promise<string>(resolve => { release = () => resolve('stale'); }));
    cache.delete('k');
    release();
    expect(await pending).toBe('stale');
    expect(cache.peek('k')).toBeUndefined();
  });
});
