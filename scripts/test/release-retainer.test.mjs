import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createApplicationOwner } from '@chronolog/peer-session/worker';
import { connectApplicationOwner } from '@chronolog/peer-session/browser';
import { attachReleaseRetainer, recoverPublication } from '../../session/publication-blobs.mjs';
import { createSourceOwnerExtensions } from '../../contract/source.mjs';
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

test('chaos flow: deploy before any session, agent starts, three newer releases prune it, the CLI recovers it through the agent', async t => {
  const agent = await page();
  // The CLI attaches to the running agent program; it has no CAS of its own.
  const owner = createApplicationOwner(agent, { extensions: createSourceOwnerExtensions(agent) });
  const channel = new MessageChannel();
  owner.attach(channel.port1);
  const cli = await connectApplicationOwner(channel.port2, { applicationId: agent.applicationId });
  t.after(async () => {
    await cli.detach().catch(() => {});
    await owner.close();
    channel.port1.close();
    channel.port2.close();
    await agent.close();
  });
  const v1 = [
    { path: 'index.html', bytes: encoder.encode('<!doctype html><title>v1</title>') },
    { path: 'chunks/runtime.mjs', bytes: encoder.encode('export const runtime = 1;') },
    { path: 'wasm/sqlite-cas.wasm', bytes: new Uint8Array(200_000).map((_, i) => (i * 17) % 253) },
  ];
  // 1. The setup deploy: signed without a session, files only in the workspace spool.
  const spool = memorySpool(v1);
  const release1 = await deployOnly(agent, v1);
  // 2. The agent program starts and runs its retainer (no peer holds the files as blobs).
  const retainer = attachReleaseRetainer(agent, { spool, fileTimeoutMs: 60_000 });
  const started = Date.now();
  assert.deepEqual(await retainer.retainNow(), { retained: 1, pending: 0 });
  assert.ok(Date.now() - started < 10_000, 'spooled files are retained without waiting on peers for blobs nobody holds');
  // 3. Three newer releases: the host keeps three, so revision 1 is pruned there.
  for (const n of [2, 3, 4]) await deployOnly(agent, [{ path: 'index.html', bytes: encoder.encode(`<!doctype html><title>v${n}</title>`) }]);
  retainer.close();
  // 4. `publication-recover 1` from the attached CLI session, with no host copy.
  const found = (await cli.query('$publications', { revision: 1 })).value;
  assert.equal(found.opId, release1.opId);
  const recovered = await recoverPublication(cli, found);
  assert.equal(recovered.complete, true, `missing: ${recovered.missing.map(f => f.path).join(', ')}`);
  assert.equal(recovered.fromPeers, v1.length);
  assert.deepEqual(recovered.files.map(f => [f.path, sha256(f.bytes)]).sort(), v1.map(e => [e.path, sha256(e.bytes)]).sort());
});

test('a browser-first page: the seeded release keeps the deploy\'s treeRoot, so the agent retains it and a CLI recovers it', async () => {
  // The real path (chaos `history`): `deploy` signs v1 with a treeRoot before genesis; the host
  // seeds that version; the owner's first browser republishes it on-log (finalizeFirstBrowserGenesis)
  // and only the agent's spool holds its bytes. A seeded release without its treeRoot left the
  // retainer nothing to address and every file unrecoverable once the host pruned the version.
  // The kit helper imports @tendriller/core like a published page does: resolve it as the tools do.
  const { register } = await import('node:module');
  register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
    return s.startsWith('@tendriller/core') ? next(s, { ...c, parentURL: ${JSON.stringify(new URL('../../tools/package.json', import.meta.url).href)} }) : next(s, c);
  }`)}`);
  const { finalizeFirstBrowserGenesis } = await import('../../docs/tutorial/shared/helpers/browser-bootstrap.mjs');
  const agent = await page();
  try {
    const v1 = [
      { path: 'index.html', bytes: encoder.encode('<!doctype html><title>chaos-ui-v1</title>') },
      { path: 'assets/engine.wasm', bytes: new Uint8Array(200_000).map((_, i) => (i * 7) % 251) },
    ];
    const deployed = await preparePublication(v1);
    await finalizeFirstBrowserGenesis({ session: agent, opened: { created: true, seededVersion: {
      version: 1, entry: 'index.html', files: deployed.files.map(({ path, hash, size, type }) => ({ path, hash, size, type })), treeRoot: deployed.treeRoot,
    } } });
    const deadline = Date.now() + 10_000;
    let release = null;
    while (!release && Date.now() < deadline) {
      release = (await agent.query('$publications', {})).value?.current ?? null;
      if (!release) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(release?.treeRoot, deployed.treeRoot, 'the seeded on-log release names the deploy\'s tree');
    const retainer = attachReleaseRetainer(agent, { spool: memorySpool(v1) });
    assert.deepEqual(await retainer.retainNow(), { retained: 1, pending: 0 });
    retainer.close();
    // A CLI attached to the agent program recovers it from the agent alone.
    const owner = createApplicationOwner(agent, { extensions: createSourceOwnerExtensions(agent) });
    const channel = new MessageChannel();
    owner.attach(channel.port1);
    const cli = await connectApplicationOwner(channel.port2, { applicationId: agent.applicationId });
    try {
      const found = (await cli.query('$publications', { revision: release.revision })).value;
      const recovered = await recoverPublication(cli, found);
      assert.equal(recovered.complete, true, JSON.stringify(recovered.missing));
      assert.equal(recovered.fromPeers, 2);
    } finally {
      await cli.detach().catch(() => {});
      await owner.close();
      channel.port1.close(); channel.port2.close();
    }
  } finally { await agent.close(); }
});
