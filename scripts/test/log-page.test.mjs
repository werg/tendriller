// The page log opener (`session/log-page.mjs`) against an in-process page host
// (helpers/log-page-host.mjs): joining, domains, invites, declared groups, agents and keyrings.
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createLogIdentity, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { keyFingerprint as chronologKeyFingerprint } from '@chronolog/peer-session';
import { bindPageTopics, followNotaryFinality, pageDerive, pageLogDomains, pageRunOptions, sameStringMap, watchAccountRoles } from '../../session/log-page.mjs';
import { admissionExtensions, groupExtensions } from '../../session/log-admission.mjs';
import { keyFingerprint, normalizeSelector } from '../../session/log-groups.mjs';
import { retireInviteKeyrings } from '../../session/log-invite-keyring.mjs';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';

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
  await first.app.sync(); // delivers the page's group key to the new device
  await second.app.sync();
  assert.deepEqual(second.app.topic('notes').map(n => n.text), ['hello']);
  assert.equal(await second.app.query('notes', { query: 'count' }), 1);

  // Another signed-in account joins with the log's default role (writer)
  const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:guest'), builtins, syncIntervalMs: 0 });
  assert.equal(guest.joined, true);
  assert.ok(guest.app.isWriter());
  assert.ok(!guest.app.isAdministrator());
  await first.app.sync();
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
  await first.app.sync();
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
  assert.deepEqual(pageLogDomains({ topics: split, privateLog: false }).map(d => [d.domain, d.label, d.isDefaultDomain, d.topics]),
    [['app', 'public', true, ['notes', 'source']], ['side', 'public', false, ['board']]]);
  assert.deepEqual(pageLogDomains({ topics: split, privateLog: true, group: 'k'.repeat(32) }).map(d => d.label), ['k'.repeat(32), 'k'.repeat(32)]);
  for (const domain of ['app', 'g-x', 'Side', '', 7]) {
    assert.throws(() => pageLogDomains({ topics: { ...split, board: { ...split.board, domain } }, privateLog: false }), { code: 'PAGE_LOG_DOMAIN_INVALID' });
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
    await owner.app.sync();
    await other.app.sync();
    assert.deepEqual(other.app.topic('board').map(n => n.text), ['pinned'], `privateLog ${privateLog}`);
    assert.deepEqual(other.app.topic('notes').map(n => n.text), ['hello']);
    for (const s of [owner, other]) await s.app.close();
  }
});

test('pageRunOptions: a page adds its run lane and a lazy proof verifier to whom it believes, and loads nothing', () => {
  let loads = 0;
  const loadVerifier = async () => { loads++; return new Uint8Array(); };
  const runLane = { run: async () => null, close() {} };
  const submitters = pageDerive('submitters');
  const options = pageRunOptions(submitters, { runLane, processProofs: { loadVerifier } });
  assert.deepEqual(options.policy, submitters.policy);
  assert.equal(options.attest, true);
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
  assert.equal(attest, true);
  assert.equal(policy.mode, 'trust', 'it runs what nobody claimed: it never waits for another device');
  assert.equal(policy.threshold, 1);
  assert.equal(policy.trustedSigners, '*');
  for (const gone of ['attest', 'administrators', 'trust-me']) assert.throws(() => pageDerive(gone), { code: 'PAGE_LOG_DERIVE_INVALID' });
  const own = { policy: { mode: 'execute' } };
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
  await assert.rejects(admissionExtensions(owner.app).methods['admission.invite']({ binding: { kind: 'email', email: 'boss@acme.test' } }), { code: 'ADMISSION_EMAIL_UNAVAILABLE' });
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
  assert.equal(agent.app.holdsGroup(journalGroup), false);
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'from the agent' } })).finalized();
  await assert.rejects(agent.app.write('journal', 'add', { command: 'add', arguments: { text: 'no' } }), { code: 'GROUP_NOT_HELD' });
  // The owner claims the page; its first device keys the journal
  host.claim('acct:owner');
  await agent.refreshRoles();
  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  await agent.app.sync();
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
  await owner.app.sync();
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('notes').map(n => n.text), ['from the agent']);
  assert.deepEqual(guest.app.topic('journal'), []);
  // The owner's devices view of groups; widening the journal to the guest's account
  const ext = groupExtensions(owner.app);
  const status = ext.methods['groups.status']();
  assert.deepEqual(status.map(g => [g.id === 'default' ? 'default' : 'group', g.label, g.held, g.exists]), [['default', 'page', true, true], ['group', 'journal', true, true]]);
  assert.equal(groupExtensions(agent.app).methods['groups.status']().find(g => g.label === 'journal').held, false);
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
  assert.equal(await keyFingerprint(phone.app.publicKeyHex), chronologKeyFingerprint(phone.app.publicKeyHex));
  assert.equal((await ext.methods['groups.declare'](byKey, { apply: true })).status, 'updated');
  for (const s of [phone, laptop]) await s.app.sync();
  assert.deepEqual(phone.app.topic('journal').map(n => n.text), ['dear diary']);
  assert.deepEqual(laptop.app.topic('journal'), []);
  assert.equal(owner.app.holdsGroup(journalGroup, laptop.app.publicKeyHex), false);
  for (const s of [phone, laptop]) await s.app.close();
  const wider = { label: 'journal', members: ['owner', 'account:acct:guest'], agents: false, topics: ['journal'] };
  assert.equal((await ext.methods['groups.declare'](wider)).status, 'planned');
  assert.equal((await ext.methods['groups.declare'](wider, { apply: true })).status, 'updated');
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('journal').map(n => n.text), ['dear diary']);
  for (const s of [guest, owner, agent]) await s.app.close();
});

test('an agent granted host:manage is an admin on the log and delivers the page key while the owner is away', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.agents.add('agent:a1');
  host.managers.add('agent:a1');
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the agent' } })).finalized();
  // The agent joins with its own identity, attested as its agent account
  const agentIdentity = createLogIdentity();
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: agentIdentity, ...host.agentRoutes('a1') });
  assert.equal(agent.joined, true);
  assert.equal(agent.app.publicKeyHex, agentIdentity.publicKeyHex);
  // The owner's device gives it the admin role and delivers it the key
  await owner.app.sync();
  const roles = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await roles.app.sync();
  await owner.app.sync();
  await agent.app.sync();
  assert.ok(agent.app.can('admit') && !agent.app.isAdministrator()); // admits and binds; owning the page stays the owner's
  assert.deepEqual(agent.app.topic('notes').map(n => n.text), ['before the agent']);
  // The owner's devices go away; a guest's new device joins and gets the key from the agent
  await owner.app.close();
  await roles.app.close();
  const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:guest'), builtins, syncIntervalMs: 0 });
  await agent.app.sync();
  await guest.app.sync();
  assert.deepEqual(guest.app.topic('notes').map(n => n.text), ['before the agent']);
  // The grant is withdrawn: the owner's next open removes the agent's device
  host.agents.delete('agent:a1');
  const later = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal((await later.app.members()).some(m => m.principalHex === agentIdentity.publicKeyHex), false);
  for (const s of [agent, guest, later]) await s.app.close();
});

test('an agent prepares the page log before anyone claims it, and gives the claiming owner the owner role', { timeout: 120_000 }, async () => {
  const host = pageHost({ owner: 'nobody-yet' });
  const builtins = createBuiltinRuntime();
  const agentIdentity = createLogIdentity();
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: agentIdentity, ...host.agentRoutes('a1') });
  assert.equal(agent.created, true);
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'prepared by the agent' } })).finalized();
  const stopRoles = watchAccountRoles(agent.app, agent.refreshRoles, { delayMs: 10 });
  // A person claims the page and opens it: joined as the log's default role, then the agent gives
  // the owner's account the owner role and the page key
  host.claim('acct:claimer');
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:claimer', { role: 'owner' }), builtins, syncIntervalMs: 0 });
  assert.equal(owner.joined, true);
  await agent.app.sync();
  for (let i = 0; i < 50 && !(agent.session ?? agent.app).session.authority?.latest().registers.accountRoles.get('acct:claimer'); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await agent.app.sync();
  await owner.app.sync();
  assert.ok(owner.app.isAdministrator(), 'the claiming account is the owner');
  assert.deepEqual(owner.app.topic('notes').map(n => n.text), ['prepared by the agent']);
  stopRoles();
  // Withdrawing the grant of the agent that created the log never keeps the owner's page from
  // opening (only the creator may remove the creator)
  host.agents.delete('agent:a1');
  const reopened = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:claimer', { role: 'owner' }), builtins, syncIntervalMs: 0 });
  // The owner's other device keys the new one
  await owner.app.sync();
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
  assert.deepEqual(listed.keyrings, [{ publicKey: enrolled.keyring, scope: 'account' }]);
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
  const keyring = made.members.find(m => m.accountId === `keyring:invite:${invite.inviteId}`);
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
  await phone.app.sync();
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
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: createLogIdentity(), ...host.agentRoutes('courier') });
  const roles = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await roles.app.sync();
  await agent.app.sync();
  assert.equal(owner.app.session.authority?.latest().registers.accountRoles.get('agent:courier') ?? roles.app.session.authority?.latest().registers.accountRoles.get('agent:courier'), 'key-courier');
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
  assert.deepEqual(later.map(a => a.relation), ['bind']);
  await again.app.close();
});

// Readers start from checkpoints (docs/VERIFIED_CHECKPOINTS.md): never let opening a page go back to
// replaying it from the genesis.

test('another device\'s write settles in this device\'s history once the watermark passes it, with nothing else written', { timeout: 60_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  // A lag long enough to look at the history before the watermark passes the write
  const options = { base: BASE, imports, topics, builtins, syncIntervalMs: 0, watermarkLagMs: 1_500 };
  const requests = [];
  const counted = (fetch, who) => (input, init) => { requests.push(`${who} ${init?.method ?? 'GET'} ${String(input?.url ?? input)}`); return fetch(input, init); };
  const first = await openLogPage({ ...options, store: new MemoryBytesStore(), fetch: counted(host.fetchAs('acct:owner'), 'writer') });
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'before' } })).finalized();
  const second = await openLogPage({ ...options, store: new MemoryBytesStore(), fetch: counted(host.fetchAs('acct:owner'), 'reader') });
  // The page key reaches the second device once its join settles
  for (const until = Date.now() + 10_000; Date.now() < until && second.app.history({ topics: ['notes'] }).commands.length === 0;) {
    await first.app.sync();
    await second.app.sync();
    await new Promise(r => setTimeout(r, 100));
  }
  const before = second.app.history({ topics: ['notes'] }).commands.length;
  assert.equal(before, 1);

  const op = await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'later' } });
  await op.materialized();
  await first.app.sync();
  await second.app.sync();
  // The second device holds the write, unsettled: the notary's watermark has not passed it yet
  assert.ok(second.app.topic('notes').some(n => n.text === 'later'));
  assert.equal(second.app.history({ topics: ['notes'] }).commands.length, before);
  const mark = second.app.session.watermarkOf(second.app.genesis.domains[0].domain);
  assert.ok(mark.lastReceivedAtMs > mark.throughMs);

  // No sync is asked for and nobody writes: the device pulls once the watermark has passed the write
  const deadline = Date.now() + 6_000;
  while (second.app.history({ topics: ['notes'] }).commands.length === before && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.equal(second.app.history({ topics: ['notes'] }).commands.length, before + 1);
  const settled = second.app.session.watermarkOf(second.app.genesis.domains[0].domain);
  assert.ok(settled.throughMs >= settled.lastReceivedAtMs);
  // Settled, both devices go idle: no request to the host, from the writer or the reader
  await new Promise(r => setTimeout(r, 3_000));
  const quiet = requests.length;
  await new Promise(r => setTimeout(r, 4_000));
  assert.deepEqual(requests.slice(quiet), []);
  for (const s of [first, second]) await s.app.close();
});

/** A stand-in app for `followNotaryFinality`: one domain's notary mark, and a sync that moves it as `pull` says. */
function finalityApp({ lag, pull }) {
  const listeners = new Set();
  let mark = { lastReceivedAtMs: 0, throughMs: 0 };
  const app = {
    syncs: 0,
    genesis: { watermarkLagMs: lag, domains: [{ domain: 'app' }] },
    status: { phase: 'ready' },
    session: { watermarkOf: domain => (domain === 'app' ? mark : undefined), serviceNowMs: () => Date.now() },
    onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    onStatus: () => () => {},
    async sync() { app.syncs += 1; mark = pull(mark); for (const fn of listeners) fn(); },
    receive(atMs) { mark = { ...mark, lastReceivedAtMs: atMs }; for (const fn of listeners) fn(); },
  };
  return app;
}

test('the notary finality follower pulls once a write is due, then makes no request while idle, whether the watermark passed it or not', { timeout: 30_000 }, async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const lag = 40, marginMs = 20;
  // The watermark passes the write at the due pull: one pull, then nothing
  const passes = finalityApp({ lag, pull: m => ({ ...m, throughMs: Date.now() - lag }) });
  const stopPasses = followNotaryFinality(passes, { marginMs });
  passes.receive(Date.now());
  await wait(1_500);
  assert.equal(passes.syncs, 1);
  stopPasses();
  // A pull that does not move the mark (a domain this device cannot decrypt, a refused pull): one pull, then nothing
  const stuck = finalityApp({ lag, pull: m => m });
  const stopStuck = followNotaryFinality(stuck, { marginMs });
  stuck.receive(Date.now());
  await wait(1_500);
  assert.equal(stuck.syncs, 1);
  // A fact received since is due again, once
  stuck.receive(Date.now());
  await wait(1_000);
  assert.equal(stuck.syncs, 2);
  stopStuck();
  // A watermark that moves but stays behind (another clock): a few pulls back off, then nothing
  const behind = finalityApp({ lag, pull: m => ({ ...m, throughMs: Math.min(m.lastReceivedAtMs - 1, m.throughMs + 1) }) });
  const stopBehind = followNotaryFinality(behind, { marginMs });
  behind.receive(Date.now());
  await wait(3_000);
  const pulled = behind.syncs;
  assert.ok(pulled >= 2 && pulled <= 4, `bounded retries, got ${pulled}`);
  await wait(2_000);
  assert.equal(behind.syncs, pulled);
  stopBehind();
});
