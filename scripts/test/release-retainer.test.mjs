import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { attachReleaseRetainer, recoverPublication } from '../../session/publication-blobs.mjs';
import { preparePublication } from '../../session/publication.mjs';

const encoder = new TextEncoder();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function page() {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: false,
  });
  return createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes });
}

/** A release signed and submitted the way a deploy does without a session: the op only, no CAS blobs. */
async function deployOnly(session, entries) {
  const release = await preparePublication(entries);
  const op = await session.submit({ visibility: 'public', updates: [{ topic: '$publications', input: {
    action: 'publish', entry: 'index.html', files: release.files, treeRoot: release.treeRoot,
  } }] });
  assert.equal((await op.materialized()).outcome, 'accepted');
  return (await session.query('$publications', {})).value.current;
}

const memorySpool = entries => {
  const map = new Map(entries.map(e => [sha256(e.bytes), e.bytes]));
  return { map, read: async hash => map.get(hash) ?? null, remove: async hash => { map.delete(hash); } };
};

test('a deploy-time release that no peer held as CAS blobs is retained from the spool and recovers complete', async () => {
  const session = await page();
  try {
    const entries = [
      { path: 'index.html', bytes: encoder.encode('<!doctype html><title>v1</title>') },
      { path: 'app.wasm', bytes: new Uint8Array(300_000).map((_, i) => (i * 31) % 251) },
    ];
    const release = await deployOnly(session, entries);
    // Before retention nothing local can recover it (as after the host pruned it).
    assert.equal((await recoverPublication(session, release)).complete, false);

    const spool = memorySpool(entries);
    const retainer = attachReleaseRetainer(session, { spool });
    const result = await retainer.retainNow();
    retainer.close();
    assert.deepEqual(result, { retained: 1, pending: 0 });
    assert.equal(spool.map.size, 0, 'the spool is drained once the files are pinned CAS blobs');

    const recovered = await recoverPublication(session, release);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.fromPeers, 2);
    assert.deepEqual(recovered.files.map(f => [f.path, sha256(f.bytes)]).sort(), entries.map(e => [e.path, sha256(e.bytes)]).sort());
  } finally { await session.close(); }
});

test('a release whose spooled bytes do not rebuild its signed treeRoot is never retained', async () => {
  const session = await page();
  try {
    const entries = [{ path: 'index.html', bytes: encoder.encode('<!doctype html><title>v1</title>') }];
    await deployOnly(session, entries);
    const wrong = { read: async () => encoder.encode('<!doctype html><title>tampered</title>') };
    const retainer = attachReleaseRetainer(session, { spool: wrong });
    assert.deepEqual(await retainer.retainNow(), { retained: 0, pending: 1 });
    retainer.close();
  } finally { await session.close(); }
});
