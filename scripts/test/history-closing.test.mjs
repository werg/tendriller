import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../session/admission.mjs';
import { closeHistoryOnce, evictClosedHistory, restampExcluded } from '../../session/history-closing.mjs';

const NOTES = `export default { reduce(state, tx) {
  const next = { ...(state && typeof state === 'object' ? state : {}) };
  if (tx.payload && typeof tx.payload.key === 'string') next[tx.payload.key] = tx.payload.value;
  return { ok: true, state: next, events: [] };
} };`;

async function openWritePage() {
  const signerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const visitorDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({
    identity: signerDev.identity, wrapKey: signerDev.wrapKey.publicKey, privateLog: false,
    authority: { mode: 'open', openRead: true, openWrite: true },
    // The member device signs the page's frontier (never the host).
    admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: signerDev.identity.publicKey } }],
    imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const open = device => createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
  return { signer: await open(signerDev), visitor: await open(visitorDev), signerDev, open };
}

const exchange = async (from, to) => to.mergeFacts(await from.exportFacts());
const note = (session, key, authorTimestampMs) => session.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key, value: key } }],
  ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }) }).then(op => op.materialized());

test('the signer closes history on its cadence; a late op before the frontier is excluded everywhere and re-stamped by its author', async () => {
  const { signer, visitor } = await openWritePage();
  try {
    const now = Date.now();
    await note(signer, 'early', BigInt(now - 3 * 3_600_000));
    await exchange(signer, visitor);
    // A device that is not the scheduled signer never closes history.
    assert.equal(await closeHistoryOnce(visitor, { now, lagMs: 3_600_000, cadenceMs: 1 }), null);
    // The visitor writes offline, stamped two hours ago, and has not synced yet.
    await note(visitor, 'late', BigInt(now - 2 * 3_600_000));
    const through = await closeHistoryOnce(signer, { now, lagMs: 3_600_000, cadenceMs: 1 });
    assert.equal(through, BigInt(now - 3_600_000));
    // Within the cadence, nothing more is due.
    assert.equal(await closeHistoryOnce(signer, { now: now + 1_000, lagMs: 3_600_000, cadenceMs: 3_600_000 }), null);

    // Both replicas exchange: the late op sorts before the frontier and the checkpoint does not
    // include it, so both exclude it.
    await exchange(signer, visitor);
    await exchange(visitor, signer);
    const lateId = (await visitor.exportFacts()).publicOps.length && [...visitor.admission.status().excludedOpIds];
    assert.equal(lateId.length, 1, 'the late op is excluded on the visitor');
    assert.equal(signer.admission.opStatus(lateId[0]), 'excluded', 'and on the signer');
    assert.equal(signer.topic('notes')?.late, undefined);

    // Its author re-stamps it after the frontier; it then counts everywhere.
    const restamped = await restampExcluded(visitor);
    assert.equal(restamped.length, 1);
    assert.equal((await restampExcluded(visitor)).length, 0, 're-stamped once');
    await restamped[0].materialized();
    await exchange(visitor, signer);
    assert.equal(visitor.topic('notes')?.late, 'late');
    assert.equal(signer.topic('notes')?.late, 'late');
    assert.equal(signer.topic('notes')?.early, 'early');
  } finally {
    await signer.close();
    await visitor.close();
  }
});

test('a device settled on a checkpointed state drops the anonymous ops behind the frontier, keeps members\' ops, and sync still counts them as held', async () => {
  const { signer, visitor, signerDev, open } = await openWritePage();
  // Another device of the signer's identity: it adopts the signer's own bundle, so its frontier settles at once.
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true, managedSigner: signerDev.identity, managedWrapKey: signerDev.wrapKey });
  const replica = await open(device);
  try {
    const now = Date.now();
    await note(signer, 'member', BigInt(now - 3 * 3_600_000));
    await exchange(signer, visitor);
    await note(visitor, 'anonymous', BigInt(now - 3 * 3_600_000 + 5));
    await exchange(visitor, signer);
    assert.equal(await closeHistoryOnce(signer, { now, lagMs: 3_600_000, cadenceMs: 1 }), BigInt(now - 3_600_000));
    assert.equal(await replica.importMaterializedSnapshot(await signer.exportMaterializedSnapshot()), true);
    await exchange(signer, replica);
    const held = replica.factIds('public').ids('');
    // Only once the adopted frontier is persisted (a reopen must not need the ops); the checkpoint
    // writer retries after every sync.
    let evicted = 0;
    for (let i = 0; i < 100 && evicted === 0; i++) { evicted = await evictClosedHistory(replica); if (!evicted) await new Promise(r => setTimeout(r, 20)); }
    assert.equal(evicted, 1);
    const after = new Set(replica.factIds('public').ids(''));
    const dropped = held.filter(id => !after.has(id));
    assert.equal(dropped.length, 1);
    assert.ok(replica.syncFactIds('public').has(dropped[0]), 'sync still counts the dropped op as held');
    assert.deepEqual(replica.topic('notes'), signer.topic('notes'));
    assert.equal(replica.topic('notes')?.anonymous, 'anonymous');
    assert.equal(await evictClosedHistory(replica), 0, 'the member\'s op stays');
  } finally {
    await replica.close();
    await signer.close();
    await visitor.close();
  }
});

