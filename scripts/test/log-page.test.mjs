// The page log opener (`session/log-page.mjs`) against an in-process page host
// (helpers/log-page-host.mjs): joining, domains, invites, declared groups, agents and keyrings.
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createLogIdentity, createBuiltinRuntime, seedStandardModules, signerId } from '@chronolog/peer-session/log-service';
import { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import { deviceSubjectOf, domainLabel, openGroupLockbox } from '@chronolog/peer-session';
import { accountRoleOf, grantsTo, registersOf } from '../../session/log-grants.mjs';
import { PAGE_HOST_SETTLEMENT, bindPageTopics, standardUpgrades, pageDerive, pageLogDomains, pageRunOptions, pageSettlement, sameStringMap, watchAccountRoles } from '../../session/log-page.mjs';
import { accessOf, admissionExtensions, groupExtensions, guestsOf, setAccess } from '../../session/log-admission.mjs';
import { branchExtensions } from '../../session/publication.mjs';
import { keyFingerprint, normalizeSelector } from '../../session/log-groups.mjs';
import { retireInviteKeyrings } from '../../session/log-invite-keyring.mjs';
import { BASE, imports, openLogPage, pageHost, topics, handKeys } from './helpers/log-page-host.mjs';
import { pageLogHost } from './page-log-fixture.mjs';
import { fake } from './helpers/fake.mjs';

/** The label Chronolog gives a domain a page log declares. @param {object} domain */
const labelOf = domain => domainLabel(/** @type {Parameters<typeof domainLabel>[0]} */ (domain));

test('fresh public access is set in one authority request and survives a cold reopen', async t => {
  const host = pageHost();
  const methods = [];
  const localFetch = host.fetchAs('acct:owner');
  const fetch = (url, init) => {
    methods.push(new URL(url).pathname.split('/').at(-1));
    return localFetch(url, init);
  };
  const options = { base: BASE, imports, topics: { ...topics, board: { ...topics.notes, domain: 'side' } }, privateLog: false, builtins: createBuiltinRuntime(), syncIntervalMs: 0 };
  const { app, background } = await openLogPage({ ...options, store: new MemoryBytesStore(), fetch });
  t.after(() => app.close());
  await background;
  methods.length = 0;
  await setAccess(app, 'write-anonymous', { newlyCreated: true });
  assert.equal(methods.filter(method => method === 'submitAuthorityFact').length, 1);
  assert.equal(accessOf(app), 'write-anonymous');
  assert.deepEqual(guestsOf(app).topics, null);
  assert.deepEqual(grantsTo(registersOf(app), '@signed-in'), ['reader']);
  const cold = await openLogPage({ ...options, store: new MemoryBytesStore(), fetch: host.fetchAs(null) });
  t.after(() => cold.app.close());
  assert.equal(accessOf(cold.app), 'write-anonymous');
  assert.deepEqual(grantsTo(registersOf(cold.app), '@signed-in'), ['reader']);
  assert.deepEqual(grantsTo(registersOf(cold.app), '@anyone', 'domain:side'), ['writer']);
  await assert.rejects(() => setAccess(cold.app, 'read', { newlyCreated: true }));
  assert.equal(accessOf(cold.app), 'write-anonymous');
});

test('the owner creates the page log, a second device of the account joins, a visitor cannot', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const ownerStore = new MemoryBytesStore();
  const first = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal(first.created, true);
  assert.ok(host.logId);
  assert.ok(first.app.isAdministrator());
  assert.deepEqual(first.app.topic('notes'), []);
  const op = await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'hello' } });
  assert.equal((await op.materialized()).outcome, 'accepted');
  assert.equal((await op.finalized()).outcome, 'accepted');

  // The same account on another device: joins with the host's sign-in attestation as owner
  const second = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal(second.created, false);
  assert.equal(second.joined, true);
  await handKeys(first); // delivers the page's group key to the new device
  await second.app.sync();
  assert.deepEqual(second.app.topic('notes').map(n => n.text), ['hello']);
  assert.equal(await second.app.query('notes', { query: 'count' }), 1);

  // Another signed-in account joins with the log's default role (writer)
  const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:guest'), builtins, syncIntervalMs: 0 });
  assert.equal(guest.joined, true);
  assert.ok(guest.app.isWriter());
  assert.ok(!guest.app.isAdministrator());
  await handKeys(first);
  await guest.app.sync();
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'from guest' } })).finalized();
  await first.app.sync();
  assert.deepEqual(first.app.topic('notes').map(n => n.text), ['hello', 'from guest']);

  // A visitor without an account opens outside the log and joins with an invite link
  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0 });
  assert.equal(visitor.app.isMember(), false);
  const ownerAdmission = admissionExtensions(first.app);
  const visitorAdmission = admissionExtensions(visitor.app, { onJoined: visitor.bindTopics });
  assert.equal((await visitorAdmission.methods['admission.state']()).phase, 'waiting-admission');
  const invite = await ownerAdmission.methods['admission.invite']({ role: 'reader', binding: { kind: 'open' } });
  assert.match(invite.fragment, /^invite=[0-9a-f]{64}$/u);
  const listed = await ownerAdmission.methods['admission.state']();
  assert.equal(listed.invites.find(i => i.inviteId === invite.inviteId)?.role, 'reader');
  const joinedState = await visitorAdmission.methods['admission.redeem'](invite.fragment);
  assert.equal(joinedState.phase, 'admitted');
  assert.ok(visitor.app.isReader() && !visitor.app.isWriter());
  // The devices view's role words map to the log's: an administrator invite admits an admin
  const adminInvite = await ownerAdmission.methods['admission.invite']({ role: 'administrator', binding: { kind: 'open' } });
  assert.equal(adminInvite.role, 'administrator');
  await handKeys(first);
  await visitor.app.sync();
  assert.deepEqual(visitor.app.topic('notes').map(n => n.text), ['hello', 'from guest']);
  // The invite was for one use: it shows as used; the owner removes the reader again
  assert.equal((await ownerAdmission.methods['admission.state']()).invites.find(i => i.inviteId === invite.inviteId)?.redemptions, 1);
  await ownerAdmission.methods['admission.remove'](visitor.app.publicKeyHex);
  assert.equal((await ownerAdmission.methods['admission.state']()).members.some(m => m.publicKey === visitor.app.publicKeyHex), false);
  await visitor.app.close();

  // The owner's device reopens from its store
  await first.app.close();
  const again = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal(again.created, false);
  assert.equal(again.joined, false);
  assert.deepEqual(again.app.topic('notes').map(n => n.text), ['hello', 'from guest']);
  for (const s of [again, second, guest]) await s.app.close();
});

test('a topic that names a domain folds in a domain of its own, with the page\'s key', { timeout: 120_000 }, async () => {
  const split = { notes: topics.notes, board: { ...topics.notes, domain: 'side' } };
  assert.deepEqual(pageLogDomains(fake({ topics: split, privateLog: false })).map((d) => [d.domain, labelOf(d), d.isDefaultDomain, d.topics]),
    [['app', 'public', true, ['notes', 'source']], ['side', 'public', false, ['board']]]);
  assert.deepEqual(pageLogDomains({ topics: split, privateLog: true, group: 'k'.repeat(32) }).map((d) => labelOf(d)), ['k'.repeat(32), 'k'.repeat(32)]);
  // A public page's key group keeps its topics out of the public domain
  assert.deepEqual(pageLogDomains(fake({ topics: { notes: topics.notes, ballots: topics.notes }, privateLog: false, groups: { ballots: { label: 'ballots', topics: ['ballots'] } }, groupIds: { ballots: 'b'.repeat(64) } }))
    .map((d) => [d.domain, labelOf(d), d.topics]), [['app', 'public', ['notes', 'source']], ['g-ballots', 'b'.repeat(64), ['ballots']]]);
  for (const domain of ['app', 'g-x', 'Side', '', 7]) {
    // any: deliberately invalid domain names
    assert.throws(() => pageLogDomains(/** @type {any} any: deliberately invalid, a domain that is no name */ ({ topics: { ...split, board: { ...split.board, domain } }, privateLog: false })), { code: 'PAGE_LOG_DOMAIN_INVALID' });
  }

  for (const privateLog of [false, true]) {
    const host = pageHost();
    const builtins = createBuiltinRuntime();
    const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics: split, privateLog, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
    assert.equal(owner.app.session.domainOfTopic('board'), 'side');
    assert.equal(owner.app.session.domainOfTopic('notes'), 'app');
    await (await owner.app.write('board', 'add', { command: 'add', arguments: { text: 'pinned' } })).finalized();
    await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'hello' } })).finalized();
    const other = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics: split, privateLog, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
    await handKeys(owner);
    await other.app.sync();
    assert.deepEqual(other.app.topic('board').map(n => n.text), ['pinned'], `privateLog ${privateLog}`);
    assert.deepEqual(other.app.topic('notes').map(n => n.text), ['hello']);
    for (const s of [owner, other]) await s.app.close();
  }
});

test('page topics use the pinned batch API for every nonempty list and report the refused topic', async () => {
  const calls = [];
  const session = {
    domainOfTopic: () => 'app',
    async bindTopics(list) {
      calls.push(list.map(b => b.topic));
      return list.map(b => b.topic === 'b' ? { ok: false, code: 'denied' } : { ok: true });
    },
  };
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const bind = names => bindPageTopics(fake({ session: session, genesis: { domains: [] } }), {
    cas, imports, topics: Object.fromEntries(names.map(name => [name, { module: 'app/notes' }])),
  });
  assert.equal(await bind([]), 0);
  assert.equal(await bind(['a']), 1);
  await assert.rejects(bind(['c', 'a', 'b']), { code: 'denied', message: 'Binding b was refused: denied' });
  assert.deepEqual(calls, [['a'], ['a', 'b', 'c']]);
});

test('pageSettlement: a test host\'s windows (`settlementWindows`) replace the default; the page\'s own windows still win; an owners page never takes them', () => {
  const anchorKeyHex = 'ab'.repeat(16), windowsOf = (/** @type {ReturnType<typeof pageSettlement>} */ policy) => {
    assert.ok(typeof policy === 'object' && 'slackMs' in policy && 'intervalMs' in policy);
    return { slackMs: policy.slackMs, intervalMs: policy.intervalMs };
  };
  // A deployed host names no windows: five minutes
  assert.deepEqual(windowsOf((pageSettlement({ anchorKeyHex, finality: 'host' }))), PAGE_HOST_SETTLEMENT);
  const test = { anchorKeyHex, finality: /** @type {const} */ ('host'), settlementWindows: { slackMs: 30_000, intervalMs: 1_000 } };
  const policy = pageSettlement(test);
  assert.deepEqual(windowsOf(policy), { slackMs: 30_000, intervalMs: 1_000 });
  assert.ok(typeof policy === 'object' && 'signers' in policy);
  assert.deepEqual(policy.signers.keys, [anchorKeyHex]);
  assert.deepEqual(windowsOf((pageSettlement(test, { slackMs: 3_000 }))), { slackMs: 3_000, intervalMs: 1_000 });
  // Only whole-number windows count
  assert.deepEqual(windowsOf((pageSettlement(/** @type {any} any: deliberately invalid windows */ ({ ...test, settlementWindows: { slackMs: '1', intervalMs: 0.5 } })))), PAGE_HOST_SETTLEMENT);
  const owners = pageSettlement({ ...test, finality: 'owners' });
  assert.notEqual(typeof owners === 'object' && 'slackMs' in owners ? owners.slackMs : undefined, 30_000);
});

test('pageRunOptions: a page adds its run lane and a lazy proof verifier to whom it believes, and loads nothing', () => {
  let loads = 0;
  const loadVerifier = async () => { loads++; return new Uint8Array(); };
  const runLane = { run: async () => null, close() {} };
  const submitters = pageDerive('submitters');
  const options = pageRunOptions(submitters, { runLane, processProofs: { loadVerifier } });
  assert.deepEqual(options.policy, submitters.policy);
  assert.equal(options.attest, 'own');
  assert.equal(options.runLane, runLane);
  assert.equal(options.processProofs.loadVerifier, loadVerifier);
  assert.equal(options.processProofs.verifierWasm, undefined);
  assert.equal(loads, 0, 'opening a page fetches no verifier');
  assert.deepEqual(pageRunOptions(null, { runLane }).policy, { mode: 'execute' }, 'a page that names no policy executes, as before');
  assert.equal(pageRunOptions(submitters, {}), submitters);
  assert.equal(pageRunOptions(null), null);
});

test('pageDerive: a submitter runs and signs its own commands; every device takes a claimed result, and runs the unclaimed or disputed', async () => {
  assert.equal(pageDerive(undefined), null);
  assert.equal(pageDerive('execute'), null);
  const { policy, attest } = pageDerive('submitters');
  assert.equal(attest, 'own');
  assert.equal(policy.mode, 'trust', 'it runs what nobody claimed: it never waits for another device');
  assert.equal(policy.threshold, 1);
  assert.equal(policy.trustedSigners, '*');
  // any: derive settings the page log no longer takes
  for (const gone of ['attest', 'administrators', 'trust-me']) assert.throws(() => pageDerive(/** @type {any} any: deliberately invalid, a removed setting */ (gone)), { code: 'PAGE_LOG_DERIVE_INVALID' });
  const own = { policy: { mode: /** @type {const} */ ('execute') } };
  assert.equal(pageDerive(own), own);
  // Actually open a page log with derive: 'submitters' so Chronolog's captureLogDeriveOptions accepts it!
  const host = pageHost();
  const opened = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins: createBuiltinRuntime(), syncIntervalMs: 0, derive: 'submitters' });
  await opened.app.close();
});

test('an email invite from the page: the host binds the address, and the invited account joins with the invite\'s role', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const ownerAdmission = admissionExtensions(owner.app, { inviteEmail: owner.inviteEmail });
  await assert.rejects(ownerAdmission.methods['admission.invite']({ role: 'reader', binding: { kind: 'email', email: 'nope' } }), { code: 'ADMISSION_EMAIL_INVALID' });
  await assert.rejects((admissionExtensions(owner.app).methods)['admission.invite']({ binding: { kind: 'email', email: 'boss@acme.test' } }), { code: 'ADMISSION_EMAIL_UNAVAILABLE' });
  const invite = await ownerAdmission.methods['admission.invite']({ role: 'reader', binding: { kind: 'email', email: 'Boss@Acme.test' } });
  assert.deepEqual(invite.binding, { kind: 'email', email: 'boss@acme.test' });
  assert.equal(host.emailBindings.get(invite.inviteId), 'boss@acme.test');
  // The link opens through the service's invite route, the secret in the fragment
  assert.equal(invite.link, `https://service.test/invite/page/${invite.inviteId}#${invite.fragment}`);

  // The account came through the invite route: its device redeems the invite, not the sign-in attestation
  host.invitedGuests.set('acct:boss', invite.inviteId);
  const boss = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:boss'), builtins, syncIntervalMs: 0 });
  assert.equal(boss.joined, false);
  assert.equal(boss.app.isMember(), false);
  const joined = await admissionExtensions(boss.app, { onJoined: boss.bindTopics }).methods['admission.redeem'](invite.fragment);
  assert.equal(joined.phase, 'admitted');
  assert.ok(boss.app.isReader() && !boss.app.isWriter(), 'the invite\'s role, not the default writer role of a signed-in account');
  for (const s of [boss, owner]) await s.app.close();
});

test('declared groups: an owner-only journal an agent-created log leaves to the owner, beside the shared notes', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const open = (fetchAs, extra = {}) => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, ...fetchAs, ...extra });
  // The agent creates the log: it may not key the owner-only group
  host.agents.add('agent:maker');
  const agent = await open({ fetch: host.fetchAs(null) }, { identity: createLogIdentity(), ...host.agentRoutes('maker') });
  assert.equal(agent.created, true);
  assert.deepEqual(agent.app.genesis.domains.map(d => d.domain), ['app', 'g-journal']);
  const journalGroup = agent.app.groupOfTopic('journal');
  // Until the owner claims the page the agent owns its log (and so its groups)
  assert.equal(agent.app.holdsGroup(journalGroup), true);
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'from the agent' } })).finalized();
  // The owner claims the page: the agent gives it away, keeping `admin`, and no longer holds the
  // journal; the journal goes stale, and the owner's first write rekeys it without the agent
  host.claim('acct:owner');
  await agent.refreshRoles();
  assert.deepEqual(grantsTo(registersOf(agent.app), 'acct:agent:maker'), ['admin']);
  assert.equal(agent.app.holdsGroup(journalGroup), false);
  assert.equal(registersOf(agent.app).staleGroups.has(journalGroup), true);
  await assert.rejects(agent.app.write('journal', 'add', { command: 'add', arguments: { text: 'no' } }), { code: 'GROUP_NOT_HELD' });
  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  await handKeys(agent);
  await owner.app.sync();
  assert.equal(owner.app.holdsGroup(journalGroup), true);
  await (await owner.app.write('journal', 'add', { command: 'add', arguments: { text: 'dear diary' } })).finalized();
  assert.deepEqual(owner.app.topic('journal').map(n => n.text), ['dear diary']);
  assert.deepEqual(owner.app.topic('notes').map(n => n.text), ['from the agent']);
  // The agent reads the notes, never the journal, and is not left waiting for its key
  await agent.app.sync();
  assert.deepEqual(agent.app.topic('journal'), []);
  assert.equal(agent.app.status.awaitingKeys, false);
  // A guest account: the notes, not the journal
  const guest = await open({ fetch: host.fetchAs('acct:guest') });
  await handKeys(owner);
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('notes').map(n => n.text), ['from the agent']);
  assert.deepEqual(guest.app.topic('journal'), []);
  // The owner's devices view of groups; widening the journal to the guest's account
  const ext = groupExtensions(owner.app);
  const status = ext.methods['groups.status']();
  assert.deepEqual(status.map(g => [g.id === 'default' ? 'default' : 'group', g.label, g.held, g.exists]), [['default', 'page', true, true], ['group', 'journal', true, true]]);
  assert.equal((groupExtensions(agent.app).methods)['groups.status']().find(g => g.label === 'journal').held, false);
  const seen = ext.methods['groups.visibility']('journal');
  assert.equal(seen.canRead, true);
  assert.deepEqual(seen.members.map(m => [m.self, m.owner, m.agent]), [[true, true, false]], 'only the owner device holds it');
  assert.equal(ext.methods['groups.visibility']('notes').everyone, true);
  const outside = groupExtensions(guest.app).methods['groups.visibility']('journal');
  assert.equal(outside.canRead, false);
  assert.deepEqual(outside.members, [], 'a viewer outside the group learns nothing about its holders');
  // One device, by its key's fingerprint (a whole key fits no policy entry): the friend's phone, not its laptop
  const [phone, laptop] = [await open({ fetch: host.fetchAs('acct:friend') }), await open({ fetch: host.fetchAs('acct:friend') })];
  await owner.app.sync();
  const byKey = { label: 'journal', members: ['owner', `pk:${await keyFingerprint(phone.app.publicKeyHex)}`], agents: false, topics: ['journal'] };
  assert.throws(() => normalizeSelector(`pk:${phone.app.publicKeyHex}`), { code: 'group_member_whole_key' });
  // The fingerprint names the device's principal: its grant subject is `pid:<fingerprint>`
  assert.equal(`pid:${await keyFingerprint(phone.app.publicKeyHex)}`, deviceSubjectOf(phone.app.publicKeyHex));
  assert.equal((await ext.methods['groups.declare'](byKey, { apply: true })).status, 'updated');
  await handKeys(owner);
  for (const s of [phone, laptop]) await s.app.sync();
  assert.deepEqual(phone.app.topic('journal').map(n => n.text), ['dear diary']);
  assert.deepEqual(laptop.app.topic('journal'), []);
  assert.equal(owner.app.holdsGroup(journalGroup, laptop.app.publicKeyHex), false);
  for (const s of [phone, laptop]) await s.app.close();
  const wider = { label: 'journal', members: ['owner', 'account:acct:guest'], agents: false, topics: ['journal'] };
  assert.equal((await ext.methods['groups.declare'](wider)).status, 'planned');
  assert.equal((await ext.methods['groups.declare'](wider, { apply: true })).status, 'updated');
  await handKeys(owner);
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('journal').map(n => n.text), ['dear diary']);
  for (const s of [guest, owner, agent]) await s.app.close();
});

test('declared groups: zero-key genesis hands over ownership at creation so an agent never generates an agents:false key', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'], 'app/ops': imports['app/notes'] };
  const groupTopics = {
    ...topics,
    journal: { module: 'app/journal', initialState: [] },
    ops: { module: 'app/ops', initialState: [] },
  };
  const groups = {
    journal: { members: ['owner'], agents: false, topics: ['journal'] },
    ops: { members: ['owner', 'agents'], topics: ['ops'] },
  };
  const open = (fetchAs, extra = {}) => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, ...fetchAs, ...extra });
  // Owner is already known on the host when the agent initializes the page
  host.claim('acct:owner');
  host.agents.add('agent:maker');
  host.managers.add('agent:maker');
  const agent = await open({ fetch: host.fetchAs(null) }, { identity: createLogIdentity(), ...host.agentRoutes('maker') });
  assert.equal(agent.created, true);
  assert.deepEqual(await agent.background, { failures: [] });
  assert.deepEqual(agent.app.genesis.domains.map(d => d.domain).sort(), ['app', 'g-journal', 'g-ops']);
  const journalGroup = agent.app.groupOfTopic('journal');
  const opsGroup = agent.app.groupOfTopic('ops');
  // Immediate handover in genesis: agent is admin (never owner after genesis), never keys or holds `journal`, keeps `ops`
  assert.deepEqual(grantsTo(registersOf(agent.app), 'acct:agent:maker'), ['admin']);
  assert.equal(agent.app.holdsGroup(journalGroup), false);
  assert.equal(agent.app.session.getGroupKey(journalGroup), null);
  assert.equal(registersOf(agent.app).groups.has(journalGroup), false, 'agents:false group starts at epoch 0 with zero key generated on the agent');
  assert.equal(agent.app.holdsGroup(opsGroup), true);
  assert.ok(agent.app.session.getGroupKey(opsGroup), 'agent-entitled group is keyed normally');
  assert.equal(agent.app.status.awaitingKeys, false);
  await assert.rejects(agent.app.write('journal', 'add', { command: 'add', arguments: { text: 'no' } }), { code: 'GROUP_NOT_HELD' });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'shared from agent' } })).finalized();
  await (await agent.app.write('ops', 'add', { command: 'add', arguments: { text: 'ops from agent' } })).finalized();

  // Owner opens for the first time: receives default + ops keys from the agent and mints epoch 1 of `journal` locally
  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  await handKeys(agent);
  await owner.app.sync();
  assert.deepEqual(await owner.background, { failures: [] });
  assert.equal(owner.app.holdsGroup(journalGroup), true);
  assert.equal(registersOf(owner.app).groups.get(journalGroup)?.currentEpoch, 1, 'owner browser mints epoch 1 locally');
  assert.ok(owner.app.session.getGroupKey(journalGroup, 1));
  await (await owner.app.write('journal', 'add', { command: 'add', arguments: { text: 'owner-only secret' } })).finalized();
  assert.deepEqual(owner.app.topic('journal').map(n => n.text), ['owner-only secret']);
  assert.deepEqual(owner.app.topic('notes').map(n => n.text), ['shared from agent']);
  assert.deepEqual(owner.app.topic('ops').map(n => n.text), ['ops from agent']);

  // Second owner device receives epoch 1 from the owner and reads the journal; agent still never sees epoch 1
  const phone = await open({ fetch: host.fetchAs('acct:owner') });
  await handKeys(owner);
  await phone.app.sync();
  await agent.app.sync();
  assert.deepEqual(phone.app.topic('journal').map(n => n.text), ['owner-only secret']);
  assert.equal(agent.app.session.getGroupKey(journalGroup), null);
  assert.deepEqual(agent.app.topic('journal'), []);
  assert.equal(agent.app.status.awaitingKeys, false);
  for (const s of [phone, owner, agent]) await s.app.close();
});

test('an agent granted host:manage is an admin on the log and delivers the page key while the owner is away', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add('agent:a1');
  host.managers.add('agent:a1');
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await owner.background; // the open gives granted agents their roles once the device is open
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the agent' } })).finalized();
  // The agent joins with its own identity, attested as its agent account
  const agentIdentity = createLogIdentity();
  const agent = await openLogPage(({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: agentIdentity, ...host.agentRoutes('a1') }));
  assert.equal(agent.joined, true);
  assert.equal(agent.app.publicKeyHex, agentIdentity.publicKeyHex);
  // The owner's device gives it the admin role and delivers it the key
  await owner.app.sync();
  const roles = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.deepEqual(await roles.background, { failures: [] });
  await roles.app.sync();
  await handKeys(owner);
  await agent.app.sync();
  assert.ok(agent.app.can('admit') && !agent.app.isAdministrator()); // admits and binds; owning the page stays the owner's
  assert.deepEqual(agent.app.topic('notes').map(n => n.text), ['before the agent']);
  // The owner's devices go away; a guest's new device joins and gets the key from the agent
  await owner.app.close();
  await roles.app.close();
  const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:guest'), builtins, syncIntervalMs: 0 });
  await handKeys(agent);
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('notes').map(n => n.text), ['before the agent']);
  // The grant is withdrawn: the owner's next open removes the agent's device
  host.agents.delete('agent:a1');
  const later = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.deepEqual(await later.background, { failures: [] });
  assert.equal((await later.app.members()).some(m => m.principalHex === agentIdentity.publicKeyHex), false);
  for (const s of [agent, guest, later]) await s.app.close();
});

test('an agent prepares the page log before anyone claims it, and gives the claiming owner the owner role', { timeout: 120_000 }, async () => {
  const host = pageHost({ owner: 'nobody-yet' });
  const builtins = createBuiltinRuntime();
  const agentIdentity = createLogIdentity();
  const agent = await openLogPage(({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: agentIdentity, ...host.agentRoutes('a1') }));
  assert.equal(agent.created, true);
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'prepared by the agent' } })).finalized();
  const stopRoles = watchAccountRoles(agent.app, agent.refreshRoles, { delayMs: 10 });
  // A person claims the page and opens it: joined as the log's default role, then the agent gives
  // the owner's account the owner role and the page key
  host.claim('acct:claimer');
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:claimer', { role: 'owner' }), builtins, syncIntervalMs: 0 });
  assert.equal(owner.joined, true);
  await agent.app.sync();
  for (let i = 0; i < 50 && accountRoleOf(registersOf(agent.app), 'acct:claimer') === null; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await handKeys(agent);
  await owner.app.sync();
  assert.ok(owner.app.isAdministrator(), 'the claiming account is the owner');
  assert.deepEqual(owner.app.topic('notes').map(n => n.text), ['prepared by the agent']);
  // Given away, the agent administers the page (host:manage) without owning it: it sets who reads
  // a branch (the log asks `bind`), and only the owner routes participants (`admin`)
  await agent.app.sync();
  assert.equal(agent.app.can('admin'), false, 'the owner governs');
  assert.equal(agent.app.can('administrator'), true, 'the agent administers');
  const agentBranches = branchExtensions(agent.app).methods;
  await agentBranches['branches.setPolicy']('supervisor', { read: { mode: 'restricted', accounts: ['acct:claimer'], hidden: true } });
  await assert.rejects(agentBranches['branches.route']('default', 'supervisor'), { code: 'branch_admin_required' });
  await owner.app.sync();
  assert.equal(owner.app.branchPolicies().supervisor?.read?.hidden, true);
  await branchExtensions(owner.app).methods['branches.route']('default', 'supervisor');
  stopRoles();
  // Withdrawing the grant of the agent that created the log never keeps the owner's page from
  // opening (only the creator may remove the creator)
  host.agents.delete('agent:a1');
  const reopened = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:claimer', { role: 'owner' }), builtins, syncIntervalMs: 0 });
  // The owner's other device keys the new one
  await handKeys(owner);
  await reopened.app.sync();
  assert.deepEqual(reopened.app.topic('notes').map(n => n.text), ['prepared by the agent']);
  for (const s of [agent, owner, reopened]) await s.app.close();
});

test('passkey unlock: a keyring the owner set up opens the page on a new device of the account with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account = 'acct:owner') => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const first = await open();
  const owner = admissionExtensions(first.app);
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the passkey' } })).finalized();
  const secret = 'ab'.repeat(32);
  assert.equal((await owner.methods['admission.state']()).keyringEnroll, true);
  const enrolled = await owner.methods['admission.keyring.enroll'](secret, { scope: 'account' });
  assert.equal(enrolled.created, true);
  assert.deepEqual(await owner.methods['admission.keyring.enroll'](secret, { scope: 'account' }), { ...enrolled, created: false, repaired: false }, 'Enrolling again is a no-op');
  const listed = await owner.methods['admission.state']();
  assert.deepEqual(listed.keyrings.map(k => [k.publicKey, k.scope, k.made?.mine]), [[enrolled.keyring, 'account', true]]);
  assert.equal(listed.members.find(m => m.publicKey === enrolled.keyring)?.subject, 'keyring');
  // A guest joins and is removed: the page key rotates, and the keyring gets the new epoch too
  const guest = await open('acct:guest');
  await first.app.sync();
  await owner.methods['admission.remove'](guest.app.publicKeyHex);
  await guest.app.close();
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'after the rotation' } })).finalized();
  await first.app.close(); // nobody who holds a key is online

  const phone = await open();
  assert.equal(phone.joined, true, 'The new device is a member by the host sign-in check');
  const mine = admissionExtensions(phone.app);
  const waiting = await mine.methods['admission.state']();
  assert.equal(waiting.waitingForKeys, true);
  assert.equal(waiting.passkeyUnlock, true, 'The devices view offers the passkey');
  await assert.rejects(mine.methods['admission.keyring.unlock']('cd'.repeat(32)), { code: 'KEYRING_NO_MATCH' });
  const unlocked = await mine.methods['admission.keyring.unlock'](secret);
  assert.equal(unlocked.keys, 2);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.equal(unlocked.state.passkeyUnlock, false);
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['before the passkey', 'after the rotation']);
  // The phone writes under the current key
  await (await phone.app.write('notes', 'add', { command: 'add', arguments: { text: 'from the phone' } })).finalized();
  // Removing the passkey rotates the keys again; it no longer opens anything new
  const removed = await mine.methods['admission.keyring.remove']({});
  assert.deepEqual(removed.removed, [enrolled.keyring]);
  assert.deepEqual(removed.state.keyrings, []);
  await phone.app.close();
});

test('an invite link carries the page keys: a visitor opens a private page with nobody else online; the keyring retires with the invite', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account, store = new MemoryBytesStore()) => openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const ownerStore = new MemoryBytesStore();
  const first = await open('acct:owner', ownerStore);
  const owner = admissionExtensions(first.app);
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the invite' } })).finalized();
  const invite = await owner.methods['admission.invite']({ role: 'writer', binding: { kind: 'open' } });
  assert.equal(invite.carriesKeys, true);
  const made = await owner.methods['admission.state']();
  assert.equal(made.invites.find(i => i.inviteId === invite.inviteId)?.carriesKeys, true);
  const keyring = made.members.find(m => m.scopes.includes(`keyring:invite:${invite.inviteId}`));
  assert.equal(keyring?.label, 'Invite link');
  assert.equal(keyring?.writer, false, 'The invite keyring only reads');
  assert.deepEqual(made.notices, [], 'An invite keyring is not announced as a new passkey');
  // A rotation after the invite: the keyring gets the new epoch like any member
  const guest = await open('acct:guest');
  await first.app.sync();
  await owner.methods['admission.remove'](guest.app.publicKeyHex);
  await guest.app.close();
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'after a rotation' } })).finalized();
  await first.app.close(); // nobody who holds a key is online

  // A visitor without an account opens the link: joins with the invite and opens the keys it carries
  const visitor = await open(null);
  const theirs = admissionExtensions(visitor.app, { onJoined: visitor.bindTopics });
  await assert.rejects(theirs.methods['admission.redeem']('invite=nope'), { code: 'ADMISSION_INVITE_MALFORMED' });
  const joined = await theirs.methods['admission.redeem'](invite.fragment);
  assert.equal(joined.phase, 'admitted');
  assert.equal(joined.waitingForKeys, false, 'The link opened the page keys');
  assert.deepEqual(visitor.app.topic('notes').map(n => n.text), ['before the invite', 'after a rotation']);
  await (await visitor.app.write('notes', 'add', { command: 'add', arguments: { text: 'from the visitor' } })).finalized();
  assert.deepEqual(joined.keyrings.filter(k => k.scope === 'invite').length, 1);
  assert.equal(joined.keyringUnlock, false, 'An invite keyring is no passkey to offer');

  // The owner's device comes back: the used-up invite's keyring retires (rotating the keys), and the
  // visitor, a member now, gets the new epoch from the owner
  const again = await open('acct:owner', ownerStore);
  assert.deepEqual(await again.background, { failures: [] });
  const ownerAgain = admissionExtensions(again.app);
  const after = await ownerAgain.methods['admission.state']();
  assert.equal(after.members.some(m => m.accountId?.startsWith('keyring:invite:')), false, 'The used-up invite no longer carries keys');
  assert.equal(after.invites.find(i => i.inviteId === invite.inviteId)?.carriesKeys, false);
  await again.app.sync();
  await (await again.app.write('notes', 'add', { command: 'add', arguments: { text: 'after the keyring left' } })).finalized();
  await visitor.app.sync();
  assert.deepEqual(visitor.app.topic('notes').map(n => n.text), ['before the invite', 'after a rotation', 'from the visitor', 'after the keyring left']);

  // Withdrawing an invite withdraws its keyring; an expired one retires on the next open
  const withdrawn = await ownerAgain.methods['admission.invite']({ role: 'reader', binding: { kind: 'public', max: 5 } });
  assert.equal(withdrawn.carriesKeys, true);
  const revoked = await ownerAgain.methods['admission.revokeInvite'](withdrawn.inviteId);
  assert.equal(revoked.members.some(m => m.accountId === `keyring:invite:${withdrawn.inviteId}`), false);
  const expiring = await ownerAgain.methods['admission.invite']({ role: 'reader', expiresInMs: 60_000 });
  assert.equal(expiring.carriesKeys, true);
  assert.deepEqual(await retireInviteKeyrings(again.app), [], 'A live invite keeps its keyring');
  assert.equal((await retireInviteKeyrings(again.app, { now: Date.now() + 120_000 })).length, 1);

  // A paranoid page has no keyrings: its invites carry no keys
  await ownerAgain.methods['admission.paranoid'](true);
  assert.equal((await ownerAgain.methods['admission.invite']({ role: 'reader' })).carriesKeys, false);
  for (const s of [again, visitor]) await s.app.close();
});

test('paranoid mode: a signed-in device waits until an administrator approves it; the owner grant sets what owner devices get', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account = 'acct:owner') => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const first = await open();
  const owner = admissionExtensions(first.app);
  assert.equal((await owner.methods['admission.paranoid'](null)).paranoid, false);
  const on = await owner.methods['admission.paranoid'](true);
  assert.equal(on.state.paranoid, true);
  assert.equal(on.state.keyringEnroll, false, 'No passkey keyrings in paranoid mode');

  // A second device of the owner's account signs in: it waits for approval
  const phone = await open();
  assert.equal(phone.joined, false);
  const mine = admissionExtensions(phone.app, { onJoined: phone.bindTopics });
  assert.equal((await mine.methods['admission.state']()).phase, 'waiting-approval');
  await first.app.sync();
  const pending = (await owner.methods['admission.state']()).pending;
  assert.deepEqual(pending.map(p => [p.publicKey, p.reason, p.accountRole]), [[phone.app.publicKeyHex, 'paranoid_mode', 'administrator']]);
  // A guest's request is declined
  const guest = await open('acct:guest');
  await first.app.sync();
  await owner.methods['admission.remove'](guest.app.publicKeyHex);
  assert.deepEqual((await owner.methods['admission.state']()).pending.map(p => p.publicKey), [phone.app.publicKeyHex]);
  // Approved: the phone is in with its account's role and gets the page key
  await owner.methods['admission.approve'](phone.app.publicKeyHex);
  await handKeys(phone);
  await first.app.sync();
  await phone.app.sync();
  assert.equal((await mine.methods['admission.state']()).phase, 'admitted');
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'approved' } })).finalized();
  await phone.app.sync();
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['approved']);
  await guest.app.sync();
  assert.equal(guest.app.isMember(), false);

  // Paranoid off, and owner devices sign in able to edit only
  await owner.methods['admission.paranoid'](false);
  const grant = await owner.methods['admission.ownerGrant']('writer');
  assert.deepEqual(grant.ownerGrant, { reader: true, writer: true, administrator: false, publisher: false });
  const laptop = await open();
  assert.equal(laptop.joined, true);
  assert.equal(laptop.app.isWriter(), true);
  assert.equal(laptop.app.can('admit'), false);
  for (const s of [first, phone, guest, laptop]) await s.app.close();
});

test('an agent granted without host:manage is a key courier: it writes and delivers keys, never admits or binds', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add('agent:courier');
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const agent = await openLogPage(({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: createLogIdentity(), ...host.agentRoutes('courier') }));
  const roles = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await handKeys(roles);
  await agent.app.sync();
  assert.deepEqual([grantsTo(registersOf(owner.app), 'acct:agent:courier'), grantsTo(registersOf(roles.app), 'acct:agent:courier')].find(held => held.length > 0)?.sort(), ['courier', 'writer']);
  assert.ok(agent.app.can('write') && agent.app.can('deliver_keys'));
  assert.ok(!agent.app.can('admit') && !agent.app.can('bind'));
  for (const s of [agent, owner, roles]) await s.app.close();
});

test('binding the same sources again writes nothing: the comparison ignores the key order the log keeps', { timeout: 120_000 }, async () => {
  assert.equal(sameStringMap({ b: '2', a: '1' }, { a: '1', b: '2' }), true);
  assert.equal(sameStringMap({ a: '1' }, { a: '1', b: '2' }), false);
  assert.equal(sameStringMap({ a: '1', b: '3' }, { a: '1', b: '2' }), false);
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const ownerStore = new MemoryBytesStore();
  const first = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const bound = first.app.session.authority.latest().registers.bindings.get('notes');
  assert.ok(bound, 'the open bound the topic');
  // Count every authority fact the device signs from here on
  const counting = app => {
    const facts = [];
    const submit = app.session.submitAuthority.bind(app.session);
    app.session.submitAuthority = async assertions => { facts.push(...assertions); return submit(assertions); };
    return facts;
  };
  const facts = counting(first.app);
  assert.equal(await bindPageTopics(first.app, { cas: first.app.cas, imports, topics }), 0);
  assert.equal(await bindPageTopics(first.app, { cas: first.app.cas, imports, topics }), 0);
  await first.bindTopics();
  assert.deepEqual(facts, []);
  await first.app.close();
  // Reopening from the store binds nothing either; changed sources do bind
  const again = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal(again.app.session.authority.latest().registers.bindings.get('notes').programHash, bound.programHash);
  const later = counting(again.app);
  assert.equal(await bindPageTopics(again.app, { cas: again.app.cas, imports, topics }), 0);
  const changed = { ...imports, 'app/notes': `${imports['app/notes']}\n// changed` };
  assert.equal(await bindPageTopics(again.app, { cas: again.app.cas, imports: changed, topics }), 1);
  // A bound topic's new program goes through `rebind` (its state stays)
  assert.deepEqual(later.map(a => a.relation), ['rebind']);
  await again.app.close();
});

test('an owner\'s open moves topics the app does not declare off standard programs its build knows were replaced; two owner devices at once rebind once in effect, an older build or a member never', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account, store = new MemoryBytesStore()) => openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const first = await open('acct:owner');
  const second = await open('acct:owner');
  const member = await open('acct:guest');
  await handKeys(first);
  for (const device of [second, member]) await device.app.sync();
  assert.ok(second.app.can('bind') && !member.app.can('bind'));
  // Topics a setup bound with an older Chronolog: a process tree that runs the old chronolog/proc-tree
  // itself, a repository whose program imports an old chronolog/text; and two whose chronolog/text
  // this build's history does not list (a newer build's, or anything else)
  const std = await seedStandardModules(first.app.cas);
  const put = async text => `cas:sha256-${await first.app.cas.put(new TextEncoder().encode(text), [], 'public')}`;
  const oldTree = await put('export default { reduce(state) { return { ok: true, state }; } }; // proc-tree, an older release');
  const oldText = await put('export const text = 1; // chronolog/text, an older release');
  const unknownText = await put('export const text = 2; // chronolog/text, a release this build never shipped');
  const program = await put('export default { reduce(state) { return { ok: true, state }; } };');
  // This build's history of its standard programs (Chronolog's supersededStandardModule)
  const replaced = new Set([oldTree, oldText]);
  const superseded = (_specifier, ref) => replaced.has(ref);
  const domain = first.app.genesis.domains.find(d => d.isDefaultDomain).domain;
  const bound = await first.app.session.bindTopics([
    { domain, topic: 'procs', module: oldTree, imports: { ...std, 'chronolog/proc-tree': oldTree }, config: { derive: { descriptors: [] } } },
    { domain, topic: 'repo', module: program, imports: { ...std, 'chronolog/text': oldText } },
    { domain, topic: 'mystery', module: program, imports: { ...std, 'chronolog/text': unknownText } },
    { domain, topic: 'mixed', module: program, imports: { ...std, 'chronolog/proc-tree': oldTree, 'chronolog/text': unknownText } },
  ]);
  assert.ok(bound.every(r => r.ok), JSON.stringify(bound));
  for (const device of [second, member]) await device.app.sync();
  const bindingsOf = device => device.app.session.authority.latest().registers.bindings;
  const counting = app => {
    const facts = [];
    const submit = app.session.submitAuthority.bind(app.session);
    app.session.submitAuthority = async assertions => { facts.push(assertions.map(a => a.relation)); return submit(assertions); };
    return facts;
  };
  // A member (no bind capability) never rebinds: its open writes nothing and the old programs stay
  const byMember = counting(member.app);
  await assert.doesNotReject(member.bindTopics({ superseded }), 'a member\'s open writes nothing');
  assert.deepEqual(byMember, [], 'a member\'s open writes nothing');
  assert.equal(bindingsOf(member).get('procs').module, oldTree, 'a member\'s open leaves the binding as it is');
  // Both owner devices open at once: each rebinds the two known-replaced topics (a rebind is a fact
  // per topic, naming the program it replaces), nothing is refused, and the later of two equal
  // rebinds folds as a no-op
  const byFirst = counting(first.app), bySecond = counting(second.app);
  await Promise.all([first.bindTopics({ superseded }), second.bindTopics({ superseded })]);
  assert.deepEqual(byFirst.flat(), ['rebind', 'rebind'], 'the owner\'s open rebinds both topics');
  for (const device of [first, second, member]) await device.app.sync();
  for (const device of [first, second, member]) {
    const bindings = bindingsOf(device), procs = bindings.get('procs'), repo = bindings.get('repo');
    assert.equal(procs.module, std['chronolog/proc-tree'], 'the process tree runs this build\'s chronolog/proc-tree');
    assert.equal(procs.imports['chronolog/proc-tree'], std['chronolog/proc-tree']);
    assert.deepEqual(JSON.parse(JSON.stringify(procs.config)), { derive: { descriptors: [] } }, 'its config stays');
    assert.equal(repo.module, program, 'a program of its own stays');
    assert.equal(repo.imports['chronolog/text'], std['chronolog/text'], 'and imports this build\'s chronolog/text');
    assert.equal(bindings.get('mystery').imports['chronolog/text'], unknownText, 'a ref the history does not list is never moved');
    assert.equal(bindings.get('mixed').imports['chronolog/proc-tree'], oldTree, 'a binding with any unknown ref is left whole');
  }
  assert.deepEqual(standardUpgrades(bindingsOf(first), std, () => false, () => domain, superseded), [], 'nothing is left to upgrade');
  // Opening again, on either device, writes nothing: no ping-pong
  const before = [byFirst.length, bySecond.length];
  await Promise.all([first.bindTopics({ superseded }), second.bindTopics({ superseded })]);
  assert.deepEqual([byFirst.length, bySecond.length], before, 'a current binding is never bound again');

  // A newer build moved the process tree on; an owner device with this (now older) build opens
  // after it, does not know that ref, and writes nothing
  const newerTree = await put('export default { reduce(state) { return { ok: true, state }; } }; // proc-tree, a newer release');
  assert.ok((await first.app.session.rebindTopic({ topic: 'procs', module: newerTree, imports: { ...std, 'chronolog/proc-tree': newerTree },
    config: { derive: { descriptors: [] } } })).ok);
  await second.app.sync();
  const older = bySecond.length;
  await second.bindTopics({ superseded });
  assert.equal(bySecond.length, older, 'an older build opening after a newer one writes nothing');
  assert.equal(bindingsOf(second).get('procs').module, newerTree, 'and the newer program stays');
  for (const device of [first, second, member]) await device.app.close();
});

// A device the host pushes to does not poll. Facts settle when the host's anchor statements seal
// them, and the closing statement comes a window after the last write with nothing else written:
// the host announces it as it announces facts (a `$log` notice), so another device's write settles
// on this device without a sync it asks for, and an idle page then makes no request.
test('another device\'s write settles on a pushed device with nothing else written, then both devices make no request', { timeout: 60_000 }, async () => {
  const host = pageLogHost();
  const requests = [];
  try {
    // A sync interval, as a page has: a device then keeps the host's change stream open, and polls
    // only while it is not pushed to
    const writer = await host.open({ imports, topics, requests, syncIntervalMs: 1_000 });
    const reader = await host.open({ account: 'acct:guest', imports, topics, requests, syncIntervalMs: 1_000 });
    await host.syncAll();
    const domain = reader.app.genesis.domains.find(d => d.isDefaultDomain).domain;
    const finalBefore = reader.app.finality(domain).finalCount;
    await (await writer.app.write('notes', 'add', { command: 'add', arguments: { text: 'later' } })).materialized();
    // The write reaches the reader by its notice, unsettled: the window behind it is still open
    const holds = () => reader.app.topic('notes')?.some(n => n.text === 'later');
    for (const until = Date.now() + 10_000; Date.now() < until && !holds();) await new Promise(r => setTimeout(r, 50));
    assert.ok(holds(), 'the reader holds the write it was told of');
    assert.equal(reader.app.finality(domain).finalCount, finalBefore);
    // Nobody asks for a sync and nobody writes: the closing statement's notice settles the write
    const settled = () => reader.app.finality(domain).finalCount === finalBefore + 1;
    for (const until = Date.now() + 15_000; Date.now() < until && !settled();) await new Promise(r => setTimeout(r, 50));
    assert.ok(settled(), `the reader's ${domain} is final through the write`);
    // Settled, both devices go idle: no request to the host, from the writer or the reader
    await new Promise(r => setTimeout(r, 3_000));
    const quiet = requests.length;
    await new Promise(r => setTimeout(r, 4_000));
    assert.deepEqual(requests.slice(quiet), []);
  } finally {
    await host.close();
  }
});

// Readers start from checkpoints (docs/VERIFIED_CHECKPOINTS.md): never let opening a page go back to
// replaying it from the genesis.

test('agent creator profile shares the initial private group fact only on a supporting host', async t => {
  for (const creatorProfile of [true, false]) {
    const host = pageHost();
    host.agents.add('agent:maker');
    const routes = host.agentRoutes('maker');
    /** @type {(string | undefined)[]} */
    let relations = [];
    const { app, background } = await openLogPage({
      base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, syncIntervalMs: 0,
      builtins: createBuiltinRuntime(), fetch: host.fetchAs(null), identity: createLogIdentity(), ...routes,
      pageInfo: async () => fake(({ ...await routes.pageInfo(), creatorProfile, name: { confirmed: 'maker' } })),
      openLog: (param) => {
        relations = param.facts.flatMap(fact => fact.parts.map(part => 'relation' in part ? part.relation : undefined));
        return routes.openLog(param);
      },
    });
    t.after(() => app.close());
    await background;
    assert.equal(app.members().find(member => member.principalHex === app.publicKeyHex)?.displayName, 'maker');
    assert.ok(registersOf(app).wrapKeys.has(app.publicKeyHex));
    assert.ok(relations.includes('group_epoch'));
    assert.equal(relations.includes('wrap_key'), true);
    assert.equal(relations.includes('display_name'), creatorProfile);
  }
});

test("a Home's log names the key of the device that makes it on its list, another page's log names none, and no agent makes a Home", async t => {
  const made = async (/** @type {boolean} */ home) => {
    const host = pageHost();
    host.agents.add('agent:maker');
    const routes = host.agentRoutes('maker'), fetch = host.fetchAs('acct:owner'), identity = createLogIdentity();
    /** @type {readonly string[] | undefined} */
    let list;
    const options = { base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, syncIntervalMs: 0, builtins: createBuiltinRuntime(), identity };
    const pageInfo = async () => fake({ ...await (await fetch(`${BASE}_tendril/log/page`)).json(), creatorProfile: true, nowMs: Date.now(), ...(home ? { home: true } : {}) });
    if (home) await assert.rejects(openLogPage({ ...options, store: new MemoryBytesStore(), fetch: host.fetchAs(null), ...routes, pageInfo: async () => fake({ ...await routes.pageInfo(), home: true }) }), { code: 'HOME_BY_AGENT' });
    const { app, background } = await openLogPage({ ...options, fetch, pageInfo, openLog: async param => {
      list = param.genesis.signers.list;
      const { decodeLogWire, encodeLogWire } = await import('@chronolog/peer-session/log-service');
      return decodeLogWire(JSON.stringify((await (await fetch(`${BASE}_tendril/log/openLog`, { method: 'POST', body: encodeLogWire([param]) })).json()).result));
    } });
    t.after(() => app.close());
    await background;
    return { list, own: signerId(identity.publicKeyHex) };
  };
  const home = await made(true), page = await made(false);
  assert.deepEqual(home.list, [home.own]);
  assert.deepEqual(page.list, []);
});

test('fresh private creator installs its keys before the first sync even with slow local storage', async t => {
  const host = pageHost();
  host.agents.add('agent:maker');
  const routes = host.agentRoutes('maker');
  const localFetch = host.fetchAs(null), methods = [];
  class Disk extends MemoryBytesStore {
    async get(key) {
      if (key.startsWith('tendriller/log-page-group/')) await new Promise(resolve => setTimeout(resolve, 50));
      return super.get(key);
    }
  }
  const { app, background } = await openLogPage({
    base: BASE, store: new Disk(), imports, topics, privateLog: true, syncIntervalMs: 0,
    builtins: createBuiltinRuntime(), identity: createLogIdentity(), ...routes,
    fetch: (url, init) => {
      methods.push(new URL(url).pathname.split('/').at(-1));
      return localFetch(url, init);
    },
    pageInfo: async () => fake(({ ...await routes.pageInfo(), creatorProfile: true, nowMs: Date.now() })),
  });
  t.after(() => app.close());
  await background;
  assert.ok(!methods.includes('fetchLockbox'), methods.join(', '));
  assert.ok(!methods.includes('info'), methods.join(', '));
  assert.equal(methods.filter(m => m === 'boot').length, 1, methods.join(', '));
  assert.equal(methods.filter(m => m === 'pullAfter').length, 0, methods.join(', '));
});

test('only the creator can defer page bindings into the OS batch and a retry finishes an interrupted setup', async t => {
  const host = pageHost(), store = new MemoryBytesStore(), identity = createLogIdentity();
  host.agents.add('agent:maker');
  const options = {
    base: BASE, store, imports, topics, privateLog: true, syncIntervalMs: 0,
    builtins: createBuiltinRuntime(), identity, ...host.agentRoutes('maker'),
    fetch: host.fetchAs(null), deferInitialBindings: true,
  };
  const page = await openLogPage(options);
  try {
    await page.background;
    assert.deepEqual(page.initialBindings?.map(b => b.topic), ['notes']);
    assert.equal(registersOf(page.app).bindings.has('notes'), false);
  } finally { await page.app.close(); }
  const retry = await openLogPage(options);
  t.after(() => retry.app.close());
  await retry.background;
  assert.equal(retry.created, false);
  assert.equal(retry.initialBindings, undefined);
  assert.ok(registersOf(retry.app).bindings.has('notes'));
});

test('browser creator uses the page clock and keys its device without separate profile pulls', async t => {
  const host = pageHost(), store = new MemoryBytesStore(), calls = [];
  const local = host.fetchAs('acct:owner');
  const options = { base: BASE, store, imports, topics, privateLog:true, syncIntervalMs:0, builtins:createBuiltinRuntime(),
    fetch: async (url, init) => {
      const method = new URL(url).pathname.split('/').at(-1);
      calls.push(method);
      const response = await local(url, init);
      return method === 'page' && !host.logId
        ? Response.json({ ...await response.json(), creatorProfile:true, nowMs:Date.now(), name:{confirmed:'Owner'} })
        : response;
    },
  };
  const first = await openLogPage(options);
  t.after(() => first.app.close());
  await first.background;
  assert.equal(first.app.members().find(member => member.principalHex === first.app.publicKeyHex)?.displayName, 'Owner');
  assert.ok(registersOf(first.app).wrapKeys.has(first.app.publicKeyHex));
  assert.equal(calls.filter(method => method === 'boot').length, 1, calls.join(', '));
  assert.deepEqual(calls.filter(method => method === 'info' || method === 'pullAfter'), []);
  await first.app.close();
  const next = await openLogPage(options);
  t.after(() => next.app.close());
  assert.equal(next.created, false);
  assert.ok(registersOf(next.app).wrapKeys.has(next.app.publicKeyHex));
});

test('Desktop readers follow shared writes without publishing and can subsequently author a signed operation',async t=>{
  const host=pageHost();
  const options={base:BASE,imports,topics,privateLog:false,builtins:createBuiltinRuntime(),syncIntervalMs:0};
  const {app:owner,background}=await openLogPage({...options,store:new MemoryBytesStore(),fetch:host.fetchAs('acct:owner')});
  t.after(()=>owner.close());
  await background;
  const guest=host.fetchAs('acct:second'), writes=[], cacheModes=[];
  const fetch=(url,init)=>{
    const method=new URL(url).pathname.split('/').at(-1);
    if(['putContent','submitEntry','submitEntries'].includes(method)) writes.push(method);
    cacheModes.push({method, verb:init?.method, cache:init?.cache});
    return guest(url,init);
  };
  const {app:reader}=await openLogPage({...options,store:new MemoryBytesStore(),fetch,derive:'submitters'});
  t.after(()=>reader.close());
  const write=async(app,text)=>{
    const op=await app.write('notes','add',{command:'add',arguments:{text}});
    assert.equal((await op.materialized()).outcome,'accepted');
    await app.caughtUp();
  };
  await write(owner,'first');
  await reader.caughtUp();
  assert.deepEqual(reader.topic('notes').map(n=>n.text),['first']);
  assert.deepEqual(writes,[]);
  await write(reader,'second');
  assert.ok(writes.some(m=>m.startsWith('submitEntr')));
  await owner.caughtUp();
  assert.deepEqual(owner.topic('notes').map(n=>n.text),['first','second']);
  assert.ok(cacheModes.some(r=>r.method==='getContent' && r.verb==='GET'),JSON.stringify(cacheModes));
  for (const {method,verb,cache} of cacheModes) {
    if (method==='getContent' && verb==='GET') assert.equal(cache,'default','public immutable bytes may use the browser cache');
    else if (['submitEntries','submitEntry','pullAfter','page'].includes(method)) assert.equal(cache,'no-store',method);
  }
});

test('the device that makes a private log hands the host its key in the same request, each group\'s if its policy lets the host in', async t => {
  const host = pageHost();
  host.agents.add('agent:maker');
  const routes = host.agentRoutes('maker');
  const central = createLogIdentity();
  const centralAccess = { keyring: central.publicKeyHex, wrapKey: Buffer.from(central.wrapPublicKey).toString('hex') };
  let asked = 0, presence = 0;
  const /** @type {Parameters<typeof routes.openLog>[0][]} */ made = [];
  const counted = (/** @type {typeof fetch} */ inner) => /** @type {typeof fetch} */ ((input, init) => { if (String(input instanceof Request ? input.url : input).includes('lockboxPresence')) presence++; return inner(input, init); });
  const { app, background } = await openLogPage({
    base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, syncIntervalMs: 0,
    groups: { shared: { members: ['owner', 'agents'] }, closed: { members: ['agents'] } },
    builtins: createBuiltinRuntime(), fetch: counted(host.fetchAs(null)), identity: createLogIdentity(), ...routes,
    pageInfo: async () => { asked++; return { ...await routes.pageInfo(), centralAccess }; },
    openLog: params => { made.push(params); return routes.openLog(params); },
  });
  t.after(() => app.close());
  assert.equal(made.length, 1);
  const boxes = made[0].lockboxes ?? [], groups = [...registersOf(app).groups.keys()];
  assert.equal(groups.length, 3);
  assert.equal(boxes.length, 2, 'The page\'s own key and the shared group\'s, not the closed group\'s');
  for (const box of boxes) {
    assert.equal(box.recipientHex, central.publicKeyHex);
    assert.ok(groups.includes(box.group));
    assert.equal((await openGroupLockbox({ logId: app.logId, lockbox: box, identity: central })).epochKey.byteLength, 32);
  }
  assert.deepEqual(app.keyrings({ scope: 'central' }).map(m => m.principalHex), [central.publicKeyHex]);
  assert.deepEqual(await background, { failures: [] });
  assert.equal(asked, 1, 'The page is not asked for again');
  assert.equal(presence, 0, 'Nor which keys the host holds: they went with the request that made the log');
  // Later the host is asked again, as for a device that joins
  const other = createLogIdentity();
  await app.admitMember({ principalHex: other.publicKeyHex, role: 'reader', wrapKeyHex: Buffer.from(other.wrapPublicKey).toString('hex') });
  assert.ok(presence > 0);
});
