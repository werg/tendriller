import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, decodeRecord, decodeSignedOperation, inspectBranch, openApplicationDevice, verifySignedOperation } from '@chronolog/peer-session';
import { MemoryBytesStore, computeCasHash, replayBlindHostControl } from '@chronolog/peer-session/kernel';
import { createPageGenesis, openPageGenesis } from '../../session/admission.mjs';
import { controlDependencies, createPageFork, followParent, forkPage, initializePageFork, mergePages, validatePageFork, previewPageMerge } from '../../session/branches.mjs';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';

const app = 'ab'.repeat(32), hostKey = 'cd'.repeat(1952);
const code = `export default { reduce(state, tx) { return { ok: true, state: { value: tx.payload.value } }; }, query(state) { return state; } };`;

async function fixture({ privateLog = true, keysPolicy, governance = false } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const parent = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
    hostKey: '11'.repeat(1952), accounts: ['parent-owner'], privateLog, keysPolicy,
    ...(governance ? {
      authorityPolicy: { format: 'chronolog-authority/v1', controllers: [device.identity.publicKey], threshold: 1 },
      outbox: { format: 'chronolog-outbox/v1', authority: 'self', channels: ['messages'] },
    } : {}),
    imports: { '@app/value': code }, topics: { value: { module: '@app/value' } } });
  const source = await createApplicationSession({ device, genesis: parent.genesisBytes, casNodes: parent.casNodes,
    ...(parent.epoch0Key ? { epochKeys: new Map([[0, parent.epoch0Key]]) } : {}) });
  await source.submit({ operationId: 'source-value', updates: [{ topic: 'value', input: { value: 'PRIVATE_FORK_VALUE_98234' } }], awaitMaterialized: true });
  const create = options => createPageFork(source, { wrapKey: device.wrapKey.publicKey,
    hostKey, accounts: ['child-owner'], ...options });
  return { device, parent, source, create };
}

test('page fork preserves state and Merkle ancestry while resetting target controls and keeping private state encrypted', async () => {
  const f = await fixture();
  let child;
  try {
    const fork = await f.create({ label: 'Experiment' });
    const info = inspectBranch(fork.genesisBytes);
    assert.equal(info.parentLogId, f.parent.logId);
    assert.equal(info.rootLogId, f.parent.logId);
    assert.equal(info.depth, 1);
    assert.equal(info.mode, 'closed');
    assert.equal(info.sourceCheckpoint.derivation.runtime, 'chronolog/replay/v1');
    assert.notEqual(fork.logId, f.parent.logId);
    assert.notDeepEqual(fork.epoch0Key, f.parent.epoch0Key);
    assert.deepEqual(Object.keys(fork.genesis.initialTopics.$admission.members), [f.device.identity.publicKey]);
    assert.equal(fork.genesis.initialTopics.$admission.admission.hostKey, hostKey);
    assert.deepEqual(fork.genesis.initialTopics.$admission.admission.accounts, ['child-owner']);
    assert.equal(fork.genesis.initialTopics.$publications.format, 'chronolog-publications/v2');
    assert.deepEqual(fork.genesis.initialTopics.$publications.branches, {});
    assert(!Object.hasOwn(fork.genesis.initialTopics, 'value'));
    assert(!Buffer.from(fork.genesisBytes).includes(Buffer.from('PRIVATE_FORK_VALUE_98234')));
    assert(fork.casNodes.filter(node => node.partition === 'public').every(node => !Buffer.from(node.bytes).includes(Buffer.from('PRIVATE_FORK_VALUE_98234'))));
    const target = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: f.device.identity, managedWrapKey: f.device.wrapKey });
    child = await createApplicationSession({ device: target, genesis: fork.genesisBytes, casNodes: fork.casNodes,
      epochKeys: new Map([[0, fork.epoch0Key]]) });
    await child.initializeBranchKeys(fork.groupEpochKeys, { operationId: 'initialize-fork' });
    assert.deepEqual(child.topic('value'), { value: 'PRIVATE_FORK_VALUE_98234' });
    assert.deepEqual(f.source.topic('value'), { value: 'PRIVATE_FORK_VALUE_98234' });
    assert.throws(() => validatePageFork({ ...fork, parentLogId: 'ee'.repeat(32) }), { code: 'PAGE_FORK_IDENTITY_MISMATCH' });
    assert.throws(() => validatePageFork({ ...fork, rootLogId: 'ee'.repeat(32) }), { code: 'PAGE_FORK_IDENTITY_MISMATCH' });
  } finally { await child?.close(); await f.source.close(); }
});

test('closed forks of a public page can keep their new application writes encrypted', async () => {
  const f = await fixture({ privateLog: false });
  try {
    const fork = await f.create({ privateLog: true });
    assert.equal(fork.genesis.privateLog, true);
    assert.ok(fork.epoch0Key);
    assert.equal(Object.hasOwn(fork.genesis.initialTopics, 'value'), false);
    const clean = await f.create({ privateLog: true, resetApplicationState: true });
    assert.ok(clean.genesis.initialTopics.$reducers.topics.value);
  } finally { await f.source.close(); }
});

test('open page branches grant only parent application topics and preview retains original signed identity', async () => {
  const f = await fixture({ privateLog: false });
  try {
    const fork = await f.create({ mode: 'open' });
    assert.equal(inspectBranch(fork.genesisBytes).sourceCheckpoint.derivation.runtime, 'chronolog/replay/v1');
    const rule = fork.genesis.initialTopics.$admission.logTargets.sources[0];
    assert.equal(rule.logId, f.parent.logId);
    assert(rule.topics.includes('value'));
    assert(rule.topics.every(topic => !topic.startsWith('$')));
    const preview = await previewPageMerge(f.source);
    assert.equal(preview.rows.length, 1);
    assert.equal(preview.rows[0].logId, f.parent.logId);
    assert.equal(preview.rows[0].operationId, 'source-value');
    assert.equal(preview.rows[0].author, f.device.identity.publicKey);
    assert.deepEqual(preview.rows[0].topics, ['value']);
  } finally { await f.source.close(); }
});

test('fork initialization replays pinned authority/outbox control with the owned SQLite runtime and retains exact intent after a lost reply', async () => {
  const f = await fixture({ governance: true });
  try {
    assert.equal(typeof f.parent.genesis.initialTopics.$reducers.runtime.builtins['chronolog:sqlite'], 'string');
    const prepared = await f.create();
    const store = new MemoryBytesStore();
    let hosted = null, requests = 0, upload;
    const peers = {
      async application() { return { selection: { id: app }, genesis: hosted, hostAttestationKey: hostKey, admissionAccounts: ['child-owner'] }; },
      async initialize(input) {
        requests++; upload = input;
        const cached = decodeRecord(await store.get(`tendriller/admission/genesis/${app}`));
        assert.equal(cached.initialized, false);
        assert.deepEqual(cached.genesisBytes, prepared.genesisBytes);
        hosted = input.genesis;
        throw Object.assign(Error('lost reply'), { code: 'NETWORK' });
      },
    };
    await assert.rejects(initializePageFork({ store, peers, applicationId: app, prepared }), { code: 'NETWORK' });
    const recovered = await initializePageFork({ store, peers, applicationId: app, prepared });
    assert.equal(requests, 1);
    assert.equal(recovered.logId, prepared.logId);
    const publicHashes = new Set(prepared.casNodes.filter(node => node.partition === 'public').map(node => node.hash));
    assert(upload.casNodes.every(node => publicHashes.has(node.hash)));
    const cached = decodeRecord(await store.get(`tendriller/admission/genesis/${app}`));
    assert.equal(cached.initialized, true);
    assert.deepEqual(cached.epoch0Key, prepared.epoch0Key);
    assert.deepEqual(cached.groupEpochKeys, prepared.groupEpochKeys);
    const reopened = await openPageGenesis({ store, applicationId: app, identity: f.device.identity, wrapKey: f.device.wrapKey,
      peers: { async application() { throw Error('offline'); } }, create: false });
    assert.equal(reopened.logId, prepared.logId);
    assert.deepEqual(reopened.genesisBytes, prepared.genesisBytes);
  } finally { await f.source.close(); }
});

test('fork bootstrap carries freshly created TreeKEM nodes and bounds unrelated source CAS', async () => {
  const f = await fixture({ keysPolicy: { distribution: 'tree' } });
  let child;
  try {
    const prepared = await f.create();
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: f.device.identity, managedWrapKey: f.device.wrapKey });
    child = await createApplicationSession({ device, genesis: prepared.genesisBytes, casNodes: prepared.casNodes,
      epochKeys: new Map([[0, prepared.epoch0Key]]) });
    await child.initializeBranchKeys(prepared.groupEpochKeys);
    await child.rotateEpoch();
    const facts = await child.exportFacts();
    const before = new Set(prepared.casNodes.map(node => node.hash));
    const fresh = facts.casNodes.filter(node => node.partition === 'public' && !before.has(node.hash));
    assert(fresh.length > 0, 'tree group initialization writes fresh public CAS');
    const unrelated = Array.from({ length: 160 }, (_, i) => {
      const bytes = new TextEncoder().encode(`unrelated historical CAS ${i}`);
      return { hash: computeCasHash(bytes), bytes, partition: 'public' };
    });
    let uploaded;
    const peers = {
      async application() { return { selection: { id: app }, genesis: null }; },
      async initialize(input) { uploaded = input; return { selection: { id: app }, genesis: input.genesis }; },
    };
    await initializePageFork({ store: device.store, peers, applicationId: app, prepared,
      publicOps: facts.publicOps, casNodes: [...facts.casNodes, ...unrelated] });
    assert(uploaded.casNodes.length <= 128);
    assert(uploaded.publicOps.length > 0 && uploaded.publicOps.length <= 32);
    const hashes = new Set(uploaded.casNodes.map(node => node.hash));
    const group = child.keysState().groups.default;
    const treeRef = group.epochs[String(group.currentEpoch)].treeRef;
    assert.equal(typeof treeRef, 'string');
    assert(hashes.has(treeRef.slice('cas:sha256-'.length)), 'fresh key-tree root is in the first host replay');
    assert(fresh.some(node => hashes.has(node.hash)));
    assert(unrelated.every(node => !hashes.has(node.hash)), 'unreachable history never displaces bootstrap nodes');
    const verified = await Promise.all(uploaded.publicOps.map(async record => verifySignedOperation(decodeSignedOperation(authorityRecordBytes(record)))));
    const state = await replayBlindHostControl({ genesis: prepared.genesis,
      publicOps: verified.map(({ core, opId }) => ({ core, opId, verified: true })),
      publicCasNodes: uploaded.casNodes.map(node => ({ hash: node.hash, bytes: Uint8Array.from(Buffer.from(node.bytes, 'hex')) })) });
    assert.equal(state.pendingDependencies.length, 0);
    const cached = decodeRecord(await device.store.get(`tendriller/admission/genesis/${app}`));
    assert(unrelated.every(node => cached.casNodes.some(saved => saved.hash === node.hash)), 'all supplied facts remain durable locally');
  } finally { await child?.close(); await f.source.close(); }
});

for (const privateLog of [false, true]) test(`fork bootstrap reads only needed execution paths from a large ${privateLog ? 'private control' : 'public application'} history`, { timeout: 60_000 }, async () => {
  const f = await fixture({ privateLog });
  let child;
  try {
    const sourceMember = f.source.topic('$admission').members[f.device.identity.publicKey];
    for (let index = 0; index < 80; index++) {
      const update = privateLog
        ? { topic: '$admission', input: { action: 'setMember', member: sourceMember } }
        : { topic: 'value', input: { value: `revision ${index}` } };
      const operation = await f.source.submit({ visibility: 'public', updates: [update], operationId: `source-prefix-${index}` });
      assert.equal((await operation.materialized()).outcome, 'accepted');
    }
    const checkpoint = await f.source.checkpoint();
    const execution = await f.source.exportCasNodes([checkpoint.snapshot.executionState.public.slice('cas:sha256-'.length)], false,
      { subgraph: true, maxNodes: 4096, maxBytes: 8 * 1024 * 1024 });
    assert(execution.length > 16, 'the source execution graph spans many CAS nodes');
    const prepared = await f.create();
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: f.device.identity, managedWrapKey: f.device.wrapKey });
    child = await createApplicationSession({ device, genesis: prepared.genesisBytes, casNodes: prepared.casNodes,
      ...(privateLog ? { epochKeys: new Map([[0, prepared.epoch0Key]]) } : {}) });
    if (privateLog) await child.initializeBranchKeys(prepared.groupEpochKeys);
    const control = await child.submit({ visibility: 'public', operationId: 'first-child-control', updates: [{
      topic: '$admission', input: { action: 'setMember', member: child.topic('$admission').members[device.identity.publicKey] },
    }] });
    assert.equal((await control.materialized()).outcome, 'accepted');
    const facts = await child.exportPublicControlFacts();
    let uploaded;
    const peers = {
      async application() { return { selection: { id: app }, genesis: null }; },
      async initialize(input) { uploaded = input; return { selection: { id: app }, genesis: input.genesis }; },
    };
    await initializePageFork({ store: device.store, peers, applicationId: app, prepared,
      publicOps: facts.publicOps, casNodes: facts.casNodes });
    assert(uploaded.casNodes.length <= 128);
    assert(uploaded.publicOps.length > 0);
    const sourceExecution = new Set(execution.map(node => node.hash));
    assert(uploaded.casNodes.filter(node => sourceExecution.has(node.hash)).length < execution.length,
      'the upload carries only the source execution paths the fork needs');
    const verified = await Promise.all(uploaded.publicOps.map(async record => verifySignedOperation(decodeSignedOperation(authorityRecordBytes(record)))));
    const result = await replayBlindHostControl({ genesis: prepared.genesis,
      publicOps: verified.map(({ core, opId }) => ({ core, opId, verified: true })),
      publicCasNodes: uploaded.casNodes.map(node => ({ hash: node.hash, bytes: Uint8Array.from(Buffer.from(node.bytes, 'hex')) })) });
    assert.deepEqual(result.pendingDependencies, []);
    assert(result.outcomes.every(outcome => outcome.outcome === 'accepted'));
  } finally { await child?.close(); await f.source.close(); }
});

test('fork initialization refuses a different host genesis and never overwrites a cached target', async () => {
  const f = await fixture();
  try {
    const prepared = await f.create(), other = await f.create();
    const store = new MemoryBytesStore();
    const peers = { async application() { return { selection: { id: app }, genesis: authorityRecord(other.genesisBytes) }; },
      async initialize() { throw Error('must not initialize an occupied host'); } };
    await assert.rejects(initializePageFork({ store, peers, applicationId: app, prepared }), { code: 'PAGE_FORK_TARGET_OCCUPIED' });
    assert.equal(decodeRecord(await store.get(`tendriller/admission/genesis/${app}`)).initialized, false);
    await assert.rejects(initializePageFork({ store, peers, applicationId: app, prepared: other }), { code: 'PAGE_FORK_TARGET_OCCUPIED' });
  } finally { await f.source.close(); }
});

async function admittedWriter(f) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const admitted = await f.source.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey,
    reader: true, writer: true, administrator: false, publisher: false, operationId: `admit-${device.identity.publicKey.slice(0, 8)}` });
  assert.equal((await admitted.materialized()).outcome, 'accepted');
  const session = await createApplicationSession({ device, genesis: f.parent.genesisBytes, casNodes: f.parent.casNodes });
  await session.mergeFacts(await f.source.exportFacts());
  return { device, session };
}
const childTarget = device => ({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, hostKey, accounts: ['child-owner'] });

test('only a source administrator carries parent writers into a fork', async () => {
  const f = await fixture({ privateLog: false });
  const writer = await admittedWriter(f);
  try {
    await assert.rejects(forkPage(writer.session, childTarget(writer.device), { mode: 'open', keepParentWriters: true }), { code: 'PAGE_BRANCH_OWNER_REQUIRED' });
    await assert.rejects(forkPage(f.source, childTarget(f.device), { mode: 'closed', starter: 'follow' }), { code: 'PAGE_BRANCH_POLICY_INVALID' });
    const visitorCopy = await forkPage(writer.session, childTarget(writer.device), { mode: 'open' });
    assert.deepEqual(Object.keys(visitorCopy.genesis.initialTopics.$admission.members), [writer.device.identity.publicKey]);
    const owned = await forkPage(f.source, childTarget(f.device), { mode: 'open', keepParentWriters: true });
    assert.equal(owned.genesis.initialTopics.$admission.members[writer.device.identity.publicKey].writer, true);
    assert.equal(owned.genesis.initialTopics.$admission.members[writer.device.identity.publicKey].administrator, false);
    const clean = await forkPage(f.source, childTarget(f.device), { starter: 'clean' });
    assert.equal(clean.genesis.privateLog, true, 'a closed copy is encrypted');
  } finally { await writer.session.close(); await f.source.close(); }
});

test('following the parent drops operations by authors the parent has since removed', async () => {
  const f = await fixture({ privateLog: false });
  const writer = await admittedWriter(f);
  let child;
  try {
    const prepared = await forkPage(f.source, childTarget(f.device), { mode: 'open', keepParentWriters: true });
    const target = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: f.device.identity, managedWrapKey: f.device.wrapKey });
    child = await createApplicationSession({ device: target, genesis: prepared.genesisBytes, casNodes: prepared.casNodes });
    const written = await writer.session.submit({ operationId: 'writer-later', updates: [{ topic: 'value', input: { value: 'BY_REMOVED_WRITER' } }], awaitMaterialized: true });
    await f.source.mergeFacts(await writer.session.exportFacts());
    assert.equal((await f.source.submit({ visibility: 'public', updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: writer.device.identity.publicKey } }],
      operationId: 'remove-writer', awaitMaterialized: true }).then(op => op.materialized())).outcome, 'accepted');
    await f.source.submit({ operationId: 'owner-later', updates: [{ topic: 'value', input: { value: 'BY_OWNER' } }], awaitMaterialized: true });
    const outcome = await followParent(f.source, child);
    assert.deepEqual(outcome.dropped.map(entry => entry.author), [writer.device.identity.publicKey]);
    assert(outcome.dropped.some(entry => entry.opId === written.id));
    assert(outcome.followed.length >= 1);
    await assert.rejects(followParent(child, f.source), { code: 'PAGE_BRANCH_NOT_FOLLOWING' });
  } finally { await child?.close(); await writer.session.close(); await f.source.close(); }
});

test('a dry-run merge leaves the target unchanged', async () => {
  const f = await fixture({ privateLog: false });
  let child;
  try {
    const prepared = await forkPage(f.source, childTarget(f.device), { mode: 'open' });
    const target = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: f.device.identity, managedWrapKey: f.device.wrapKey });
    child = await createApplicationSession({ device: target, genesis: prepared.genesisBytes, casNodes: prepared.casNodes });
    await f.source.submit({ operationId: 'merge-candidate', updates: [{ topic: 'value', input: { value: 'MERGE_ME' } }], awaitMaterialized: true });
    const before = { revision: child.revision().stateRoot, facts: await child.exportFacts(), value: child.topic('value') };
    const reviewed = await mergePages(f.source, child, { dryRun: true });
    assert.equal(reviewed.dryRun, true);
    assert(reviewed.operations.length >= 1);
    assert.ok(reviewed.preview.simulation);
    const after = { revision: child.revision().stateRoot, facts: await child.exportFacts(), value: child.topic('value') };
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.value, before.value);
    assert.equal(after.facts.publicOps.length, before.facts.publicOps.length);
    assert.equal(after.facts.encryptedEnvelopes.length, before.facts.encryptedEnvelopes.length);
    // Chronolog's previewBranchMerge itself stores the content-addressed replay history it
    // simulates (unreferenced CAS, no state); mergePages imports no source history for a dry run.
    await assert.rejects(mergePages(f.source, child, {}), { code: 'PAGE_MERGE_OPERATION_REQUIRED' });
  } finally { await child?.close(); await f.source.close(); }
});

test('fork initialization asks CAS only for CAS dependencies; ops waiting for history are deferred, unknown kinds fail closed', () => {
  const hash = 'a'.repeat(64), op = 'b'.repeat(64), other = 'c'.repeat(64);
  assert.deepEqual(controlDependencies([`cas/${hash}`, `module/${other}`, `sqlite/${hash}`]), { hashes: [hash, other, hash], waiting: [] });
  assert.deepEqual(controlDependencies([`history/${op}`, `excluded/${other}`, `cas/${hash}`]),
    { hashes: [hash], waiting: [{ kind: 'history', opId: op }, { kind: 'excluded', opId: other }] });
  for (const bad of [`frontier/${hash}`, 'cas/not-hex', hash]) {
    assert.throws(() => controlDependencies([bad]), { code: 'PAGE_FORK_CONTROL_DEPENDENCY_UNKNOWN' });
  }
});
