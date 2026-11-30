import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { attachFrontierCloser, signsFrontier } from '../../tools/cli/lib/frontier-closer.mjs';
import { preparePublication } from '../../session/publication.mjs';

async function page({ signer } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false,
    admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: signer ?? device.identity.publicKey } }],
  });
  return createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
}

async function publish(session) {
  const release = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><title>v1</title>') }]);
  const op = await session.submit({ visibility: 'public', updates: [{ topic: '$publications', input: {
    action: 'publish', entry: 'index.html', files: release.files, treeRoot: release.treeRoot } }] });
  assert.equal((await op.materialized()).outcome, 'accepted');
  return (await session.query('$publications', {})).value.current;
}

test('the frontier signer closes history over a published release, so it becomes servable', async () => {
  const session = await page();
  try {
    assert.equal(signsFrontier(session), true);
    const release = await publish(session);
    assert.equal(session.admission.status().closedThroughMs, null);
    const closer = attachFrontierCloser(session);
    const closed = await closer.closeNow();
    closer.close();
    assert.ok(closed && closed.closedThroughMs >= BigInt(release.timestampMs));
    assert.ok(session.admission.status().closedThroughMs >= BigInt(release.timestampMs));
    assert.equal(session.admission.opStatus(release.opId), 'finalized');
    // Nothing new published: no further checkpoint.
    assert.equal(await attachFrontierCloser(session).closeNow(), null);
  } finally { await session.close(); }
});

test('a session that is not the frontier signer never closes history', async () => {
  const session = await page({ signer: 'ab'.repeat(32) });
  try {
    assert.equal(signsFrontier(session), false);
    await publish(session);
    assert.equal(await attachFrontierCloser(session).closeNow(), null);
    assert.equal(session.admission.status().closedThroughMs, null);
  } finally { await session.close(); }
});
