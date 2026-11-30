// The mailbox serves owed envelopes oldest first and reports tombstones as unavailable
// (sync-store.ts `orderOwed`): a catching-up device receives envelopes in the host's arrival
// order (`seq`), and an envelope the host evicted or a checkpoint covered (id kept, bytes gone)
// is reported `unavailable` once, so the client converges instead of asking for it forever.
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { bytesToHex, connectHttpSync, createApplicationSession, openApplicationDevice, type ApplicationSession } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createHttpSyncClient, FactIdSet } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { create, inDO, req, type Handle } from './helpers';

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

async function author(session: ApplicationSession, n: number) {
  await (await session.command('migrate', { statements: ['CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY)'] }, { operationId: 'schema' })).materialized();
  for (let i = 0; i < n; i++)
    await (await session.command('exec', { statements: [{ sql: 'INSERT INTO notes(id) VALUES (?)', params: [`n${i}`] }] }, { operationId: `note-${i}` })).materialized();
}

describe('mailbox orderOwed', () => {
  it('serves owed envelopes in seq order and reports tombstones unavailable', async () => {
    const { h, session } = await privatePage();
    try {
      await author(session, 8);
      const link = connectHttpSync(session, { baseUrl: `${h.page_url}_tendril`, mode: 'always', intervalMs: 0, fetch: hostFetch(h) });
      try { await link.synchronize(); } finally { link.close(); }
      const rows = await inDO(h.id, t => t.db.all<{ digest: string; seq: number }>('SELECT digest, seq FROM mailbox_envelopes ORDER BY seq'));
      expect(rows.length).toBeGreaterThanOrEqual(9);
      // Two envelopes become tombstones (as eviction or a checkpoint leaves them).
      const gone = [rows[1].digest, rows[4].digest];
      await inDO(h.id, t => { for (const digest of gone) t.db.run(`UPDATE mailbox_envelopes SET raw = X'' WHERE digest = ?`, digest); });

      const client = createHttpSyncClient(`${h.page_url}_tendril`, { fetch: hostFetch(h) });
      const ids = new FactIdSet(), received: string[] = [];
      const result = await client.reconcile('mailbox', { ids, getFacts: async () => [],
        onReceive: async items => { received.push(...items.map(item => item.id)); return items.map(item => item.id); } });
      const servable = rows.map(row => row.digest).filter(digest => !gone.includes(digest));
      expect(received).toEqual(servable);
      expect([...(result.unavailable ?? [])].sort()).toEqual([...gone].sort());
      expect(result.converged).toBe(true);
      expect([...client.unavailable('mailbox')].sort()).toEqual([...gone].sort());

      // A second round asks for nothing: the tombstones count as held, the rest is held.
      const again = await client.reconcile('mailbox', { ids, getFacts: async () => [], onReceive: async items => items.map(item => item.id) });
      expect(again.pulled ?? 0).toBe(0);
      expect(again.converged).toBe(true);
    } finally { await session.close(); }
  }, 120_000);
});
