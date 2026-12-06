// Declared key groups end to end: labels, person/role members, admission grants, the agent's
// exclusion from a journal, the reader's stats access, rotation on removal and the "who can see
// this" label, over real Chronolog sessions and the blind admission host double.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity } from '@chronolog/peer-session';
import { declareLabeledGroup, groupIdForLabel, groupRequests, normalizeGroupDeclaration, declaredGroups, partitionGroupReducers } from '../../session/groups.mjs';
import { deriveReadiness } from '../../session/readiness.mjs';
import { syncPillState } from '../../docs/tutorial/shared/ui/design.mjs';
import { visibilityLabel, visibilityTarget } from '../../docs/tutorial/shared/helpers/visibility.mjs';
import { until, world, owner, relay } from './helpers/admission-world.mjs';

const LWW = { module: 'chronolog/crdt', export: 'lwwMap' };
const reader = { account: { accountId: 'acct_reader', email: null } };
const names = { acct_owner: 'Alice', acct_reader: 'Bob' };
const pkOf = participant => participant.device.identity.publicKey;

test('tendril.json groups: labels, selectors, one group per topic', () => {
  const groups = declaredGroups({ groups: {
    journal: { members: ['owner'], agents: false, topics: ['journal', 'tenth-step'] },
    stats: { members: ['owner', 'account:acct_reader', 'reader'], topics: ['stats'] },
  } });
  assert.deepEqual(groups.journal, { label: 'journal', members: ['owner'], agents: false, topics: ['journal', 'tenth-step'] });
  assert.deepEqual(groups.stats.members, ['account:acct_reader', 'owner', 'role:reader']);
  assert.throws(() => declaredGroups({ groups: { a: { members: ['owner'], topics: ['x'] }, b: { members: ['owner'], topics: ['x'] } } }), { code: 'group_topic_conflict' });
  assert.throws(() => normalizeGroupDeclaration('Bad Label', { members: ['owner'] }), { code: 'group_label_invalid' });
  assert.throws(() => normalizeGroupDeclaration('x', { members: ['everyone'] }), { code: 'group_member_invalid' });
});

test('visibility labels name people, never hidden members', () => {
  const me = { publicKey: 'a'.repeat(3904), accountId: 'acct_owner', agent: false, owner: true, self: true };
  const phone = { publicKey: 'b'.repeat(3904), accountId: 'acct_owner', agent: false, owner: true, self: false };
  const agent = { publicKey: 'c'.repeat(3904), agent: true, owner: true, self: false };
  const bob = { publicKey: 'd'.repeat(3904), accountId: 'acct_reader', agent: false, owner: false, self: false };
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, phone] }), 'Only you');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, phone, bob] }, { names }), 'You and Bob');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, agent, bob] }, { names }), 'You, Bob and your agent');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [{ ...bob, self: true }, { ...me, self: false }, agent] }, { names }), 'You, Alice and the owner\'s agent');
  assert.equal(visibilityLabel({ canRead: false, everyone: false, members: [] }), 'Not shared with you');
  assert.equal(visibilityLabel({ canRead: true, everyone: true, members: [me] }), 'Everyone on this page');
  assert.deepEqual(visibilityTarget({ format: 'chronolog-group-box/v1', registry: '$keys', group: 'e'.repeat(64) }), { group: 'e'.repeat(64) });
});

test('declared groups receive just their reducer imports, including dependencies shared with default topics', async () => {
  const groups = declaredGroups({ groups: {
    journal: { members: ['owner'], topics: ['journal'] },
    stats: { members: ['owner'], topics: ['stats'] },
  } });
  const imports = {
    'app/shared': 'export const value = true;',
    'app/dependency': 'export const privateSchema = 1;',
    'app/public': 'import { value } from "app/shared"; export default { query() { return value; } };',
    'app/journal': 'import { value } from "app/shared"; import { privateSchema } from "app/dependency"; export default { query() { return value ? privateSchema : null; } };',
    'app/stats': 'export default { query() { return 7; } };',
  };
  const topics = { shared: { module: 'app/public' }, journal: { module: 'app/journal' }, stats: { module: 'app/stats' } };
  const split = await partitionGroupReducers({ imports, topics, groups });
  assert.deepEqual(split.defaultTopics, { shared: topics.shared });
  assert.deepEqual(Object.keys(split.defaultImports).sort(), ['app/public', 'app/shared']);
  assert.deepEqual(Object.keys(split.groupReducers.journal.imports), ['app/dependency', 'app/journal', 'app/shared']);
  assert.deepEqual(Object.keys(split.groupReducers.stats.imports), ['app/stats']);
});

test('reconciling an existing group upgrades its module and binding idempotently', async () => {
  const w = await world();
  try {
    const { session, store } = await w.participant({ principal: owner });
    const decl = normalizeGroupDeclaration('journal', { members: ['owner'], topics: ['journal'] });
    const initial = { bindings: { journal: { module: 'app/journal' } }, imports: {
      'app/journal': 'export default { query() { return "before"; } };',
    } };
    const created = await declareLabeledGroup(session, store, decl, initial);
    assert.equal(created.status, 'created');
    assert.equal((await session.query('journal')).value, 'before');
    const changed = { bindings: { journal: { module: 'app/journal', export: 'updated' } }, imports: {
      'app/journal': 'export const updated = { query() { return "after"; } };',
    } };
    assert.equal((await declareLabeledGroup(session, store, decl, changed)).status, 'updated');
    assert.equal((await session.query('journal')).value, 'after');
    assert.equal((await declareLabeledGroup(session, store, decl, changed)).status, 'current');

    const topic = `g.${created.id}.journal`;
    assert.equal((await (await session.seal({ reducers: [topic] })).materialized()).outcome, 'accepted');
    const blocked = await declareLabeledGroup(session, store, decl, initial);
    assert.deepEqual(blocked.blockedBySeals, [topic]);
    assert.equal((await session.query('journal')).value, 'after');
  } finally { await w.close(); }
});

test('a materialized group keeps its legacy label when the application record points to a pending group', async () => {
  const actual = 'a'.repeat(64), pending = 'b'.repeat(64);
  const encode = labels => new TextEncoder().encode(JSON.stringify(labels));
  const records = new Map([
    ['tendriller/group-labels/app', encode({ journal: pending })],
    ['tendriller/group-labels/log', encode({ journal: actual })],
  ]);
  const store = { get: async key => records.get(key) };
  const session = { applicationId: 'app', logId: 'log', groups: { get: id => id === actual } };
  assert.equal(await groupIdForLabel(session, store, 'journal'), actual);
});

test('a journal only the owner reads and stats shared with a reader account: grants, exclusion, rotation, labels', async () => {
  const w = await world();
  try {
    // The agent creates the page; it is the owner's agent (the page's creator).
    // Drive membership changes at each scenario step, as an idle admitted browser would.
    const admissionOptions = { memberIntervalMs: 0 };
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, admissionOptions, genesisOptions: { subject: 'agent' } });
    assert.equal(agent.session.member(signer.publicKey).subject, 'agent');
    const laptop = await w.participant({ principal: owner, admissionOptions });
    await until(async () => { await agent.admission.refresh(); await laptop.admission.refresh(); return laptop.admission.state.phase === 'admitted'; }, 'owner laptop admitted');

    // stats: the owner (agents included by default) and the reader's account. The agent is one
    // of its members and an administrator, so it creates the group itself.
    const stats = await declareLabeledGroup(agent.session, agent.store, normalizeGroupDeclaration('stats', { members: ['owner', 'account:acct_reader'], topics: ['stats'] }), { bindings: { stats: LWW } });
    assert.equal(stats.status, 'created');
    // journal: the owner's own devices only. The agent must never hold it: it leaves a request.
    const journal = await declareLabeledGroup(agent.session, agent.store, normalizeGroupDeclaration('journal', { members: ['owner'], agents: false, topics: ['journal'] }), { bindings: { journal: LWW } });
    assert.equal(journal.status, 'pending');
    assert.match(journal.note, /owner's next visit/u);
    assert.deepEqual([...journal.recipients].sort(), [pkOf(agent), pkOf(laptop)].sort());
    // Nothing public names a label, a topic or a selector.
    const publicState = JSON.stringify([agent.session.topic('$keys'), agent.session.topic('$reducers'), agent.session.topic('$admission')]);
    for (const word of ['journal', 'stats', 'account:acct_reader']) assert.ok(!publicState.includes(word), `public state names ${word}`);

    // The owner's laptop materializes the journal on its next pass.
    await relay(agent, laptop);
    await until(async () => { await laptop.admission.refresh(); return laptop.session.groups.hasKey(journal.id); }, 'laptop creates the journal');
    assert.deepEqual(laptop.session.groups.policy(journal.id), { label: 'journal', members: ['owner'], agents: false, revision: 0 });
    await until(async () => { await laptop.admission.refresh(); return !groupRequests(laptop.session)[journal.id]; }, 'request resolved');
    await (await laptop.session.command('journal:set', { key: 'd1', value: 'dear diary' })).materialized();
    await (await agent.session.command('stats:set', { key: 'visits', value: 7 })).materialized();
    // Agent never holds `journal` (`agents: false`), yet must stay settled (pendingOperations === 0, fold === 'idle').
    await relay(laptop, agent);
    assert.equal(agent.session.groups.hasKey(journal.id), false);
    assert.equal(agent.session.status.pendingOperations, 0, 'agent must not stay pending on unheld agents:false journal ops');
    assert.equal(deriveReadiness(agent.session).fold, 'idle');

    // The owner's second device (phone) is admitted by the agent BEFORE the laptop comes online
    // to hand off the `agents: false` journal key — exact Daily Anchor phone scenario!
    const phone = await w.participant({ principal: owner, admissionOptions });
    await until(async () => {
      await agent.admission.refresh();
      await relay(agent, phone);
      return phone.admission.state.phase === 'admitted';
    }, 'agent admits phone before laptop grants journal');
    await relay(agent, phone);
    assert.equal(phone.session.groups.hasKey(journal.id), false, 'phone does not hold journal before laptop visits');
    assert.equal(phone.session.status.pendingOperations, 0, 'phone must not stay stuck Catching up… on unheld journal ops');
    assert.equal(deriveReadiness(phone.session).fold, 'idle');
    assert.equal(syncPillState({ ...phone.session.status, extensions: { history: 'current' } }, { online: true }).kind, 'current');
    // Phone authors a shared change while journal is still locked — must remain settled!
    await (await phone.session.command('stats:set', { key: 'from_phone', value: 1 })).materialized();
    assert.equal(phone.session.status.pendingOperations, 0);

    // Now the laptop comes online and grants the journal key automatically; phone unlocks and stays settled.
    await until(async () => {
      await relay(agent, laptop);
      await laptop.admission.refresh(); await agent.admission.refresh();
      await relay(laptop, phone); await relay(agent, phone);
      return phone.admission.state.phase === 'admitted' && phone.session.groups.hasKey(journal.id);
    }, 'phone holds the journal');
    await relay(laptop, phone); await relay(phone, agent);
    assert.deepEqual((await phone.session.query('journal')).value, { d1: 'dear diary' });
    assert.equal(phone.session.status.pendingOperations, 0);
    assert.equal(deriveReadiness(phone.session).fold, 'idle');

    // The reader account (an invitee) reads stats, never the journal, and never stays stuck Catching up…
    const invite = await laptop.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const bob = await w.participant({ principal: reader, admissionOptions });
    await bob.admission.call('admission.redeem', invite.fragment);
    await until(async () => {
      await laptop.admission.refresh(); await agent.admission.refresh();
      await relay(agent, bob); await relay(laptop, bob);
      return bob.admission.state.phase === 'admitted' && bob.session.groups.hasKey(stats.id);
    }, 'reader holds stats');
    await relay(agent, bob);
    assert.deepEqual((await bob.session.query('stats')).value, { visits: 7, from_phone: 1 });
    assert.equal(bob.session.groups.hasKey(journal.id), false);
    assert.equal(bob.session.resolveTopic('journal'), 'journal', 'the reader cannot even resolve the journal');
    assert.equal(bob.session.status.pendingOperations, 0, 'read-only invitee must not stay pending on unheld journal ops');
    assert.equal(deriveReadiness(bob.session).fold, 'idle');
    assert.equal(syncPillState({ ...bob.session.status, extensions: { history: 'current' } }, { online: true }).kind, 'current');

    // Who can see this, per viewer.
    for (const p of [laptop, phone, agent]) { await relay(bob, p); await relay(laptop, p); await relay(agent, p); }
    assert.equal(visibilityLabel(phone.session.groups.visibility('journal'), { names }), 'Only you');
    assert.equal(visibilityLabel(phone.session.groups.visibility('stats'), { names }), 'You, Bob and your agent');
    assert.equal(visibilityLabel(bob.session.groups.visibility('stats'), { names }), 'You, Alice and the owner\'s agent');
    assert.equal(visibilityLabel(bob.session.groups.visibility('journal'), { names }), 'Not shared with you');
    assert.equal(visibilityLabel(agent.session.groups.visibility('journal'), { names }), 'Not shared with you');
    assert.equal(visibilityLabel(bob.session.groups.visibility('messages'), { names }), 'Everyone on this page');

    // Removing the reader's account from stats: planned first, then a rotation that leaves Bob out.
    const narrower = normalizeGroupDeclaration('stats', { members: ['owner'], topics: ['stats'] });
    const planned = await declareLabeledGroup(agent.session, agent.store, narrower);
    assert.equal(planned.status, 'planned');
    assert.deepEqual(planned.plan.remove, [pkOf(bob)]);
    const before = agent.session.groups.currentEpoch(stats.id);
    assert.equal(agent.session.groups.policy(stats.id).members.includes('account:acct_reader'), true, 'nothing changed before apply');
    const applied = await declareLabeledGroup(agent.session, agent.store, narrower, { apply: true });
    assert.equal(applied.status, 'updated');
    assert.equal(agent.session.groups.currentEpoch(stats.id), before + 1);
    await relay(agent, bob);
    assert.equal(bob.session.groups.hasKey(stats.id, before + 1), false, 'the reader lacks the new stats key');
    await relay(agent, phone);
    assert.equal(phone.session.groups.hasKey(stats.id, before + 1), true);
    // Writing on the new stats epoch must not leave removed reader Bob stuck pending!
    await (await phone.session.command('stats:set', { key: 'after_rotate', value: 9 })).materialized();
    await relay(phone, bob);
    assert.equal(bob.session.status.pendingOperations, 0, 'rotated-out reader must not stay pending on new epoch ops');
    assert.equal(deriveReadiness(bob.session).fold, 'idle');

    // The agent never held the journal key, at any epoch.
    await relay(laptop, agent); await relay(phone, agent);
    assert.equal(agent.session.groups.hasKey(journal.id), false);
    assert.equal(agent.session.groups.key(journal.id, 0), null);
    // Revocation is immediate. The returning laptop rotates the journal.
    const removal = await agent.admission.call('admission.remove', pkOf(phone));
    assert.equal(removal.removed, pkOf(phone));
    assert.equal(agent.session.isReader(pkOf(phone)), false);
    assert.deepEqual(removal.pendingRotations, [journal.id]);
    await relay(agent, laptop);
    await until(async () => { await relay(agent, laptop); await laptop.admission.refresh(); await relay(laptop, agent); await agent.admission.refresh(); return agent.session.groups.currentEpoch(journal.id) >= agent.session.groups.get(journal.id).minimumWriteEpoch; }, 'laptop repaired the journal');
    assert.equal(agent.session.groups.hasKey(journal.id), false, 'still never held');
  } finally { await w.close(); }
});

test('shipped knowledge template declares the owner-only personal group (agents: false)', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../../test/fixtures/templates/knowledge/template.json', import.meta.url), 'utf8'));
  const groups = declaredGroups(manifest);
  assert.deepEqual(groups.personal, { label: 'personal', members: ['owner'], agents: false, topics: ['personal'] });
  const domain = await import('../../test/fixtures/templates/knowledge/domain.mjs');
  assert.ok(domain.topics.personal && domain.topics.memory, 'knowledge domain defines both shared memory and owner-only personal topics');
});

test('source topic in a declared non-default group encrypts blobs under that group and resolvePublicationGroup resolves labels fail-closed', async () => {
  const { createSourceRepo, SOURCE_BINDING } = await import('../../contract/source.mjs');
  const { resolvePublicationGroup } = await import('../../tools/cli/lib/templates.mjs');
  const w = await world();
  try {
    const signer = await createSigningIdentity();
    const agent = await w.participant({ principal: { agent: { publicKey: signer.publicKey } }, subject: 'agent', signer, genesisOptions: { subject: 'agent' } });
    const invite = await agent.admission.call('admission.invite', { binding: { kind: 'open' }, role: 'reader' });
    const bob = await w.participant({ principal: reader });
    await bob.admission.call('admission.redeem', invite.fragment);
    await until(async () => {
      await agent.admission.refresh();
      await relay(agent, bob);
      return bob.admission.state.phase === 'admitted';
    }, 'bob admitted to default');

    const ownerDecl = normalizeGroupDeclaration('owner', { members: ['owner'], topics: ['source'] });
    const ownerGroup = await declareLabeledGroup(agent.session, agent.store, ownerDecl, { bindings: { source: SOURCE_BINDING } });
    assert.equal(ownerGroup.status, 'created');

    // resolvePublicationGroup maps declared labels to opaque 64-hex ids and fails closed on unknown labels.
    assert.equal(await resolvePublicationGroup(agent.session, 'default'), 'default');
    assert.equal(await resolvePublicationGroup(agent.session, ownerGroup.id), ownerGroup.id);
    assert.equal(await resolvePublicationGroup(agent.session, 'owner'), ownerGroup.id);
    await assert.rejects(() => resolvePublicationGroup(agent.session, 'nonexistent'), err => err?.code === 'group_unknown');

    // createSourceRepo recognizes `source` in the declared `owner` group, does not rebind it to default,
    // and encrypts every source blob under `ownerGroup.id` so default-only reader Bob cannot decrypt it.
    const repo = createSourceRepo(agent.session);
    const initRes = await repo.init();
    assert.equal(initRes.created, false, 'source already bound inside owner group');
    assert.equal(agent.session.topic('chronolog.reducers.default')?.topics?.source, undefined, 'source never enters default partition');
    const committed = await repo.commit({ branch: 'main', message: 'owner-only source', files: { 'secret.txt': 'only owner reads this' } });
    assert.ok(committed.sha);
    assert.equal(new TextDecoder().decode((await repo.read(committed.sha, 'secret.txt')).bytes), 'only owner reads this');

    await relay(agent, bob);
    const bobRepo = createSourceRepo(bob.session);
    const bobRefs = await bobRepo.refs();
    assert.deepEqual(bobRefs.refs, [], 'default-only reader sees no owner-group source refs');

    // Reconciling a changed keysPolicy (visible -> from-join) updates the on-log group policy instead of reporting current.
    const fromJoinDecl = normalizeGroupDeclaration('owner', { members: ['owner'], topics: ['source'], policy: { history: 'from-join' } });
    const updated = await declareLabeledGroup(agent.session, agent.store, fromJoinDecl, { bindings: { source: SOURCE_BINDING } });
    assert.equal(updated.status, 'updated');
    assert.equal(agent.session.groups.get(ownerGroup.id)?.policy?.history, 'from-join');

    // source.publication() and source.branches() recognize encrypted private releases + derivation provenance.
    const { publishPrivateRelease } = await import('../../session/private-publication.mjs');
    const { derivation } = await repo.derivation({ ref: committed.sha });
    const privRel = await publishPrivateRelease(agent.session, {
      files: [{ path: 'app.mjs', bytes: new TextEncoder().encode('export default 1;\n') }],
      entry: 'app.mjs',
      group: ownerGroup.id,
      branch: 'main',
      derivation,
      runtime: 'tendriller-private-page-build/v1',
    });
    const pubStatus = await repo.publication({ branch: 'main' });
    assert.equal(pubStatus.published?.visibility, 'private');
    assert.equal(pubStatus.published?.group, ownerGroup.id);
    assert.equal(pubStatus.published?.treeRoot, privRel.treeRoot);
    assert.equal(pubStatus.published?.derivation, derivation);
    assert.equal(pubStatus.drift, false);
    const branchList = await repo.branches();
    const mainEntry = branchList.branches.find(b => b.name === 'main');
    assert.equal(mainEntry?.published?.visibility, 'private');
    assert.equal(mainEntry?.published?.group, ownerGroup.id);
  } finally { await w.close(); }
});
