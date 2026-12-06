import { expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { bytesToHex, createApplicationSession, decodeSignedOperation, encodeSignedOperation, hexToBytes, openApplicationDevice, signOperationCore, verifySignedOperation, type ApplicationSession } from '@chronolog/peer-session';
import { computeCasHash, encodeCasNode, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../session/admission.mjs';
import { authorityRecord, authorityRecordBytes, type HostApplication } from '../../contract/authority.mjs';
import { createTestPage } from './public-fixture';
import { syncPullAll, syncRequest } from './sync-v3';
import { testPeerId } from './helpers';

async function fixture(privateLog: boolean) {
  const page = await createTestPage();
  const metadata = await (await page.ownerApi('GET', 'application')).json<HostApplication>();
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
    hostKey: metadata.hostAttestationKey!, accounts: metadata.admissionAccounts, privateLog,
    topics: { data: { module: 'chronolog/crdt', export: 'lwwMap' } } });
  const parent = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm,
    ...(created.epoch0Key ? { epochKeys: new Map([[0, created.epoch0Key]]) } : {}) });
  const response = await page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: authorityRecord(created.genesisBytes),
    casNodes: created.casNodes.filter(node => node.partition === 'public').map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })) });
  expect(response.status).toBe(200);
  const branch = await parent.fork();
  const childDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
    managedSigner: device.identity, managedWrapKey: device.wrapKey });
  const child = await createApplicationSession({ device: childDevice, genesis: branch.genesisBytes, casNodes: branch.casNodes,
    groupEpochKeys: branch.groupEpochKeys, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  await (await parent.setLogTargets({ sources: [{ logId: child.logId, topics: ['$admission', 'data'], importsOnly: true }] })).materialized();
  expect((await syncRequest(page.ownerSync, 'control', (await parent.exportFacts()).publicOps)).rejected).toEqual([]);
  return { page, parent, child, signer: device.identity, async close() { await child.close(); await parent.close(); } };
}

async function importSelected(parent: ApplicationSession, child: ApplicationSession, opIds: string[]) {
  const history = await child.exportBranchHistory({ opIds, includeControl: true });
  await parent.mergeFacts({ publicOps: [], encryptedEnvelopes: [], casNodes: history.casNodes, retentions: [], evidence: [] });
  const inclusion = await parent.includeHistory({ historyRef: history.historyRef });
  expect((await inclusion.materialized()).outcome).toBe('accepted');
  // The exact signed outer operation is what crosses the host boundary.
  const signed = await Promise.all((await parent.exportFacts()).publicOps.map(async bytes => ({ bytes, id: bytesToHex((await verifySignedOperation(decodeSignedOperation(bytes))).opId) })));
  return { history, inclusion, raw: signed.find(item => item.id === inclusion.id)!.bytes };
}

for (const privateLog of [true, false]) {
  it(`replays a control history inclusion on a ${privateLog ? 'private' : 'public'} page after paged manifest delivery`, async () => {
    const f = await fixture(privateLog);
    let observer: ApplicationSession | undefined;
    try {
      const admitted = testPeerId('included-reader');
      const op = await f.child.submit({ visibility: 'public', updates: [{ topic: '$admission', input: {
        action: 'setMember', member: { publicKey: admitted, reader: true, writer: false, administrator: false },
      } }], awaitMaterialized: true });
      expect((await op.materialized()).outcome).toBe('accepted');
      const selected = await importSelected(f.parent, f.child, [op.id]);
      const pending = await syncRequest(f.page.ownerSync, 'control', [selected.raw]);
      expect(pending.status).toBe(200);
      expect(pending.rejected).toEqual([{ id: selected.inclusion.id, code: 'dependency', retryable: true }]);
      expect(pending.meta.casWant).toContain(selected.history.historyRef.slice('cas:sha256-'.length));
      expect((await syncPullAll(f.page.ownerSync, 'control')).some(item => item.id === selected.inclusion.id)).toBe(false);
      if (privateLog) {
        // Unrelated resource pages arriving first must not crowd the requested
        // manifest out of the bounded, disposable assembly buffer.
        for (let batch = 0; batch < 4; batch++) {
          const nodes = Array.from({ length: 256 }, (_, index) => {
            const payload = new TextEncoder().encode(`unrelated-${batch}-${index}`);
            return { hash: computeCasHash(payload, []), bytes: encodeCasNode(payload, []) };
          });
          expect((await syncRequest(f.page.ownerSync, 'control', [], { casPush: nodes })).status).toBe(200);
        }
      }
      for (const node of selected.history.casNodes) {
        const batch = await syncRequest(f.page.ownerSync, 'control', [], { casPush: [{ hash: node.hash, bytes: node.bytes }] });
        expect(batch.status).toBe(200);
      }
      const metadata = await (await f.page.ownerApi('GET', 'application?bootstrap=1')).json<HostApplication>();
      const bootstrap = metadata.control!;
      const ids = await Promise.all(bootstrap.publicOps.map(async record => bytesToHex((await verifySignedOperation(decodeSignedOperation(authorityRecordBytes(record)))).opId)));
      expect(ids).toContain(selected.inclusion.id);
      observer = await createApplicationSession({ device: await openApplicationDevice({ store: new MemoryBytesStore(), create: true }),
        genesis: authorityRecordBytes(metadata.genesis!), casNodes: bootstrap.casNodes.map(node => ({ hash: node.hash,
          bytes: hexToBytes(node.bytes), partition: 'public' })), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
      await observer.mergeFacts({ publicOps: bootstrap.publicOps.map(record => authorityRecordBytes(record)), encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
      expect(observer.isReader(admitted)).toBe(true);
    } finally { await observer?.close(); await f.close(); }
  });
}

it('relays application-only public history without treating it as control, and refuses mixed atomic projections', async () => {
  const f = await fixture(false);
  try {
    const app = await f.child.command('data:set', { key: 'copied', value: 'application value' });
    expect((await app.materialized()).outcome).toBe('accepted');
    const selected = await importSelected(f.parent, f.child, [app.id]);
    const stored = await syncRequest(f.page.ownerSync, 'control', [selected.raw], { casPush: selected.history.casNodes });
    expect(stored.status).toBe(200);
    expect(stored.rejected).toEqual([]);
    expect((await syncPullAll(f.page.ownerSync, 'control')).some(item => item.id === selected.inclusion.id)).toBe(true);
    const metadata = await (await f.page.ownerApi('GET', 'application?bootstrap=1')).json<HostApplication>();
    const ids = await Promise.all(metadata.control!.publicOps.map(async record => bytesToHex((await verifySignedOperation(decodeSignedOperation(authorityRecordBytes(record)))).opId)));
    expect(ids).not.toContain(selected.inclusion.id);

    const control = await f.child.submit({ visibility: 'public', updates: [
      { topic: '$admission', input: { action: 'setMember', member: { publicKey: 'ad'.repeat(1952), reader: true, writer: false, administrator: false } } },
    ], awaitMaterialized: true });
    expect((await control.materialized()).outcome).toBe('accepted');
    const history = await f.child.exportBranchHistory({ opIds: [app.id, control.id], includeControl: true });
    // Bypass the honest SDK's one-partition authoring guard to exercise the
    // transport boundary with a valid signature over a mixed manifest.
    const signed = await signOperationCore({ version: 1, logId: hexToBytes(f.parent.logId), author: hexToBytes(f.signer.publicKey),
      operationId: 'mixed-partition-inclusion', authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)),
      visibility: 'public', updates: [], historyInclusion: { historyRef: history.historyRef },
    }, f.signer.privateKey);
    const raw = encodeSignedOperation(signed), opId = bytesToHex((await verifySignedOperation(signed)).opId);
    const refused = await syncRequest(f.page.ownerSync, 'control', [raw], { casPush: history.casNodes });
    expect(refused.rejected).toEqual([{ id: opId, code: 'policy' }]);
    expect((await syncPullAll(f.page.ownerSync, 'control')).some(item => item.id === opId)).toBe(false);
  } finally { await f.close(); }
});
