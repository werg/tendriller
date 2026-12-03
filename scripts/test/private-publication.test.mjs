// Private releases (session/private-publication.mjs): a key group's release is that group's
// private content under the one publications reducer (`chronolog.publications.<group>`), its
// ciphertext retained by the host through public `$publications` retain.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApplicationSession, createLogGenesis, openApplicationDevice, privatePublicationsTopic } from '@chronolog/peer-session';
import { MemoryBytesStore, verifyClaim } from '@chronolog/peer-session/kernel';
import { createBytesStoreCasMirrorStore, createCasMirrorClient, createCasMirrorHandler } from '@chronolog/peer-session/mirror';
import {
  attachPrivateReleaseKeeper, collectDecryptedPublications, openPrivateRelease, privateReleaseRoots, privateReleaseTreeRoot,
  publishPrivateRelease, republishPrivateReleases, resolveEncryptedBranch,
} from '../../session/private-publication.mjs';

const enc = s => new TextEncoder().encode(s);
const dec = b => new TextDecoder().decode(b);

/** An HTTP CAS mirror (the host's role) whose every stored node the test can inspect. */
async function startMirror() {
  const bytes = new MemoryBytesStore();
  const stored = new Map();
  const store = createBytesStoreCasMirrorStore(bytes);
  const putNode = store.putNode.bind(store);
  store.putNode = async (hash, node) => { stored.set(hash, node); return putNode(hash, node); };
  const handler = createCasMirrorHandler({ store, allowWrites: true });
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const out = await handler(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}) }));
      res.statusCode = out.status;
      out.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(new Uint8Array(await out.arrayBuffer()));
    })();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, stored, client: createCasMirrorClient(url), close: () => new Promise(resolve => server.close(resolve)) };
}

async function page() {
  const [admin, member, other] = await Promise.all([0, 1, 2].map(() => openApplicationDevice({ store: new MemoryBytesStore(), create: true })));
  const gen = await createLogGenesis({
    privateLog: true,
    creator: { publicKey: admin.identity.publicKey, wrapKey: admin.wrapKey.publicKey, administrator: true, writer: true, reader: true },
    members: [member, other].map(d => ({ publicKey: d.identity.publicKey, wrapKey: d.wrapKey.publicKey, writer: true, reader: true })),
  });
  const agent = await createApplicationSession({ device: admin, genesis: gen.genesisBytes, casNodes: gen.casNodes, epochKeys: new Map([[0, gen.epoch0Key]]) });
  return { gen, agent, member, other, signer: admin.identity };
}

const reader = (gen, device, mirrorUrl) => createApplicationSession({
  device, genesis: gen.genesisBytes, casNodes: gen.casNodes.filter(n => n.partition === 'public'), ...(mirrorUrl ? { casMirrors: [mirrorUrl] } : {}),
});

const APP = [
  { path: 'app.html', bytes: enc('<!doctype html><h1>Top Secret Clinic Notes</h1>') },
  { path: 'app.mjs', bytes: enc('export function mount(root) { root.textContent = "Private App"; }') },
  { path: 'app.css', bytes: enc('body { color: #123456 }') },
  { path: 'media/scan.bin', bytes: new Uint8Array(700_000).map((_, i) => (i * 31) % 251) },
];

describe('private releases', () => {
  it('publishes a group release a member opens from the host mirror alone; the host sees no names or plaintext', async () => {
    const mirror = await startMirror();
    const { gen, agent, member } = await page();
    let sMember;
    try {
      await agent.rotateEpoch();
      const published = await publishPrivateRelease(agent, {
        files: APP, entry: 'app.mjs', css: ['app.css'], params: { title: 'Top Secret Clinic Notes' }, mirror: mirror.client,
      });
      assert.equal(published.revision, 1);

      // The host holds only ciphertext: no plaintext, no paths, no params.
      assert.ok(mirror.stored.size > APP.length);
      for (const node of mirror.stored.values()) {
        const text = dec(node);
        for (const leak of ['Top Secret', 'Private App', 'app.mjs', 'media/scan.bin', '#123456', 'tendril-release.json']) {
          assert.equal(text.includes(leak), false, `host node leaks ${leak}`);
        }
      }
      // Public `$publications` names only opaque roots under an opaque key.
      const retained = agent.topic('$publications').retained;
      assert.deepEqual(Object.keys(retained), [published.retainKey]);
      assert.deepEqual(retained[published.retainKey].sets.at(-1), published.roots);
      assert.equal(JSON.stringify(agent.topic('$publications')).includes('app.mjs'), false);

      // A member with no peer reads it from the mirror.
      sMember = await reader(gen, member, mirror.url);
      await sMember.mergeFacts(await agent.exportFacts({ includePrivateCas: false }));
      const state = sMember.topic(privatePublicationsTopic('default'));
      const release = state.branches.main.current;
      assert.equal(release.treeRoot, await privateReleaseTreeRoot(release.files));
      assert.deepEqual(privateReleaseRoots(release), published.roots);
      const opened = await openPrivateRelease(sMember, release, { eagerBytes: 1 });
      assert.deepEqual(opened.files.get('app.html').bytes, APP[0].bytes);
      assert.deepEqual(opened.files.get('app.css').bytes, APP[2].bytes);
      assert.equal(opened.entry, 'app.mjs');
      assert.deepEqual(opened.css, ['app.css']);
      assert.equal(opened.params.title, 'Top Secret Clinic Notes');
      assert.equal(dec(opened.files.get('app.mjs').bytes), dec(APP[1].bytes));
      // Large files are read on demand.
      assert.deepEqual(opened.lazy.map(f => f.path), ['media/scan.bin']);
      assert.deepEqual((await opened.readFile('media/scan.bin')).bytes, APP[3].bytes);

      // A release whose files do not rebuild its treeRoot, or whose bytes do not match, is refused.
      const forged = { ...release, files: release.files.map(f => f.path === 'app.mjs' ? { ...f, path: 'evil.mjs' } : f) };
      await assert.rejects(openPrivateRelease(sMember, forged), { code: 'private_release_tree_mismatch' });
      const wrongHash = { ...release, files: release.files.map(f => f.path === 'app.mjs' ? { ...f, hash: '0'.repeat(64) } : f) };
      wrongHash.treeRoot = await privateReleaseTreeRoot(wrongHash.files);
      await assert.rejects(openPrivateRelease(sMember, wrongHash), { code: 'private_content_mismatch' });

      // The next release of the branch keeps the same opaque retention key.
      const next = await publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs', mirror: mirror.client });
      assert.equal(next.retainKey, published.retainKey);
      assert.equal(next.revision, 2);
    } finally {
      await sMember?.close(); await agent.close(); await mirror.close();
    }
  });

  it('after a removal rotates the epoch, the agent republishes and the removed member cannot open the next release', async () => {
    const mirror = await startMirror();
    const { gen, agent, member, other } = await page();
    let sMember, sOther;
    try {
      await agent.rotateEpoch();
      await publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs', mirror: mirror.client });
      sMember = await reader(gen, member, mirror.url);
      sOther = await reader(gen, other, mirror.url);
      const sync = async () => { const facts = await agent.exportFacts({ includePrivateCas: false }); await sMember.mergeFacts(facts); await sOther.mergeFacts(facts); };
      await sync();
      const first = sMember.topic(privatePublicationsTopic('default')).branches.main.current;
      assert.ok((await openPrivateRelease(sMember, first)).files.has('app.mjs'));

      const removed = await agent.removeMember(member.identity.publicKey, { rotateEpoch: true });
      assert.equal((await removed.materialized()).outcome, 'accepted');
      const keeper = attachPrivateReleaseKeeper(agent, { mirror: mirror.client });
      const kept = await keeper.keepNow();
      keeper.close();
      assert.equal(kept.republished, 1);
      assert.deepEqual(await republishPrivateReleases(agent, { mirror: mirror.client }), []);
      await sync();

      const next = sOther.topic(privatePublicationsTopic('default')).branches.main.current;
      assert.notEqual(next.treeRoot, first.treeRoot);
      assert.ok(next.files.every(f => f.content.epoch === agent.currentEpoch('default')));
      // A remaining member opens it; the removed member holds no key for the new epoch.
      assert.equal(dec((await openPrivateRelease(sOther, next)).files.get('app.mjs').bytes), dec(APP[1].bytes));
      await assert.rejects(openPrivateRelease(sMember, next), /CONTENT_READER_REQUIRED|CONTENT_KEY_MISSING/u);
    } finally {
      await sMember?.close(); await sOther?.close(); await agent.close(); await mirror.close();
    }
  });

  it('keeps a pruned release recoverable from the agent after the host dropped its ciphertext', async () => {
    const mirror = await startMirror();
    const { gen, agent, member } = await page();
    let sMember;
    try {
      await agent.rotateEpoch();
      await publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs' });
      const keeper = attachPrivateReleaseKeeper(agent);
      const kept = await keeper.keepNow();
      keeper.close();
      assert.equal(kept.pinned, 4);
      await agent.content.pruneCache?.({ maxBytes: 0 });
      // The host kept nothing (an empty mirror): the member recovers the release from the agent,
      // standing in for its peer link here by serving the agent's local CAS.
      const agentMirror = await (async () => {
        const handler = createCasMirrorHandler({ store: { hasNode: h => agent.cas.has(h, 'public'), getNode: async h => {
          const { encodeCasNode } = await import('@chronolog/peer-session/kernel');
          const node = await agent.cas.get(h, 'public');
          return node ? encodeCasNode(node.bytes, node.links) : null;
        } } });
        const server = createServer((req, res) => { void handler(new Request(`http://x${req.url}`)).then(async out => { res.statusCode = out.status; res.end(new Uint8Array(await out.arrayBuffer())); }); });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
      })();
      try {
        sMember = await reader(gen, member, agentMirror.url);
        await sMember.mergeFacts(await agent.exportFacts({ includePrivateCas: false }));
        const release = sMember.topic(privatePublicationsTopic('default')).branches.main.current;
        assert.equal(dec((await openPrivateRelease(sMember, release)).files.get('app.mjs').bytes), dec(APP[1].bytes));
      } finally {
        await agentMirror.close();
      }
    } finally {
      await sMember?.close(); await agent.close(); await mirror.close();
    }
  });

  it('resolves the participant release: fragment > pk route > confidential subgroup > default', () => {
    const rel = (title, timestampMs = 1000) => ({ current: { opId: '1'.repeat(64), revision: 1, timestampMs, entry: 'app.mjs', treeRoot: `cas:sha256-${'2'.repeat(64)}`, files: [{ path: title }] } });
    const execGroup = 'c'.repeat(64);
    const publicationsByGroup = {
      default: { defaultBranch: 'main', branches: { main: rel('Main'), draft: rel('Draft') }, routes: { 'pk:alice': 'draft' } },
      [execGroup]: { defaultBranch: 'supervisor', branches: { supervisor: rel('Supervisor') }, routes: {} },
    };
    assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfPublicKey: 'bob' }).group, execGroup);
    assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfPublicKey: 'bob', fragmentBranch: 'main' }).branch, 'main');
    const defaultOnly = { default: publicationsByGroup.default };
    assert.equal(resolveEncryptedBranch({ publicationsByGroup: defaultOnly, selfPublicKey: 'alice' }).branch, 'draft');
    assert.equal(resolveEncryptedBranch({ publicationsByGroup: defaultOnly, selfPublicKey: 'carol' }).branch, 'main');
    assert.equal(resolveEncryptedBranch({ publicationsByGroup: {} }), null);
  });

  it('rejects non-hex non-default group identifiers instead of falling back to default', async () => {
    const { agent } = await page();
    try {
      await assert.rejects(
        () => publishPrivateRelease(agent, { files: APP.slice(0, 2), entry: 'app.mjs', group: 'owner' }),
        err => err?.code === 'private_release_group_invalid',
      );
    } finally {
      await agent.close();
    }
  });

  it('keeps the previous private release selected when mirror upload fails and avoids duplicate revisions on retry', async () => {
    const { agent } = await page();
    try {
      await agent.rotateEpoch();
      const goodMirror = { pushSubgraph: async () => true };
      const first = await publishPrivateRelease(agent, { files: APP.slice(0, 2), entry: 'app.mjs', mirror: goodMirror });
      assert.equal(first.revision, 1);

      // Failing mirror: publishPrivateRelease must throw BEFORE updating chronolog.publications.default.
      let uploads = 0;
      const failingMirror = { pushSubgraph: async () => { uploads++; throw new Error('MIRROR_REJECTED'); } };
      for (let attempt = 0; attempt < 4; attempt++) {
        await assert.rejects(
          () => publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs', params: { attempt }, mirror: failingMirror }),
          /MIRROR_REJECTED/u,
        );
      }
      assert.equal(uploads, 4, 'attempted mirror upload before activation');
      const currentAfterFail = (await agent.query(privatePublicationsTopic('default'), { branch: 'main' })).value;
      assert.equal(currentAfterFail.revision, 1, 'failed mirror upload never advances the selected release');
      assert.equal(currentAfterFail.current.treeRoot, first.treeRoot);
      assert.deepEqual(Object.keys(agent.topic('$publications').retained), [first.retainKey]);
      assert.deepEqual(agent.topic('$publications').retained[first.retainKey].sets, [first.roots]);

      // Retrying the exact same release files once the mirror recovers stays at revision 1 (idempotent).
      const retrySame = await publishPrivateRelease(agent, { files: APP.slice(0, 2), entry: 'app.mjs', mirror: goodMirror });
      assert.equal(retrySame.revision, 1);
      // Retrying the new files once the mirror recovers cleanly creates revision 2.
      const second = await publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs', mirror: goodMirror });
      assert.equal(second.revision, 2);
      for (let attempt = 0; attempt < 4; attempt++) {
        assert.equal((await publishPrivateRelease(agent, { files: APP.slice(0, 3), entry: 'app.mjs', mirror: goodMirror })).revision, 2);
      }
      assert.deepEqual(agent.topic('$publications').retained[first.retainKey].sets, [first.roots, second.roots]);
    } finally {
      await agent.close();
    }
  });

  it('signs the source derivation of an encrypted release', async () => {
    const { agent, signer } = await page();
    try {
      const derivation = 'cas:sha256-' + 'a'.repeat(64);
      const published = await publishPrivateRelease(agent, {
        files: APP.slice(0, 2), entry: 'app.mjs', derivation, runtime: 'tendriller-private-page-build/v1', signer,
      });
      const release = (await agent.query(privatePublicationsTopic('default'), { branch: 'main' })).value.current;
      assert.equal(release.derivation, derivation);
      assert.equal(release.claim.payload.outputRef, published.treeRoot);
      assert.equal(release.claim.signer, signer.publicKey);
      assert.equal(verifyClaim(release.claim, 'publication'), true);
    } finally {
      await agent.close();
    }
  });

  it('lets just one first publication activate when two builds finish concurrently', async () => {
    const { agent } = await page();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const slowMirror = { pushSubgraph: async () => { started.resolve(); await finish.promise; return true; } };
    const slow = publishPrivateRelease(agent, { files: APP.slice(0, 2), entry: 'app.mjs', mirror: slowMirror });
    try {
      await Promise.race([started.promise, slow]);
      const fast = await publishPrivateRelease(agent, {
        files: APP.slice(0, 3), entry: 'app.mjs', mirror: { pushSubgraph: async () => true },
      });
      assert.equal(fast.revision, 1);
      finish.resolve();
      await assert.rejects(slow, { code: 'publication_revision_conflict' });
      assert.deepEqual(Object.keys(agent.topic('$publications').retained), [fast.retainKey]);
      assert.equal((await agent.query(privatePublicationsTopic('default'), { branch: 'main' })).value.current.treeRoot, fast.treeRoot);
    } finally {
      finish.resolve();
      await slow.catch(() => {});
      await agent.close();
    }
  });

  it('keeper unpins private release content once it falls out of current + history', async () => {
    const { agent } = await page();
    try {
      await agent.rotateEpoch();
      const unpinned = [];
      const origUnpin = agent.content.unpin?.bind(agent.content);
      agent.content.unpin = async ref => { unpinned.push(ref.id); return origUnpin ? origUnpin(ref) : undefined; };
      await publishPrivateRelease(agent, { files: [{ path: 'app.mjs', bytes: enc('export const main = 1;\n') }], entry: 'app.mjs', branch: 'main' });
      await publishPrivateRelease(agent, { files: [{ path: 'app.mjs', bytes: enc('export const preview = 2;\n') }], entry: 'app.mjs', branch: 'preview' });
      const keeper = attachPrivateReleaseKeeper(agent);
      try {
        const kept = await keeper.keepNow();
        assert.ok(kept.pinned >= 4, 'pinned both main and preview releases');
        // Delete preview branch so its blobs fall out of current + history -> keeper must unpin them.
        await (await agent.submit({
          awaitMaterialized: true,
          updates: [{ topic: privatePublicationsTopic('default'), input: { action: 'deleteBranch', branch: 'preview' } }],
        })).materialized();
        const cleaned = await keeper.keepNow();
        assert.ok(cleaned.unpinned >= 2 || unpinned.length >= 2, 'retired preview blobs were unpinned');
      } finally {
        keeper.close();
      }
    } finally {
      await agent.close();
    }
  });

  it('collectDecryptedPublications skips groups without a held key (provisional snapshot before admission)', async () => {
    const ownerGroup = 'a'.repeat(64);
    const defaultState = { defaultBranch: 'main', branches: { main: { current: { treeRoot: 'cas:sha256-' + '1'.repeat(64), entry: 'app.mjs', files: [] } } } };
    const ownerState = { defaultBranch: 'main', branches: { main: { current: { treeRoot: 'cas:sha256-' + '2'.repeat(64), entry: 'app.mjs', files: [] } } } };
    const held = new Set();
    const session = {
      groups: {
        list: () => [ownerGroup],
        hasKey: g => held.has(g),
      },
      topic: name => {
        if (name === privatePublicationsTopic('default')) return defaultState;
        if (name === privatePublicationsTopic(ownerGroup)) return ownerState;
        return null;
      },
    };
    // Before admission delivers keys, provisional snapshot state must not be advertised.
    assert.deepEqual(await collectDecryptedPublications(session), {});
    // Once default key arrives, only default is returned; unheld subgroup stays hidden.
    held.add('default');
    assert.deepEqual(await collectDecryptedPublications(session), { default: defaultState });
    // Once subgroup key arrives, both are returned.
    held.add(ownerGroup);
    assert.deepEqual(await collectDecryptedPublications(session), { default: defaultState, [ownerGroup]: ownerState });
  });
});

it('retries failed pins and keeps them through an incomplete release inventory', async () => {
  let pinFails = true, queryFails = false, releasePresent = true;
  const released = [], reports = [];
  const ref = { id: 'release-file' };
  const keeper = attachPrivateReleaseKeeper({
    async query() {
      if (queryFails) throw Error('temporarily unavailable');
      const current = { files: [{ content: ref, size: 1 }] };
      return { value: { branches: releasePresent ? { main: { current } } : {} } };
    },
    content: {
      get: async () => new Uint8Array(1),
      async pin() { if (pinFails) throw Error('temporarily unavailable'); },
      async unpin(value) { released.push(value.id); },
    },
  }, { report: entry => reports.push(entry) });
  try {
    const first = await keeper.keepNow();
    assert.equal(first.pinned, 0);
    assert.ok(reports.some(report => report.privateReleasePinFailed));
    // Let the joined initial pass and its queued follow-up finish.
    await new Promise(resolve => setImmediate(resolve));
    pinFails = false;
    assert.equal((await keeper.keepNow()).pinned, 1);
    queryFails = true;
    await keeper.keepNow();
    assert.deepEqual(released, []);
    queryFails = false; releasePresent = false;
    assert.equal((await keeper.keepNow()).unpinned, 1);
    assert.deepEqual(released, [ref.id]);
  } finally { keeper.close(); }
});
