// The host reuses its mailbox reconcile id set across sync requests while the id list is unchanged
// (sync-store.ts `mailboxIdSet`): a new envelope must appear in the very next reconcile, and a
// device that holds nothing still receives every envelope.
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { bytesToHex, connectHttpSync, createApplicationSession, openApplicationDevice, type ApplicationSession } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncClient, FactIdSet } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { create, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;
const hostFetch = (h: Handle) => ((url: string, init: RequestInit) => req(String(url), {
  ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: origin(h) },
})) as typeof fetch;

async function privatePage() {
  const h = await create();
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: device.identity, wrapKey: device.wrapKey.publicKey,
    authority: { mode: 'multisig', signers: [device.identity.publicKey], threshold: 1 },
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
  return { h, session };
}

async function author(session: ApplicationSession, from: number, n: number) {
  if (from === 0) await (await session.command('migrate', { statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY)'] }, { operationId: 'schema' })).materialized();
  for (let i = from; i < from + n; i++)
    await (await session.command('exec', { statements: [{ sql: 'INSERT INTO notes(id) VALUES (?)', params: [`n${i}`] }] }, { operationId: `note-${i}` })).materialized();
}

async function push(h: Handle, session: ApplicationSession) {
  const link = connectHttpSync(session, { baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0, fetch: hostFetch(h) });
  try { await link.synchronize(); } finally { link.close(); }
}

/** What a device holding nothing receives from one mailbox reconcile. */
async function pullAll(h: Handle) {
  const client = createHttpSyncClient(`${h.page_url}_tendril`, { fetch: hostFetch(h) });
  const ids = new FactIdSet();
  const result = await client.reconcile('mailbox', { ids, getFacts: async () => [],
    onReceive: async items => items.map(item => item.id) });
  return { ids: [...ids.ids('')], converged: result.converged };
}

describe('the mailbox reconcile id set', () => {
  it('is reused while unchanged and sees every new envelope at once', async () => {
    const { h, session } = await privatePage();
    try {
      await author(session, 0, 3);
      await push(h, session);
      const held = () => [...session.factIds('private').ids('')].sort();
      const first = await pullAll(h);
      expect(first.ids.sort()).toEqual(held());
      expect(first.converged).toBe(true);
      // Unchanged: the same answer from the reused set.
      expect((await pullAll(h)).ids.sort()).toEqual(held());
      await author(session, 3, 2);
      await push(h, session);
      const second = await pullAll(h);
      expect(second.ids.length).toBe(first.ids.length + 2);
      expect(second.ids.sort()).toEqual(held());
    } finally { await session.close(); }
  }, 120_000);
});
