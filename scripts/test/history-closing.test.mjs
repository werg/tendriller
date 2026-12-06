import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis } from '../../session/admission.mjs';
import { closeHistoryOnce, resubmitExcluded } from '../../session/history-closing.mjs';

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
  return { signer: await open(signerDev), visitor: await open(visitorDev), signerDev, visitorDev, open };
}

const exchange = async (from, to) => to.mergeFacts(await from.exportFacts());
const note = (session, key, authorTimestampMs) => session.submit({ visibility: 'public', updates: [{ topic: 'notes', input: { key, value: key } }],
  ...(authorTimestampMs === undefined ? {} : { authorTimestampMs }) }).then(op => op.materialized());

test('the signer closes history on its cadence; a late op before the frontier is excluded everywhere and explicitly re-authored by its author', async () => {
  const fixture = await openWritePage();
  const { signer, visitorDev, open } = fixture;
  let visitor = fixture.visitor;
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

    // Its author explicitly requests a new intent after the frontier; retries retain it.
    const resubmitted = await resubmitExcluded(visitor, lateId[0]);
    const retried = await resubmitExcluded(visitor, lateId[0]);
    assert.equal(retried.id, resubmitted.id, 'an explicit retry keeps the original signed new intent');
    await resubmitted.materialized();
    const retainedBytes = (await visitor.exportFactsById('public', [resubmitted.id])).publicOps;
    await visitor.close();
    visitor = await open(await openApplicationDevice({ store: visitorDev.store }));
    const resumed = await resubmitExcluded(visitor, lateId[0]);
    assert.equal(resumed.id, resubmitted.id, 'restart retries the same durable new intent');
    assert.deepEqual((await visitor.exportFactsById('public', [resumed.id])).publicOps, retainedBytes, 'the signed request is not reconstructed or retimestamped');
    await exchange(visitor, signer);
    assert.equal(visitor.topic('notes')?.late, 'late');
    assert.equal(signer.topic('notes')?.late, 'late');
    assert.equal(signer.topic('notes')?.early, 'early');
  } finally {
    await signer.close();
    await visitor.close();
  }
});

test('a signed closed frontier retains every original for independent replay on another device', async () => {
  const { signer, visitor, signerDev, open } = await openWritePage();
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true, managedSigner: signerDev.identity, managedWrapKey: signerDev.wrapKey });
  const replica = await open(device);
  try {
    const now = Date.now();
    await note(signer, 'member', BigInt(now - 3 * 3_600_000));
    await exchange(signer, visitor);
    await note(visitor, 'anonymous', BigInt(now - 3 * 3_600_000 + 5));
    await exchange(visitor, signer);
    const originals = (await signer.exportFacts()).publicOps;
    await closeHistoryOnce(signer, { now, lagMs: 3_600_000, cadenceMs: 1 });
    assert.equal(await replica.importMaterializedSnapshot(await signer.exportMaterializedSnapshot()), true);
    assert.equal(replica.topic('notes')?.anonymous, undefined, 'same-device seal supplies no state');
    await exchange(signer, replica);
    assert.deepEqual(replica.topic('notes'), signer.topic('notes'));
    const retained = (await replica.exportFacts()).publicOps;
    for (const op of originals) assert.ok(retained.some(value => Buffer.from(value).equals(Buffer.from(op))), 'every original remains transferable');
    assert.equal(replica.topic('notes')?.anonymous, 'anonymous');
  } finally { await replica.close(); await signer.close(); await visitor.close(); }
});
