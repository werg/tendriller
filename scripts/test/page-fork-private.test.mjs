import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice, privateGroupTopic, controlFamilyTopic, DEFAULT_KEY_GROUP } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';
import { createPageFork, decodePageFork, encodePageFork, initializePageFork, initializePageForkPublications, initializePageForkSource } from '../../session/branches.mjs';
import { openPrivateRelease, publishPrivateRelease } from '../../session/private-publication.mjs';
import { createSourceRepo, defaultGitIdentity } from '../../contract/source.mjs';

const hostKey = 'cd'.repeat(1952), encode = text => new TextEncoder().encode(text);
const KEEP = `export default { reduce(state, tx) { return { ok: true, state: { value: tx.payload.value } }; }, query(state) { return state; } };`;
const OMIT = `// PRIVATE_OMITTED_REDUCER_8124\n${KEEP}`;

async function fixture(t) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey, hostKey,
    privateLog: true, privateReducers: true, imports: { 'app/keep': KEEP, 'app/omit': OMIT },
    topics: { keep: { module: 'app/keep' }, omit: { module: 'app/omit' } }, seals: { reducers: ['keep', 'omit'] } });
  const source = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]) });
  t.after(() => source.close());
  await installPrivateReducers(source, created.privateReducerSeed);
  const op = await source.submit({ awaitMaterialized: true, updates: [
    { topic: 'keep', input: { value: 'PRIVATE_KEPT_STATE_8124' } },
    { topic: 'omit', input: { value: 'PRIVATE_OMITTED_STATE_8124' } },
  ] });
  assert.equal((await op.materialized()).outcome, 'accepted');
  const targetStore = new MemoryBytesStore();
  const target = await openApplicationDevice({ store: targetStore, create: true });
  const fork = options => createPageFork(source, { creatorPublicKey: target.identity.publicKey,
    wrapKey: target.wrapKey.publicKey, hostKey, ...options });
  const open = async prepared => {
    const child = await createApplicationSession({ device: target, genesis: prepared.genesisBytes, casNodes: prepared.casNodes,
      epochKeys: new Map([[0, prepared.epoch0Key]]) });
    t.after(() => child.close());
    await child.initializeBranchKeys(prepared.groupEpochKeys, { operationId: `fork-key-${prepared.originHash}` });
    return child;
  };
  return { source, target, targetStore, fork, open };
}

test('modern private page forks select encrypted bindings and seals without publishing omitted code or state', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.source.topic('$reducers').topics).filter(topic => !topic.startsWith('$')), []);
  await assert.rejects(f.fork({ topics: ['keep'], mode: 'open' }), { code: 'BRANCH_PRIVATE_FOLLOW_REQUIRES_TARGET_POLICY' });
  await assert.rejects(f.fork({ topics: ['keep'], privateLog: false }), { code: 'PAGE_FORK_PRIVATE_REDUCERS_REQUIRE_ENCRYPTION' });
  const prepared = await f.fork({ topics: ['keep'] });
  const child = await f.open(prepared);
  assert.deepEqual(child.topic('keep'), { value: 'PRIVATE_KEPT_STATE_8124' });
  assert.equal(child.topic('omit'), null);
  assert.deepEqual(Object.keys(child.topic(controlFamilyTopic('reducers', DEFAULT_KEY_GROUP)).topics), ['keep']);
  assert.deepEqual(Object.keys(child.topic(controlFamilyTopic('seals', DEFAULT_KEY_GROUP)).reducers), ['keep']);
  assert.deepEqual(Object.keys(child.topic('$reducers').topics).filter(topic => !topic.startsWith('$')), []);
  assert.equal(prepared.privatePublicationSeeds, undefined);
  for (const node of prepared.casNodes) assert.equal(Buffer.from(node.bytes).includes(Buffer.from('PRIVATE_OMITTED_REDUCER_8124')), false);
  for (const bytes of [prepared.genesisBytes, ...prepared.casNodes.filter(node => node.partition === 'public').map(node => node.bytes)]) {
    assert.equal(Buffer.from(bytes).includes(Buffer.from('PRIVATE_KEPT_STATE_8124')), false);
    assert.equal(Buffer.from(bytes).includes(Buffer.from('app/keep')), false);
  }
  assert.equal((await (await child.submit({ updates: [{ topic: 'keep', input: { value: 'Child edit' } }], awaitMaterialized: true })).materialized()).outcome, 'accepted');
  assert.deepEqual(f.source.topic('keep'), { value: 'PRIVATE_KEPT_STATE_8124' });
});

test('clean private page forks retain their encrypted reducer and seal while resetting application state', async t => {
  const f = await fixture(t);
  const prepared = await f.fork({ topics: ['keep'], resetApplicationState: true });
  const child = await f.open(prepared);
  assert.equal(child.topic('keep'), null);
  assert.deepEqual(Object.keys(child.topic(controlFamilyTopic('reducers', DEFAULT_KEY_GROUP)).topics), ['keep']);
  assert.deepEqual(Object.keys(child.topic(controlFamilyTopic('seals', DEFAULT_KEY_GROUP)).reducers), ['keep']);
  const op = await child.submit({ updates: [{ topic: 'keep', input: { value: 'First clean edit' } }], awaitMaterialized: true });
  assert.equal((await op.materialized()).outcome, 'accepted');
  assert.deepEqual(child.topic('keep'), { value: 'First clean edit' });
});

test('a selected subgroup keeps its hidden topic and private UI in the fresh recipient group', async t => {
  const f = await fixture(t);
  const { groupId } = await f.source.groups.create({ members: [f.source.identity.publicKey] });
  const topic = privateGroupTopic(groupId, 'vault');
  await (await f.source.updatePrivateReducers({ group: groupId, imports: { 'app/vault': KEEP },
    topics: { [topic]: { module: 'app/vault' } } })).materialized();
  await (await f.source.submit({ updates: [{ topic, input: { value: 'PRIVATE_VAULT_8124' } }], awaitMaterialized: true })).materialized();
  await publishPrivateRelease(f.source, { group: groupId, files: [{ path: 'vault.mjs', bytes: encode('export const vault = true;'), type: 'text/javascript' }], entry: 'vault.mjs' });
  const prepared = decodePageFork(encodePageFork(await f.fork({ topics: [topic], copyPrivatePublications: true })));
  assert.deepEqual(Object.keys(prepared.groupEpochKeys).sort(), ['default', groupId].sort());
  assert.deepEqual(prepared.privatePublicationSeeds.map(seed => seed.group), [groupId]);
  const child = await f.open(prepared);
  assert.deepEqual(child.topic(topic), { value: 'PRIVATE_VAULT_8124' });
  assert.equal(child.topic('keep'), null);
  assert.equal(child.topic(controlFamilyTopic('reducers', DEFAULT_KEY_GROUP)), null);
  assert.deepEqual(Object.keys(child.topic(controlFamilyTopic('reducers', groupId)).topics), [topic]);
  await initializePageForkPublications(child, prepared);
  const release = (await child.query(controlFamilyTopic('publications', groupId), { branch: 'main' })).value.current;
  assert.deepEqual((await openPrivateRelease(child, release)).files.get('vault.mjs').bytes, encode('export const vault = true;'));
  for (const bytes of [prepared.genesisBytes, ...prepared.casNodes.filter(node => node.partition === 'public').map(node => node.bytes)]) {
    assert.equal(Buffer.from(bytes).includes(Buffer.from(topic)), false);
    assert.equal(Buffer.from(bytes).includes(Buffer.from('PRIVATE_VAULT_8124')), false);
  }
});

test('private UI forks re-encrypt for a fresh recipient, retain exact retries and survive a cold reopen', async t => {
  const f = await fixture(t);
  const files = [
    { path: 'app.mjs', bytes: encode('export const title = "PRIVATE_UI_8124";'), type: 'text/javascript' },
    { path: 'app.css', bytes: encode('body{color:rebeccapurple}'), type: 'text/css' },
  ];
  await publishPrivateRelease(f.source, { files, entry: 'app.mjs', css: ['app.css'], params: { title: 'Private fork' } });
  const original = (await f.source.query(controlFamilyTopic('publications', DEFAULT_KEY_GROUP), { branch: 'main' })).value.current;
  const prepared = decodePageFork(encodePageFork(await f.fork()));
  assert.equal(prepared.privatePublicationSeeds.length, 1);
  const child = await f.open(prepared);
  const submit = child.submit.bind(child);
  let lost = false;
  child.submit = async options => {
    const op = await submit(options);
    if (!lost && options.operationId?.startsWith('fork-ui-')) { lost = true; throw Error('Lost private publication reply'); }
    return op;
  };
  await assert.rejects(initializePageForkPublications(child, prepared), /Lost private publication reply/u);
  child.submit = submit;
  await initializePageForkPublications(child, prepared);
  await initializePageForkPublications(child, prepared);
  const state = (await child.query(controlFamilyTopic('publications', DEFAULT_KEY_GROUP), { branch: 'main' })).value;
  assert.equal(state.revision, 1, 'a lost reply and repeated initialization retain the same publication');
  assert.notEqual(state.current.treeRoot, original.treeRoot);
  const opened = await openPrivateRelease(child, state.current);
  assert.equal(opened.params.title, 'Private fork');
  assert.deepEqual(opened.files.get('app.mjs').bytes, files[0].bytes);
  assert.equal(opened.retainKey, prepared.privatePublicationSeeds[0].retainKey);
  assert.equal(child.topic('$publications').retained[opened.retainKey].sets.length, 1);
  const facts = await child.exportFacts();
  let uploaded;
  await initializePageFork({ store: f.targetStore, applicationId: prepared.logId, prepared,
    publicOps: facts.publicOps, casNodes: facts.casNodes, peers: {
      application: async () => ({ selection: { id: prepared.logId }, genesis: null }),
      initialize: async input => { uploaded = input; return { selection: { id: prepared.logId }, genesis: input.genesis }; },
    } });
  const publicBytes = [prepared.genesisBytes, ...facts.casNodes.filter(node => node.partition === 'public').map(node => node.bytes)];
  for (const bytes of publicBytes) assert.equal(Buffer.from(bytes).includes(Buffer.from('PRIVATE_UI_8124')), false);
  assert.equal(JSON.stringify(uploaded).includes('PRIVATE_UI_8124'), false);
  await child.close();
  const coldDevice = await openApplicationDevice({ store: f.targetStore });
  const cold = await createApplicationSession({ device: coldDevice, genesis: prepared.genesisBytes });
  t.after(() => cold.close());
  const coldRelease = (await cold.query(controlFamilyTopic('publications', DEFAULT_KEY_GROUP), { branch: 'main' })).value.current;
  assert.deepEqual((await openPrivateRelease(cold, coldRelease)).files.get('app.mjs').bytes, files[0].bytes);
});

test('a fresh recipient cannot silently inherit encrypted attachments under ancestor keys', async t => {
  const f = await fixture(t);
  const attachment = await f.source.content.put(encode('Private attachment'), { visibility: 'private' });
  await assert.rejects(f.fork({ resourceRoots: [`cas:sha256-${attachment.id}`] }), { code: 'PAGE_FORK_RESOURCE_REKEY_REQUIRED' });
  for (const value of [{ nested: { file: attachment } }, { nested: [`cas:sha256-${attachment.id}`] }]) {
    await (await f.source.submit({ updates: [{ topic: 'keep', input: { value } }], awaitMaterialized: true })).materialized();
    await assert.rejects(f.fork({ topics: ['keep'] }), { code: 'PAGE_FORK_RESOURCE_REKEY_REQUIRED' },
      'automatic JSON reference discovery cannot silently copy an unreadable ancestor attachment');
  }
  const clean = await f.open(await f.fork({ topics: ['keep'], resetApplicationState: true }));
  assert.equal(clean.topic('keep'), null, 'clean copies omit these private attachment references');
});

test('a clean fork transfers private Git history to a new device with unchanged Git SHAs and fresh content keys', async t => {
  const f = await fixture(t), sourceRepo = createSourceRepo(f.source);
  const author = defaultGitIdentity({ name: 'Fork test', email: 'fork@example.test', timestampSec: 1_800_000_000 });
  const first = await sourceRepo.commit({ files: { 'app.mjs': encode('export const message = "PRIVATE_SOURCE_8124";') }, message: 'First source', author, operationId: 'source-first' });
  await sourceRepo.commit({ files: { 'app.mjs': encode('export const message = "PRIVATE_SOURCE_UPDATED_8124";') }, message: 'Second source', author, operationId: 'source-second' });
  const originalRefs = (await sourceRepo.refs()).refs;
  const prepared = decodePageFork(encodePageFork(await f.fork({ resetApplicationState: true })));
  const child = await f.open(prepared), targetRepo = createSourceRepo(child);
  assert.equal(child.topic('keep'), null);
  assert.equal(child.topic('source'), null, 'the source SQL index is rebuilt for the child content scope');
  await initializePageForkSource(child, prepared);
  await initializePageForkSource(child, prepared);
  assert.deepEqual((await targetRepo.refs()).refs.map(({ name, sha }) => ({ name, sha })), originalRefs.map(({ name, sha }) => ({ name, sha })));
  const targetFiles = await targetRepo.readAllFiles('main');
  assert.deepEqual(targetFiles.files.get('app.mjs').bytes, encode('export const message = "PRIVATE_SOURCE_UPDATED_8124";'));
  const before = (await sourceRepo.log()).commits, after = (await targetRepo.log()).commits;
  assert.deepEqual(after.map(commit => commit.sha), before.map(commit => commit.sha));
  assert.equal(after.length, 2);
  assert.notEqual(after[0].treeRef.id, before[0].treeRef.id);
  assert.deepEqual((await targetRepo.readAllFiles(first.sha ?? first.newSha)).files.get('app.mjs').bytes, encode('export const message = "PRIVATE_SOURCE_8124";'));
});
