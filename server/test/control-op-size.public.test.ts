// A public control op over the control store's 256 KiB bound is refused alone (`size`): the other
// ops of the same sync request are still stored. Before, the bound failed the whole request, and a
// replica re-offers its unsent ops in every request, so one oversize key rotation (flat lockboxes,
// ~2.5 KB per member: over the bound past ~105 members) refused every later control op of that
// replica and admissions stopped silently.
import { describe, expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, createApplicationSession, decodeSignedOperation, encodeSignedOperation, genesisLogId, hexToBytes, openApplicationDevice, operationIdDigest, signOperationCore,
} from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { decodeHttpSyncPayload, encodeHttpSyncPayload } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { create, inDO, req, type Handle } from './helpers';

const origin = (h: Handle) => new URL(h.page_url).origin;

describe('control sync', () => {
  it('refuses an oversize control op alone and stores the rest of the request', async () => {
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
    try {
      // A valid control op (the creator administrator changes the key policy)...
      await (await session.setKeysPolicy({ paddingBucketBytes: 256 })).materialized();
      const small = (await session.exportFacts()).publicOps.at(-1)!;
      // ...and an oversize one signed by the same administrator.
      const signed = await signOperationCore({
        version: 1, logId: genesisLogId(created.genesisBytes), author: hexToBytes(device.identity.publicKey), operationId: 'oversize',
        authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
        updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: [], treeRoot: `cas:sha256-${'7'.repeat(64)}`, note: 'x'.repeat(300 * 1024) } }],
      } as any, device.identity.privateKey);
      const big = encodeSignedOperation(signed);
      expect(big.byteLength).toBeGreaterThan(256 * 1024);
      const id = (raw: Uint8Array) => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes));
      const body = encodeHttpSyncPayload({ format: 'chronolog-http-sync/v3', ranges: [], want: [],
        push: [{ id: id(big), bytes: big }, { id: id(small), bytes: small }] } as any);
      const response = await req(`${h.page_url}_tendril/sync/control`, {
        method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor', Origin: origin(h) }, body: body.slice(),
      });
      expect(response.status).toBe(200);
      const reply = decodeHttpSyncPayload(new Uint8Array(await response.arrayBuffer()));
      const rejected = new Map((reply.rejected ?? []).map((r: any) => [r.id, r.code]));
      expect(rejected.get(id(big))).toBe('size');
      expect(rejected.has(id(small))).toBe(false);
      const stored = await inDO(h.id, t => t.db.all<{ op_id: string }>('SELECT op_id FROM control_ops').map(r => r.op_id));
      expect(stored).toContain(id(small));
      expect(stored).not.toContain(id(big));
    } finally { await session.close(); }
  }, 120_000);
});
