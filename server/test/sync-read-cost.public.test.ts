import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, connectHttpSync, createApplicationSession, encodeSignedOperation, hexToBytes, openApplicationDevice, signOperationCore, type ApplicationSession,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { create, inDO, req, type Handle } from './helpers';

/**
 * Storage rows an idle sync costs. The platform bills every SQLite row a query scans, so an
 * already-converged "anything new?" round must not scale with the page's history: a client
 * retrying such rounds once exhausted the account's daily row-read quota.
 */
const origin = (h: Handle) => new URL(h.page_url).origin;

async function privatePage() {
  const h = await create();
  const aliceDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const metadata = await (await req(`${h.page_url}_tendril/application`, { headers: { Origin: origin(h) } })).json() as { admissionAccounts: string[] };
  const created = await createPageGenesis({
    identity: aliceDev.identity, wrapKey: aliceDev.wrapKey.publicKey,
    hostKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey, accounts: metadata.admissionAccounts,
    privateLog: true, topics: { db: { module: 'chronolog/sql' } },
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
  return { h, alice };
}

const controlUpdate = (i: number) => ({topic:'$admission',input:{action:'setAgentGrant',grant:{writer:(i & 1) === 0}}});

/** Batch original signed fixture operations; each receiver still replays the complete history. */
async function populateControlHistory(alice: ApplicationSession, count: number): Promise<void> {
  let batch: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const signed = await signOperationCore({
      version: 1, logId: hexToBytes(alice.logId), author: hexToBytes(alice.identity.publicKey),
      authorTimestampMs: BigInt(10_000 + i * 10), operationId: `control-history-${i}`,
      nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [controlUpdate(i)],
    }, alice.device.identity.privateKey);
    batch.push(encodeSignedOperation(signed));
    if (batch.length === 128 || i === count - 1) {
      await alice.mergeFacts({publicOps:batch,encryptedEnvelopes:[],casNodes:[],retentions:[],evidence:[]});
      batch = [];
    }
  }
}


/** One synchronization, requests one at a time; the rows each request read, by sync scope. */
async function measuredSync(h: Handle, session: ApplicationSession): Promise<Record<string, number[]>> {
  const rows: Record<string, number[]> = {};
  let gate: Promise<void> = Promise.resolve();
  const link = connectHttpSync(session, {
    baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0,
    fetch: (async (url: string, init: RequestInit) => {
      const previous = gate; let release!: () => void;
      gate = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try {
        const before = await inDO(h.id, t => t.db.rowsRead);
        const response = await req(String(url), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) } });
        await response.clone().arrayBuffer();
        (rows[new URL(String(url)).pathname.split('_tendril/')[1]!] ??= []).push(await inDO(h.id, t => t.db.rowsRead) - before);
        return response;
      } finally { release(); }
    }) as typeof fetch,
  });
  try { await link.synchronize(); } finally { link.close(); }
  return rows;
}

describe('sync read cost', () => {
  it('an idle converged round reads a constant number of rows, whatever the history', async () => {
    const { h, alice } = await privatePage();
    await populateControlHistory(alice, 300);
    await alice.submit({ updates: [{ topic: 'db', input: { action: 'migrate', statements: ['CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT)'] } }] } as any);
    for (let i = 0; i < 300; i++) await alice.submit({ updates: [{ topic: 'db', input: { statements: [{ sql: 'INSERT INTO t (id, v) VALUES (?, ?)', params: [i, 'x'] }] } }] } as any);
    const first = await measuredSync(h, alice);
    expect(Math.max(...first['sync/mailbox']!), 'the upload itself reads the history it stores').toBeGreaterThan(300);
    for (let round = 0; round < 3; round++) {
      const idle = await measuredSync(h, alice);
      for (const [scope, reads] of Object.entries(idle)) for (const n of reads) expect(n, `${scope} idle round ${round}`).toBeLessThanOrEqual(16);
    }
    // Storing one more op, and the rounds after it, must not rescan the stored history either.
    await alice.submit({ updates: [{ topic: 'db', input: { statements: [{ sql: 'INSERT INTO t (id, v) VALUES (?, ?)', params: [10_000, 'y'] }] } }] } as any);
    const one = await measuredSync(h, alice);
    console.log('sync read cost after one op', JSON.stringify(one));
    for (const [scope, reads] of Object.entries(one)) for (const n of reads) expect(n, `${scope} storing one op`).toBeLessThanOrEqual(64);
    const after = await measuredSync(h, alice);
    for (const [scope, reads] of Object.entries(after)) for (const n of reads) expect(n, `${scope} idle after a store`).toBeLessThanOrEqual(16);
  }, 600_000);
});
