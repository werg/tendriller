// The page log opener (`session/log-page.mjs`) against an in-process page host: Chronolog's log
// service handler under `_tendril/log/*`, plus the host's `page` and `attest` routes, with a
// signed-in account per request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogService,
  MemoryBytesStore,
  createLogIdentity,
  createLogServiceHandler,
  createBuiltinRuntime,
} from '@chronolog/peer-session/log-service';
import { bytesToHex, hexToBytes, keyFingerprint as chronologKeyFingerprint } from '@chronolog/peer-session';
import { bindPageTopics, deviceLogIdentity, openLogPage as openPage, pageDerive, pageLogDomains, sameStringMap, watchAccountRoles } from '../../session/log-page.mjs';
import { forkExtensions, openForkSeed } from '../../session/log-forks.mjs';
import { openPublicLog } from '../../session/log-public-reader.mjs';
import { admissionExtensions, groupExtensions } from '../../session/log-admission.mjs';
import { keyFingerprint, normalizeSelector } from '../../session/log-groups.mjs';
import { retireInviteKeyrings } from '../../session/log-invite-keyring.mjs';
import { HOME_INBOX_ENTRY, homeExtensions } from '../../session/log-home.mjs';
import { privateReleaseExtensions, releasesTopic } from '../../session/private-publication.mjs';
import { branchExtensions } from '../../session/publication.mjs';
import { rollbackToRelease } from '../../session/upstream.mjs';
import { sealKeyBytes } from '../../contract/key-envelope.mjs';
import { homeSealSlot } from './helpers/home-seal.mjs';
import { sealKeysToMembers } from '../../session/log-member-keys.mjs';

// Windows short enough for finality within a test, long enough that a write pushed after its
// local fold still reaches the host's signer in time (a shorter window refuses it as late).
const openLogPage = options => openPage({ settlement: { slackMs: 3_000, intervalMs: 20 }, ...options });

const BASE = 'https://page.test/';
// A device that may admit hands the page keys to members that lack them, as soon as it sees them
// (its role watcher does this in a page; Chronolog's own delivery waits for final admissions)
const handKeys = async page => { await page.app.sync(); await sealKeysToMembers(page.app); await page.app.sync(); };

/** The log service's store, keeping its keys so a test can read everything the host holds. */
class RecordingStore extends MemoryBytesStore {
  seen = new Set();
  async put(key, bytes) { this.seen.add(key); return super.put(key, bytes); }
  async conditionalBatch(condition, changes, options) {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) for (const change of changes) if (change.value) this.seen.add(change.key);
    return ok;
  }
  /** Whether any value the host holds contains `text`. */
  async holds(text) {
    const needle = new TextEncoder().encode(text);
    for (const key of this.seen) {
      const value = await this.get(key);
      if (!value) continue;
      outer: for (let i = 0; i + needle.length <= value.length; i++) {
        for (let j = 0; j < needle.length; j++) if (value[i + j] !== needle[j]) continue outer;
        return true;
      }
    }
    return false;
  }
  /** Whether the host keeps anything under, or naming, the hash `hex` (a CAS node of it, or a reference to it). */
  async names(hex) {
    for (const key of this.seen) if (String(key).includes(hex)) return true;
    return this.holds(hex);
  }
}

function pageHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity({ accountId: 'page-sequencer' });
  const serviceStore = new RecordingStore();
  const service = new LogService({ identity, store: serviceStore });
  const host = { service, call: (method, args) => service[method](...args) };
  const handler = createLogServiceHandler(host, { prefix: '/_tendril/log' });
  let logId = null;
  const agents = new Set();
  // Agents granted `host:manage`: the host names them admins, every other agent a key courier
  const managers = new Set();
  // Email bindings of invites, and the invite a guest account came through (the service's invite route)
  const emailBindings = new Map();
  const invitedGuests = new Map();
  // The owner's Home inbox key (set by a test) and the page's Home seal the host keeps
  let homeInbox = null;
  const homeSeal = homeSealSlot();
  const fetchAs = (account, { role } = {}) => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: role ?? (account === owner ? 'owner' : account ? 'guest' : null),
        ...(account === owner ? { agents: [...agents].map(accountId => ({ accountId, role: managers.has(accountId) ? 'admin' : 'key-courier' })), homeInbox, homeSeal: homeSeal.hint() } : {}), ...(invitedGuests.has(account) ? { invite: invitedGuests.get(account) } : {}) });
    }
    if (url.pathname === '/_tendril/log/home-seal') {
      if (request.method !== 'GET' && account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      return homeSeal.respond(request);
    }
    if (url.pathname === '/_tendril/log/invite-email') {
      if (account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      const { inviteId, email } = await request.json();
      emailBindings.set(inviteId, email);
      return Response.json({ inviteId, email, link: `https://service.test/invite/page/${inviteId}` });
    }
    if (url.pathname === '/_tendril/log/attest') {
      if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
      const { deviceHex } = await request.json();
      return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    if (url.pathname === '/_tendril/log/openLog' && account !== owner) return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
    const res = await handler(request);
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      const body = await res.clone().text();
      logId = JSON.parse(body).result?.logId ?? logId;
    }
    return res;
  };
  // A granted agent asks through its page API: the same answers for account `agent:<id>`
  let claimedBy = null;
  const agentRoutes = agentId => ({
    pageInfo: async () => ({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: `agent:${agentId}`, role: 'agent',
      mayCreate: logId === null, ...(claimedBy ? { owner: claimedBy, homeInbox, homeSeal: homeSeal.hint() } : {}) }),
    homeSeal: homeSeal.route,
    attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: `agent:${agentId}`, issuedAtMs: Date.now() }),
    openLog: async param => {
      if (param.genesis?.creatorAccountId !== `agent:${agentId}`) throw Error('FORBIDDEN');
      const result = await service.openLog(param);
      logId = result.logId;
      return result;
    },
  });
  return { fetchAs, agents, managers, agentRoutes, emailBindings, invitedGuests, service, serviceStore, claim: account => { claimedBy = account; }, get logId() { return logId; },
    setHomeInbox: key => { homeInbox = key; }, get homeSeal() { return homeSeal.seal; } };
}

const imports = {
  'app/notes': `export default {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      const notes = Array.isArray(state) ? state : [];
      if (tx.payload?.command !== 'add') return { ok: false, code: 'unknown_command' };
      return { ok: true, state: [...notes, { text: String(tx.payload.arguments.text), by: tx.author.slice(0, 8) }] };
    },
    query(state, input) { return input?.query === 'count' ? (Array.isArray(state) ? state.length : 0) : state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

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
    await handKeys(owner);
    await other.app.sync();
    assert.deepEqual(other.app.topic('board').map(n => n.text), ['pinned'], `privateLog ${privateLog}`);
    assert.deepEqual(other.app.topic('notes').map(n => n.text), ['hello']);
    for (const s of [owner, other]) await s.app.close();
  }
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
  await handKeys(agent);
  await owner.app.sync();
  assert.ok(owner.app.isAdministrator(), 'the claiming account is the owner');
  assert.deepEqual(owner.app.topic('notes').map(n => n.text), ['prepared by the agent']);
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

test('Home recovery: a code kept with the account opens Home and its owner-only group on a new device with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const homeImports = { ...imports, 'app/vault': imports['app/notes'] };
  const homeTopics = { ...topics, vault: { module: 'app/vault', initialState: [] } };
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false, topics: ['vault'] } };
  const open = (account = 'acct:owner') => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: homeImports, topics: homeTopics, groups, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  // The account's copies, as the host keeps them: sealed to a device of the account on Home's log
  const copies = new Map();
  let devices = null;
  const backup = async input => {
    if (!input) return { accountStorage: true, passkeyStorage: true, hosted: copies.has('hosted'), passkey: copies.has('passkey') };
    if (input.action === 'save-hosted') { copies.set('hosted', { enrollment: input.enrollment, seed: input.seed }); return { saved: true }; }
    if (input.action === 'forget') { copies.clear(); return { removed: true }; }
    if (input.action === 'open-hosted') {
      const copy = copies.get('hosted');
      assert.equal(copy?.enrollment, input.enrollment);
      const wrapKey = devices.get(input.publicKey);
      const box = await sealKeyBytes(wrapKey, hexToBytes(copy.seed), 'tendriller/home-recovery/v1', JSON.stringify([devices.logId, input.enrollment, input.publicKey]));
      return { box };
    }
    throw Error(`unexpected ${input.action}`);
  };
  const first = await open();
  const home = homeExtensions(first.app, { identity: first.identity, backup });
  await (await first.app.write('vault', 'add', { command: 'add', arguments: { text: 'bank login' } })).finalized();
  const code = 'ef'.repeat(32);
  const { enrollment } = await home.methods['homeRecovery.enable'](code, { hosted: true });
  assert.match(enrollment, /^[0-9a-f]{64}$/u);
  assert.equal((await admissionExtensions(first.app).methods['admission.state']()).homeRecoveryEnabled, true);
  // A second enable with the same code changes nothing; a different code replaces the keyring
  assert.equal((await home.methods['homeRecovery.enable'](code, {})).enrollment, enrollment);
  await first.app.close(); // nobody who holds a key is online

  const phone = await open();
  assert.equal(phone.joined, true);
  devices = Object.assign(new Map([[phone.app.publicKeyHex, bytesToHex(phone.identity.wrapPublicKey)]]), { logId: phone.app.logId });
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup });
  await assert.rejects(mine.methods['homeRecovery.open']('01'.repeat(32)), { code: 'HOME_RECOVERY_CODE_STALE' });
  const recovered = await mine.methods['homeRecovery.openHosted']();
  assert.equal(recovered.recovered, true);
  assert.deepEqual(phone.app.topic('vault').map(n => n.text), ['bank login'], 'the owner-only group opens too');
  await (await phone.app.write('vault', 'add', { command: 'add', arguments: { text: 'from the phone' } })).finalized();
  // Turning recovery off removes the keyring and forgets the account copy
  await mine.methods['homeRecovery.disable']();
  assert.equal((await admissionExtensions(phone.app).methods['admission.state']()).homeRecoveryEnabled, false);
  assert.equal(copies.size, 0);
  await phone.app.close();
});

test('Home recovery on an approval-required Home: the private code approves its own new device and opens Home with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const homeImports = { ...imports, 'app/vault': imports['app/notes'] };
  const homeTopics = { ...topics, vault: { module: 'app/vault', initialState: [] } };
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false, topics: ['vault'] } };
  const open = (account = 'acct:owner') => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: homeImports, topics: homeTopics, groups, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const backup = async input => { if (!input) return { accountStorage: false, passkeyStorage: false }; throw Error(`unexpected ${input.action}`); };
  const first = await open();
  const admission = admissionExtensions(first.app);
  await admission.methods['admission.paranoid'](true);
  const home = homeExtensions(first.app, { identity: first.identity, backup });
  await (await first.app.write('vault', 'add', { command: 'add', arguments: { text: 'bank login' } })).finalized();
  const code = '7a'.repeat(32);
  await assert.rejects(home.methods['homeRecovery.enable'](code, { hosted: true }), { code: 'HOME_RECOVERY_PRIVATE_ONLY' });
  await home.methods['homeRecovery.enable']('7b'.repeat(32), {});
  await home.methods['homeRecovery.enable'](code, {}); // replaces the earlier code
  const kit = (await admission.methods['admission.state']()).members.filter(m => m.accountId === 'keyring:recovery');
  assert.equal(kit.length, 1);
  assert.equal(kit[0].administrator, true, 'The code may approve devices');
  await first.app.close(); // nobody who holds a key is online

  // A new device of the account waits for approval; the code approves it and opens Home
  const phone = await open();
  assert.equal(phone.app.isMember(), false);
  assert.equal((await admissionExtensions(phone.app).methods['admission.state']()).phase, 'waiting-approval');
  const mine = homeExtensions(phone.app, { identity: phone.identity, backup });
  await assert.rejects(mine.methods['homeRecovery.open']('7b'.repeat(32)), { code: 'HOME_RECOVERY_CODE_STALE' });
  const recovered = await mine.methods['homeRecovery.open'](code);
  assert.equal(recovered.recovered, true);
  assert.equal(phone.app.isMember(), true);
  assert.ok(phone.app.can('admin'), 'The owner account device joins with its role');
  assert.deepEqual(phone.app.topic('vault').map(n => n.text), ['bank login']);
  await (await phone.app.write('vault', 'add', { command: 'add', arguments: { text: 'from the phone' } })).finalized();
  // Another account's device on the same Home is not the code's to approve
  const stranger = await open('acct:guest');
  await assert.rejects(homeExtensions(stranger.app, { identity: stranger.identity, backup }).methods['homeRecovery.open'](code), { code: 'HOME_RECOVERY_APPROVAL' });
  for (const s of [phone, stranger]) await s.app.close();
});

test('the Home template on the log: the owner links a page and prepares its access entry; an agent reads the directory, never the access group', { timeout: 120_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (fetchAs, extra = {}) => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, ...fetchAs, ...extra });
  const owner = await open({ fetch: host.fetchAs('acct:owner') });
  assert.deepEqual(owner.app.genesis.domains.map(d => d.domain), ['app', 'g-access']);
  const target = { id: 'notes', title: 'Notes', url: 'https://notes.example.test/', origin: 'https://notes.example.test', logId: 'ab'.repeat(32) };
  await (await owner.app.write('home', 'connect_link', { command: 'connect_link', arguments: target })).finalized();
  const directory = await owner.app.query('home', { query: 'directory', arguments: {} });
  assert.deepEqual(directory.links.map(l => [l.id, l.logId ?? l.log_id]), [['notes', target.logId]]);
  const homeOwner = homeExtensions(owner.app, { identity: owner.identity, backup: async () => ({}) }).methods;
  const { secret } = await homeOwner['homeLink.prepare']({ logId: target.logId, origin: target.origin, pageId: 'notes' });
  assert.match(secret, /^[0-9a-f]{64}$/u);
  assert.equal((await homeOwner['homeLink.prepare']({ logId: target.logId, origin: target.origin, pageId: 'notes' })).secret, secret, 'linking again keeps the secret');
  assert.deepEqual(await owner.app.query('homeAccess', { query: 'entry', arguments: { logId: target.logId } }), { logId: target.logId, pageId: 'notes', origin: target.origin, linkedAtMs: owner.app.topic('homeAccess')[target.logId].linkedAtMs });
  assert.equal((await homeOwner['homeLink.secret']({ logId: target.logId, origin: target.origin })).secret, secret);
  await assert.rejects(homeOwner['homeLink.secret']({ logId: target.logId, origin: 'https://evil.example.test' }), { code: 'HOME_LINK_UNKNOWN' });
  // A granted agent (an admin) reads Home's directory but never holds its access group
  host.agents.add('agent:helper');
  const agent = await open({ fetch: host.fetchAs(null) }, { identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await owner.app.sync();
  const roles = await open({ fetch: host.fetchAs('acct:owner') });
  await roles.app.sync();
  await handKeys(owner);
  await agent.app.sync();
  assert.equal(agent.app.holdsGroup(agent.app.groupOfTopic('homeAccess')), false);
  assert.deepEqual((await agent.app.query('home', { query: 'directory', arguments: {} })).links.map(l => l.id), ['notes']);
  await assert.rejects(agent.app.write('homeAccess', 'unlink', { command: 'unlink', arguments: { logId: target.logId } }), { code: 'GROUP_NOT_HELD' });
  for (const s of [agent, roles, owner]) await s.app.close();
});

test('a page linked to Home: Home\'s secret enrolls keyring:home, and opens the page on a new device of the account with nobody online', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const open = () => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: { ...imports, 'app/journal': imports['app/notes'] },
    topics: { ...topics, journal: { module: 'app/journal', initialState: [] } }, groups, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const first = await open();
  const page = admissionExtensions(first.app).methods;
  await (await first.app.write('journal', 'add', { command: 'add', arguments: { text: 'owner only' } })).finalized();
  const before = await page['admission.state']();
  assert.equal(before.canConnectHome, true);
  assert.equal(before.homeSharing, false);
  const secret = '5a'.repeat(32); // Home's secret for this page log
  assert.equal((await page['admission.keyring.enroll'](secret, { scope: 'home' })).created, true);
  const linked = await page['admission.state']();
  assert.equal(linked.homeSharing, true);
  assert.equal(linked.members.find(m => m.subject === 'keyring')?.label, 'Personal Home');
  await first.app.close();

  const phone = await open();
  const mine = admissionExtensions(phone.app).methods;
  const waiting = await mine['admission.state']();
  assert.equal(waiting.waitingForKeys, true);
  assert.equal(waiting.homeSharing, true, 'the devices view offers to open the page with Home');
  assert.equal(waiting.passkeyUnlock, false, 'a Home link is not a passkey');
  const unlocked = await mine['admission.keyring.unlock'](secret);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual(phone.app.topic('journal').map(n => n.text), ['owner only'], 'the owner-only group opens too');
  await phone.app.close();
});

test('Home stands in for a keyring: an agent-created private page links itself to the owner\'s Home while Home is closed; Home later opens it on a new device with nobody online', { timeout: 180_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  // The owner's Home makes and publishes its inbox key
  const homeHost = pageHost();
  const homeDevice = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner') });
  let published = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: async () => ({}),
    inbox: async input => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; } }).methods;
  const { inbox } = await homeMethods['homeInbox.ensure']();
  assert.equal(published, inbox);
  assert.equal((await homeMethods['homeInbox.ensure']()).inbox, inbox, 'Home keeps one inbox key');
  assert.equal(homeDevice.app.topic('homeAccess')[HOME_INBOX_ENTRY].pageId, 'home-inbox');

  // An agent creates a private page for the claimed owner; Home is closed
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  host.setHomeInbox(inbox);
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'written by the agent' } })).finalized();
  assert.ok(host.homeSeal, 'the agent sealed the page\'s Home keyring secret to Home');
  assert.ok(agent.app.members().some(m => m.accountId === 'keyring:home'), 'and admitted the keyring');
  assert.equal((await host.service.authorityRegisters(agent.app.logId)).roles.get(host.homeSeal.keyring), 'owner', 'the host holds the keyring\'s admission');
  // Opening again does not link twice
  await agent.refreshRoles();
  assert.equal(agent.app.members().filter(m => m.accountId === 'keyring:home').length, 1);
  await agent.app.close();

  // A new device of the owner's account: nobody else online
  const phone = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const mine = admissionExtensions(phone.app).methods;
  const waiting = await mine['admission.state']();
  assert.equal(waiting.waitingForKeys, true);
  assert.equal(waiting.homeUnlock, true, 'the page offers to open with Home');
  // Home opens the seal (only for the page log and keyring it names) and keeps the secret
  await assert.rejects(homeMethods['homeLink.secret']({ logId: 'cd'.repeat(32), origin: 'https://notes.example.test', pageId: 'notes', seal: host.homeSeal }));
  const { secret } = await homeMethods['homeLink.secret']({ logId: host.logId, origin: 'https://notes.example.test', pageId: 'notes', seal: host.homeSeal });
  assert.equal((await homeMethods['homeLink.secret']({ logId: host.logId, origin: 'https://notes.example.test' })).secret, secret, 'Home keeps the page\'s secret');
  const unlocked = await mine['admission.keyring.unlock'](secret);
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['written by the agent']);
  await phone.app.close();
  await homeDevice.app.close();
});

test('Home stands in for a keyring when the owner\'s device links the page right after joining, before it holds the page keys', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const inbox = await createWrapKeyPair();
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before Home' } })).finalized();
  assert.equal(host.homeSeal, null, 'no Home yet');
  // Home now exists; the owner's first device opens the page while the agent runs
  host.setHomeInbox(inbox.publicKey);
  const laptop = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  assert.equal(host.homeSeal, null, 'the laptop waits for its own keys before linking');
  for (let i = 0; i < 20 && !host.homeSeal; i++) { await handKeys(agent); await laptop.app.sync(); await laptop.refreshRoles(); await new Promise(r => setTimeout(r, 200)); }
  assert.ok(host.homeSeal, 'the page linked itself to Home once the laptop held the keys');
  await agent.app.close();
  await laptop.app.close();
  const phone = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const { openHomeSeal } = await import('../../session/log-home-keyring.mjs');
  const secret = await openHomeSeal({ logId: host.logId, seal: host.homeSeal, inbox });
  const unlocked = await admissionExtensions(phone.app).methods['admission.keyring.unlock'](bytesToHex(secret));
  assert.equal(unlocked.state.waitingForKeys, false);
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['before Home']);
  await phone.app.close();
});

test('Home has one keyring per page: an agent and the owner\'s browser linking at once agree on the host\'s seal, and opening twice in one session links once', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: createLogIdentity(), ...host.agentRoutes('helper') });
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before Home' } })).finalized();
  const laptop = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  for (let i = 0; i < 20 && laptop.app.status.awaitingKeys; i++) { await handKeys(agent); await laptop.app.sync(); }
  assert.equal(laptop.app.can('admin'), true);
  assert.equal(laptop.app.status.awaitingKeys, false, 'both devices hold the page keys');
  // Home appears: both administrators link at the same moment, the browser twice (open and a role refresh)
  host.setHomeInbox((await createWrapKeyPair()).publicKey);
  await Promise.all([agent.refreshRoles(), laptop.refreshRoles(), laptop.refreshRoles()]);
  for (let i = 0; i < 3; i++) { await agent.app.sync(); await laptop.app.sync(); }
  await Promise.all([agent.refreshRoles(), laptop.refreshRoles()]);
  await agent.app.sync(); await laptop.app.sync();
  // Keys by their first 8 hex digits, as the devices view shows them
  const keyrings = app => app.members().filter(m => m.accountId === 'keyring:home').map(m => m.principalHex.slice(0, 8));
  const sealed = host.homeSeal.keyring.slice(0, 8);
  assert.deepEqual(keyrings(agent.app), [sealed], 'one keyring, the one the host\'s seal names');
  assert.deepEqual(keyrings(laptop.app), [sealed]);
  assert.equal(laptop.app.members().find(m => m.principalHex === host.homeSeal.keyring).role, 'owner');
  await agent.app.close();
  await laptop.app.close();
});

test('a page with stray Home keyrings keeps only the one the host\'s seal names on its next open, and a removed one is replaced', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  const { homeKeyringIdentity } = await import('../../session/log-home-keyring.mjs');
  const host = pageHost();
  host.claim('acct:owner');
  host.agents.add('agent:helper');
  host.setHomeInbox((await createWrapKeyPair()).publicKey);
  const agentStore = new MemoryBytesStore(), agentIdentity = createLogIdentity();
  const openAgent = () => openLogPage({ base: BASE, store: agentStore, imports, topics, builtins, syncIntervalMs: 0,
    fetch: host.fetchAs(null), identity: agentIdentity, ...host.agentRoutes('helper') });
  let agent = await openAgent();
  await (await agent.app.write('notes', 'add', { command: 'add', arguments: { text: 'linked' } })).finalized();
  const sealed = host.homeSeal.keyring;
  const keyrings = app => app.members().filter(m => m.accountId === 'keyring:home').map(m => m.principalHex).sort();
  assert.deepEqual(keyrings(agent.app), [sealed]);
  // Two keyrings no seal names, as concurrent links left them before linking converged
  const strays = [];
  for (const fill of ['11', '22']) {
    const stray = await homeKeyringIdentity(hexToBytes(fill.repeat(32)), agent.app.logId);
    await agent.app.admitMember({ principalHex: stray.publicKeyHex, role: 'owner', accountId: 'keyring:home', wrapKeyHex: bytesToHex(stray.wrapPublicKey) });
    strays.push(stray.publicKeyHex);
  }
  assert.equal(keyrings(agent.app).length, 3);
  const [group] = [...agent.app.session.authority.latest().registers.groups.keys()];
  const epoch = () => agent.app.session.authority.latest().registers.groups.get(group).currentEpoch;
  const before = epoch();
  await agent.app.close();
  // The next open removes them, each removal rotating the page keys
  agent = await openAgent();
  assert.deepEqual(keyrings(agent.app), [sealed]);
  assert.equal(host.homeSeal.keyring, sealed, 'the seal stays');
  assert.equal(epoch(), before + strays.length);
  const regs = await host.service.authorityRegisters(agent.app.logId);
  for (const stray of strays) assert.ok(regs.revoked.has(stray), 'the host holds each removal');
  // Disconnected from Home (its keyring removed): the next link seals and admits a new one in its place
  await agent.app.removeMember(sealed);
  await agent.refreshRoles();
  assert.notEqual(host.homeSeal.keyring, sealed);
  assert.deepEqual(keyrings(agent.app), [host.homeSeal.keyring]);
  await agent.app.close();
});

test('a copy of a page starts its own log with the parent\'s data: JSON and SQLite topics, sealed to the target device, replayed alike on another device', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const forkImports = { ...imports, 'app/table': `import { withDb } from 'chronolog/sqlite-helpers';
export default {
  reduce(state, tx, ctx) {
    const cur = state && typeof state === 'object' ? state : {};
    const dbRoot = withDb(cur.dbRoot ?? null, db => {
      if (!cur.dbRoot) db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)', [], { mode: 'admin' });
      db.exec('INSERT INTO items (name) VALUES (?)', [String(tx.payload.arguments.name)], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { dbRoot, label: 'items' } };
  },
  query(state) { return state && state.dbRoot ? withDb(state.dbRoot, db => db.query('SELECT name FROM items ORDER BY id', []).rows.map(r => r[0])) : []; },
};` };
  const forkTopics = { ...topics, table: { module: 'app/table', initialState: {} } };
  const open = (host, store, extra = {}) => openLogPage({ base: BASE, store, imports: forkImports, topics: forkTopics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept in the copy' } })).finalized();
  for (const name of ['first', 'second']) await (await parent.app.write('table', 'add', { command: 'add', arguments: { name } })).finalized();
  const forks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-test-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'closed' };
  // A private page's copy cannot follow it
  await assert.rejects(forks['page.branch.prepare']({ ...request, mode: 'open', starter: 'follow' }), { code: 'PAGE_FORK_FOLLOW_PRIVATE' });
  const { sealed } = await forks['page.branch.prepare'](request);
  const other = createLogIdentity();
  await assert.rejects(openForkSeed(sealed, other, `${request.requestId}/${target.publicKeyHex}`), 'only the target device opens the copy');

  const child = await open(childHost, childStore, { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  assert.equal(child.created, true);
  assert.notEqual(child.app.logId, parent.app.logId);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['kept in the copy']);
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second']);
  assert.equal(child.app.topic('table').label, 'items');
  // The app's own programs run on: the copy goes on independently of its parent
  await (await child.app.write('table', 'add', { command: 'add', arguments: { name: 'only in the copy' } })).finalized();
  assert.deepEqual(await child.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual(await parent.app.query('table', {}), ['first', 'second']);

  // Another device of the account replays the copy's log to the same data
  const phone = await open(childHost, new MemoryBytesStore());
  assert.equal(phone.joined, true);
  await handKeys(child); // seals the copy's keys to the new device
  await phone.app.sync();
  assert.deepEqual(await phone.app.query('table', {}), ['first', 'second', 'only in the copy']);
  assert.deepEqual(phone.app.topic('notes').map(n => n.text), ['kept in the copy']);
  await phone.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a copy of a public page follows its parent and merges back with the original signed commands; each page decides by its own rules', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host, store, account = 'acct:owner', extra = {}) => openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const parentForks = forkExtensions(parent.app).methods;

  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-follow-1', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'state', mode: 'open' };
  const { sealed } = await parentForks['page.branch.prepare'](request);
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  const childForks = forkExtensions(child.app).methods;
  const lineage = childForks['forks.describe']();
  assert.equal(lineage.parentLogId, parent.app.logId);
  assert.equal(lineage.familyRootLogId, parent.app.logId);
  assert.equal(lineage.canFollow, true);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);

  // Where the parent stood when copied: following takes only what comes after
  const seed = await openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`);
  const follow = async (from, to, after, options = {}) => {
    const page = await forkExtensions(from.app).methods['forks.familyFacts']({ after });
    const { results } = await forkExtensions(to.app).methods['forks.importFamily']({ facts: page.facts.map(f => f.fact), ...options });
    await to.app.sync();
    return { results, next: page.next };
  };
  assert.deepEqual((await follow(parent, child, seed.familyPlace)).results, [], 'Nothing new since the copy');

  // The parent's owner and a guest writer go on; the copy follows. Only authors the copy lets
  // write get in, unless its owner admits the parent's writers it follows (--keep-parent-writers)
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, later' } })).finalized();
  const guest = await open(parentHost, new MemoryBytesStore(), 'acct:guest');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest, later' } })).finalized();
  await parent.app.sync();
  // Neither device writes on the copy (each page has its own device keys): the copy refuses both
  const first = await follow(parent, child, seed.familyPlace);
  assert.deepEqual(first.results.map(r => [r.ok, r.code]), [[false, 'UNAUTHORIZED'], [false, 'UNAUTHORIZED']]);
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);
  const again = await follow(parent, child, seed.familyPlace, { admitAuthors: true });
  assert.deepEqual(again.results.map(r => [r.ok, Boolean(r.known)]), [[true, false], [true, false]], JSON.stringify(again.results));
  assert.deepEqual(child.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'guest, later', 'owner, later']);
  // The imported commands are the authors' own: one fact id on both pages
  const ids = app => new Set(app.session.finalCommands('app').map(c => c.factId));
  const later = parent.app.familyFacts(seed.familyPlace).facts.map(f => f.factId);
  assert.equal(later.length, 2);
  for (const id of later) assert.ok(ids(child.app).has(id), id);
  assert.deepEqual((await follow(parent, child, again.next)).results, []);

  // Merging back: the copy's own later work enters the parent with its signature; its seed never does
  await (await child.app.write('notes', 'add', { command: 'add', arguments: { text: 'made in the copy' } })).finalized();
  // The copy's device is no writer of the parent: the parent refuses its work until its owner admits it
  const refusedMerge = await follow(child, parent, {});
  assert.ok(refusedMerge.results.some(r => !r.ok && r.code === 'UNAUTHORIZED'));
  assert.ok(!parent.app.topic('notes').some(n => n.text === 'made in the copy'));
  await parent.app.admitMember({ principalHex: child.app.publicKeyHex, role: 'writer' });
  const merged = await follow(child, parent, {});
  assert.ok(merged.results.some(r => r.ok && !r.known));
  assert.ok(merged.results.every(r => r.ok), JSON.stringify(merged.results));
  assert.deepEqual(parent.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'guest, later', 'made in the copy', 'owner, later']);

  // A reader of the parent cannot import into it
  await assert.rejects(Promise.resolve().then(() => forkExtensions(guest.app).methods['forks.importFamily']({ facts: [], admitAuthors: true })), { code: 'PAGE_FORK_ADMIT_REQUIRED' });
  await guest.app.close();
  await child.app.close();
  await parent.app.close();
});

test('a browser copy of a public page follows it from the parent\'s page log, read without signing in', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const open = (host, store, account = 'acct:owner', extra = {}) => openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0, ...extra });
  const parentHost = pageHost(), childHost = pageHost();
  const parent = await open(parentHost, new MemoryBytesStore());
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the copy' } })).finalized();
  const childStore = new MemoryBytesStore();
  const target = await deviceLogIdentity(childStore, { accountId: 'acct:owner' });
  const request = { requestId: 'page-fork-browser-follow', publicKey: target.publicKeyHex, wrapKey: bytesToHex(target.wrapPublicKey), starter: 'follow', mode: 'open' };
  const { sealed } = await forkExtensions(parent.app).methods['page.branch.prepare'](request);
  const child = await open(childHost, childStore, 'acct:owner', { forkSeed: () => openForkSeed(sealed, target, `${request.requestId}/${target.publicKeyHex}`) });
  // The copy reads the parent's page log as anyone may on a public page: no account, no cookie
  const handoff = { requestId: request.requestId, mode: 'open', starter: 'follow', parentLogId: parent.app.logId, parentUrl: BASE, keepParentWriters: false };
  const anyone = parentHost.fetchAs(null);
  const reads = [];
  const fetchParent = (input, init) => { reads.push(init?.credentials); return anyone(input, init); };
  const copyOf = (store, keepParentWriters = false) => forkExtensions(child.app, { store, fetch: fetchParent,
    configuration: { privateLog: false, forkHandoff: { ...handoff, keepParentWriters } } });
  const forks = copyOf(childStore);
  assert.equal(forks.methods['forks.describe']().follows, true);
  assert.deepEqual(await forks.methods['forks.followParent'](), { following: true, imported: 0, refused: 0 }, 'Nothing new since the copy');

  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, later' } })).finalized();
  const guest = await open(parentHost, new MemoryBytesStore(), 'acct:guest');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'guest, later' } })).finalized();
  // The copy lets neither author write: both are refused, and the place moves on past them
  const refusedRound = await forks.methods['forks.followParent']();
  assert.deepEqual(refusedRound, { following: true, imported: 0, refused: 2, codes: { UNAUTHORIZED: 2 } });
  assert.deepEqual(child.app.topic('notes').map(n => n.text), ['before the copy']);
  assert.ok(reads.length > 0 && reads.every(c => c === 'omit'), 'The parent is read without credentials');

  // A copy that keeps the parent's writers admits them as their commands arrive
  await (await parent.app.write('notes', 'add', { command: 'add', arguments: { text: 'owner, once more' } })).finalized();
  const kept = await copyOf(childStore, true).methods['forks.followParent']();
  assert.deepEqual(kept, { following: true, imported: 1, refused: 0 });
  await child.app.sync();
  assert.deepEqual(child.app.topic('notes').map(n => n.text).sort(), ['before the copy', 'owner, once more']);
  assert.deepEqual(await copyOf(childStore, true).methods['forks.followParent'](), { following: true, imported: 0, refused: 0 });

  // The reader asks for one log and verifies it: an id the page does not hold is refused
  await assert.rejects(openPublicLog(BASE, '0'.repeat(64), { fetch: anyone }));
  const reader = await openPublicLog(BASE, parent.app.logId, { fetch: anyone });
  assert.equal(reader.app.isMember(), false);
  assert.equal((await reader.familyFacts({})).facts.length, 4, 'Every family command of the parent, verified');
  await reader.close();

  // Another device of the copy has no place in the parent: it does not follow
  assert.equal((await copyOf(new MemoryBytesStore()).methods['forks.followParent']()).following, false);
  // A page that is not a following copy refuses
  await assert.rejects(Promise.resolve().then(() => forkExtensions(parent.app, { store: new MemoryBytesStore() }).methods['forks.followParent']()), { code: 'PAGE_FORK_NOT_FOLLOWING' });
  await guest.app.close();
  await child.app.close();
  await parent.app.close();
});

test('private releases: the owner seals the app as the page group\'s content; members open it, a declared group\'s release stays with its members', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/journal': imports['app/notes'] };
  const groupTopics = { ...topics, journal: { module: 'app/journal', initialState: [] } };
  const groups = { journal: { members: ['owner'], agents: false, topics: ['journal'] } };
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const ext = privateReleaseExtensions(owner.app);
  assert.deepEqual(ext.methods['privatePub.meta'](), { privateLog: true, paranoid: false, hasPublicShell: false });
  const text = value => new TextEncoder().encode(value);
  const big = new Uint8Array(700 * 1024).fill(7);
  const app = [
    { path: 'app.html', bytes: text('<main id="secret">SECRET_UI_MARKER</main>') },
    { path: 'app.mjs', bytes: text('export const marker = "SECRET_UI_MARKER";') },
    { path: 'style.css', bytes: text('main{color:red}') },
    { path: 'large.bin', bytes: big },
  ];
  const published = await ext.methods['privatePub.publish']({ files: app, entry: 'app.mjs', css: ['style.css'], params: { title: 'PARAM_MARKER_93' } });
  assert.equal(published.group, 'default');
  assert.equal(published.revision, 1);
  // The release's identity names no content: the tree node (its entries are the private paths) is never stored
  assert.match(published.treeRoot, /^tree:sha256-[0-9a-f]{64}$/u);
  // Publishing the same files again changes nothing
  assert.equal((await ext.methods['privatePub.publish']({ files: app, entry: 'app.mjs', css: ['style.css'], params: { title: 'PARAM_MARKER_93' } })).unchanged, true);
  // The host holds ciphertext only: no file, path or param of the release in anything it stores
  assert.ok(owner.app.session.authority.latest().registers.bindings.has(releasesTopic('app')));
  assert.ok(host.serviceStore.seen.size > 0);
  for (const plain of ['SECRET_UI_MARKER', 'style.css', 'large.bin', 'main{color:red}', 'PARAM_MARKER_93']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  assert.equal(await host.serviceStore.names(published.treeRoot.slice('tree:sha256-'.length)), false, 'the host holds no tree node of the release');
  // The releases program refuses a record that spells its identity as a content reference
  const spelled = { ...owner.app.topic(releasesTopic('app')).branches.main.current, treeRoot: `cas:sha256-${published.treeRoot.slice('tree:sha256-'.length)}` };
  const refused = await (await owner.app.write(releasesTopic('app'), 'publish', { command: 'publish', branch: 'spelled', release: spelled })).finalized();
  assert.equal(refused.outcome, 'rejected');
  assert.equal(refused.rejectionCode, 'private_release_invalid');
  // A guest account's device (a writer in the page group) lists and opens the release
  const guest = await open('acct:guest');
  await handKeys(owner);
  await guest.app.sync();
  const guestExt = privateReleaseExtensions(guest.app);
  const listed = guestExt.methods['privatePub.list']().publicationsByGroup;
  assert.deepEqual(Object.keys(listed), ['default']);
  const record = listed.default.branches.main.current;
  assert.equal(record.treeRoot, published.treeRoot);
  const opened = await guestExt.methods['privatePub.open']({ release: record });
  assert.deepEqual(opened.files.map(f => f.path).sort(), ['app.html', 'app.mjs', 'style.css']);
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes), '<main id="secret">SECRET_UI_MARKER</main>');
  assert.deepEqual(opened.lazy.map(f => f.path), ['large.bin']);
  assert.deepEqual(opened.params, { title: 'PARAM_MARKER_93' });
  const lazy = await guestExt.methods['privatePub.readFile']({ release: record, path: 'large.bin' });
  assert.equal(lazy.bytes.byteLength, big.byteLength);
  // A reader cannot open a forged or malformed release, nor publish
  // A record the device does not hold must still rebuild its treeRoot from its files
  await assert.rejects(guestExt.methods['privatePub.open']({ release: { ...record, treeRoot: `tree:sha256-${'0'.repeat(64)}` } }), { code: 'private_release_tree_mismatch' });
  await assert.rejects(guestExt.methods['privatePub.open']({ release: { treeRoot: 'x', files: [] } }), { code: 'private_release_unknown' });
  await assert.rejects(guestExt.methods['privatePub.publish']({ files: app, entry: 'app.mjs' }), { code: 'private_release_bind_required' });
  // A confidential branch for the owner-only group: the guest never sees it
  const secret = await ext.methods['privatePub.publish']({ files: [{ path: 'index.html', bytes: text('ONLY_THE_OWNER') }], entry: 'index.html', group: 'journal', branch: 'supervisor' });
  assert.equal(secret.group, owner.app.groupOfTopic('journal'));
  for (const plain of ['ONLY_THE_OWNER', 'supervisor']) assert.equal(await host.serviceStore.holds(plain), false, plain);
  await handKeys(owner);
  await guest.app.sync();
  assert.deepEqual(Object.keys(ext.methods['privatePub.list']().publicationsByGroup).sort(), ['default', secret.group].sort());
  assert.deepEqual(Object.keys(guestExt.methods['privatePub.list']().publicationsByGroup), ['default']);
  // A second device of the owner opens both
  const again = await open('acct:owner');
  await handKeys(owner);
  await again.app.sync();
  const both = privateReleaseExtensions(again.app).methods['privatePub.list']().publicationsByGroup;
  const supervisor = both[secret.group].branches.supervisor.current;
  const read = await privateReleaseExtensions(again.app).methods['privatePub.open']({ release: supervisor });
  assert.equal(new TextDecoder().decode(read.files[0].bytes), 'ONLY_THE_OWNER');
  for (const s of [again, guest, owner]) await s.app.close();
});

test('declared groups: placing source in a declared group keeps it out of app and private from guests', { timeout: 60_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const groupImports = { ...imports, 'app/settings': imports['app/notes'] };
  const groupTopics = { ...topics, settings: { module: 'app/settings', initialState: [] } };
  const groups = { owner: { members: ['owner'], topics: ['settings', 'source'] } };
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: groupImports, topics: groupTopics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const appDomain = owner.app.genesis.domains.find(d => d.domain === 'app');
  const ownerDomain = owner.app.genesis.domains.find(d => d.domain === 'g-owner');
  assert.equal(appDomain.topics.includes('source'), false, 'source is not duplicated in default app domain');
  assert.equal(ownerDomain.topics.includes('source'), true, 'source lives exclusively in g-owner');
  assert.equal(owner.app.groupOfTopic('source'), owner.app.groupOfTopic('settings'));
  assert.notEqual(owner.app.groupOfTopic('source'), owner.app.groupOfTopic('notes'));
  await owner.app.close();
});

test('a private page rolls back to an earlier private release through the owner extensions, keeping its bytes', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  const ext = privateReleaseExtensions(owner.app);
  const session = { extensions: { call: async (name, args) => ext.methods[name](...args) } };
  const text = value => new TextEncoder().encode(value);
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>First</title>'), type: 'text/html' }], entry: 'app.html' });
  const original = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  await ext.methods['privatePub.publish']({ files: [{ path: 'app.html', bytes: text('<title>Second</title>'), type: 'text/html' }], entry: 'app.html' });
  const restored = await rollbackToRelease(session, original, { encrypted: true });
  assert.equal(restored.rolledBack, true);
  assert.equal(restored.revision, 3);
  assert.equal(restored.treeRoot, original.treeRoot);
  const current = ext.methods['privatePub.list']().publicationsByGroup.default.branches.main.current;
  const opened = await ext.methods['privatePub.open']({ release: current });
  assert.equal(new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes), '<title>First</title>');
  await owner.app.close();
});

test('branch rules on the log: an administrator restricts a branch to an invite and routes it there in one fact; a writer cannot', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const open = account => openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, syncIntervalMs: 0, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  const ext = branchExtensions(owner.app);
  const inviteId = 'a'.repeat(64);
  const routed = await ext.methods['branches.inviteRoute']({ branch: 'supervisor', inviteId, restricted: true, hidden: true });
  assert.deepEqual(routed, { branch: 'supervisor', readLinkToken: `invite:${inviteId}`, restricted: true, hidden: true });
  const listed = await ext.methods['branches.list']();
  assert.equal(listed.defaultBranch, 'main');
  assert.deepEqual(listed.routes, { [`invite:${inviteId}`]: 'supervisor' });
  assert.deepEqual(listed.branches, [{ name: 'supervisor', policy: { read: { mode: 'restricted', links: [`invite:${inviteId}`], hidden: true } } }]);
  // A second invite adds to the readers; the default route and a policy's removal
  await ext.methods['branches.inviteRoute']({ branch: 'supervisor', inviteId: 'b'.repeat(64), restricted: true });
  assert.deepEqual((await ext.methods['branches.list']()).branches[0].policy.read.links, [`invite:${inviteId}`, `invite:${'b'.repeat(64)}`]);
  await ext.methods['branches.route']('default', 'supervisor');
  assert.equal((await ext.methods['branches.list']()).defaultBranch, 'supervisor');
  await assert.rejects(ext.methods['branches.setPolicy']('eng', { kind: 'shared', write: { mode: 'restricted' }, read: { mode: 'all' } }), { code: 'branch_write_policy_unported' });
  await assert.rejects(ext.methods['branches.route']('nobody', 'eng'), { code: 'route_key_invalid' });
  // A writer reads the rules and cannot change them
  const guest = await open('acct:guest');
  await guest.app.sync();
  const guestExt = branchExtensions(guest.app);
  assert.equal((await guestExt.methods['branches.list']()).branches[0].name, 'supervisor');
  await assert.rejects(guestExt.methods['branches.setPolicy']('supervisor', null), { code: 'branch_admin_required' });
  await ext.methods['branches.setPolicy']('supervisor', null);
  assert.deepEqual((await ext.methods['branches.list']()).branches, []);
  for (const s of [owner, guest]) await s.app.close();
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
  const agent = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs(null), builtins, syncIntervalMs: 0,
    identity: createLogIdentity(), ...host.agentRoutes('courier') });
  const roles = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await handKeys(roles);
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
test('a signed-out reader of a public page starts from the owner device\'s checkpoint and fetches only what came after', { timeout: 300_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const N = 300;
  for (let i = 0; i < N; i++) {
    await owner.app.write('notes', 'add', { command: 'add', arguments: { text: `note ${i}` } });
    // Pushed often enough that each write reaches the host's signer within the test's window
    if ((i + 1) % 10 === 0) await owner.app.sync();
  }
  await owner.app.sync();
  // A checkpoint covers final state only (checkpoints are where finality belongs)
  await owner.app.whenFinal('app', { signal: AbortSignal.timeout(60_000) });
  await owner.app.sync();
  await owner.app.sync();
  assert.deepEqual([...owner.app.checkpointNotes], [], 'The owner device published its checkpoint');

  const reader = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins });
  assert.deepEqual([...reader.app.checkpointNotes], []);
  const base = reader.app.session.checkpointBaseOf('notes') ?? reader.app.session.checkpointBaseOf(reader.app.genesis.domains[0].domain);
  assert.ok(base, 'The reader started from a checkpoint');
  assert.equal(reader.app.topic('notes').length, N, 'With the whole state');
  assert.ok(reader.app.familyFacts({}, 1000).facts.length < N - 200, 'Holding only the facts after the checkpoint');
  // Following and merging still reach the facts before it, fetched on demand
  assert.equal((await reader.familyFacts({}, 1000)).facts.length, N);
  await reader.close();

  // A reader that opts out replays, and agrees
  const replay = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins, checkpoints: { trust: 'none' } });
  assert.equal(replay.app.session.checkpointBaseOf(replay.app.genesis.domains[0].domain), undefined);
  assert.deepEqual(replay.app.topic('notes'), owner.app.topic('notes'));
  await replay.close();
  await owner.app.close();
});

test('page access: the owner opens a public page to readers, to signed-in guests, to anyone, and closes it again; a private page refuses', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const access = admissionExtensions(page.app).methods['admission.access'];
  assert.equal((await access(null)).access, 'private');
  for (const [level, openRoles, defaultJoinRole, guests] of [['read', ['reader'], 'reader', null], ['write', ['reader'], 'reader', 'signed-in'], ['write-anonymous', ['reader'], 'reader', 'anyone'], ['private', [], 'writer', null]]) {
    const set = await access(level);
    assert.equal(set.access, level);
    assert.deepEqual([...set.openRoles].sort(), openRoles);
    assert.equal(set.defaultJoinRole, defaultJoinRole);
    assert.equal(set.guests?.who ?? null, guests);
    assert.equal(set.state.access, level);
  }
  // Setting the level the log already reads writes nothing
  const before = page.app.session.authority.latestTimeMs;
  await access('private');
  assert.equal(page.app.session.authority.latestTimeMs, before);
  await assert.rejects(access('everyone'), { code: 'ACCESS_INPUT_INVALID' });
  await page.app.close();

  const privateHost = pageHost();
  const secret = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: true, fetch: privateHost.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await assert.rejects(admissionExtensions(secret.app).methods['admission.access']('read'), { code: 'ACCESS_PRIVATE_LOG' });
  assert.equal((await admissionExtensions(secret.app).methods['admission.access']('private')).access, 'private');
  await secret.app.close();
});

test('a public page is another page\'s upstream: its release is read from its page log without signing in, its files checked by hash', { timeout: 180_000 }, async () => {
  const { fetchUpstreamDescriptor, normalizeUpstreamSpec } = await import('../../session/upstream.mjs');
  const { preparePublication, releaseFileRecord } = await import('../../session/publication.mjs');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const prepared = await preparePublication([{ path: 'index.html', bytes: new TextEncoder().encode('<!doctype html><p>v1') }, { path: 'app.mjs', bytes: new TextEncoder().encode('export {}') }]);
  await page.app.publishRelease({ branch: 'main', treeRoot: prepared.treeRoot, entry: 'index.html', files: releaseFileRecord(prepared.files) });
  const anyone = host.fetchAs(null);
  const spec = normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main' });
  const remote = await fetchUpstreamDescriptor(spec, { fetcher: anyone });
  assert.equal(remote.kind, 'tendril');
  assert.equal(remote.verified, true);
  assert.deepEqual(remote.files.map(f => [f.path, f.hash]), prepared.files.map(f => [f.path, f.hash]).sort());
  assert.equal(remote.files.find(f => f.path === 'index.html').url, `${BASE}index.html`);
  // A branch the page never released, and a signer the follower does not trust, are refused
  await assert.rejects(fetchUpstreamDescriptor(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'beta' }), { fetcher: anyone }), { code: 'UPSTREAM_RELEASE_MISSING' });
  await assert.rejects(fetchUpstreamDescriptor(normalizeUpstreamSpec({ url: BASE, logId: page.app.logId, branch: 'main', trustedSigners: ['b'.repeat(64)] }), { fetcher: anyone }), { code: 'UPSTREAM_SIGNER_UNTRUSTED' });
  await page.app.close();
});

test('a public page\'s Git source is read without signing in (git clone tendril::https://…); writes are refused', { timeout: 180_000 }, async () => {
  const { openPublicSource } = await import('../../session/log-public-source.mjs');
  const { createSourceRepo } = await import('../../contract/source.mjs');
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await admissionExtensions(page.app).methods['admission.access']('read');
  const opened = await openPublicSource(BASE, { fetch: host.fetchAs(null), builtins });
  assert.equal(opened.logId, page.app.logId);
  const meta = await opened.session.extensions.call('source.meta');
  assert.equal(meta.privateLog, false);
  assert.equal(meta.canPush, false);
  const repo = createSourceRepo(opened.session);
  assert.equal((await repo.summary()).defaultBranch, 'main');
  await assert.rejects(opened.session.extensions.call('source.init'), { code: 'PUBLIC_SOURCE_READ_ONLY' });
  await assert.rejects(opened.session.content.put(new Uint8Array(1)), { code: 'PUBLIC_SOURCE_READ_ONLY' });
  await opened.close();
  await page.app.close();
});

test('a signed-in visitor of a write page writes as a guest under its account without joining; limits, bans and withdrawals hold', { timeout: 180_000 }, async () => {
  const guestImports = { 'app/book': `export default {
    reduce(state, tx) {
      const entries = Array.isArray(state) ? state : [];
      return { ok: true, state: [...entries, { text: String(tx.payload.text), by: tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone') }] };
    },
    query(state) { return state; },
  };` };
  const guestTopics = { book: { module: 'app/book', initialState: [] } };
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const admission = admissionExtensions(owner.app).methods;
  await admission['admission.access']('write');
  await new Promise(r => setTimeout(r, 2));
  await admission['admission.guests']({ limits: { perAccount: 2 } });

  const visitor = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports: guestImports, topics: guestTopics, privateLog: false, fetch: host.fetchAs('acct:visitor'), builtins, syncIntervalMs: 0 });
  assert.equal(visitor.joined, false);
  assert.equal(visitor.app.isMember(), false);
  const firstWrite = await (await visitor.app.write('book', 'sign', { text: 'hello' })).finalized();
  assert.equal(firstWrite.outcome, 'accepted', firstWrite.rejectionCode);
  await owner.app.sync();
  assert.deepEqual(await owner.app.query('book', null), [{ text: 'hello', by: 'acct:visitor' }]);
  // No device record for the visitor on the log
  assert.equal((await owner.app.members()).some(m => m.principalHex === visitor.identity.publicKeyHex), false);
  // Past the account's limit the service refuses it
  await (await visitor.app.write('book', 'sign', { text: 'two' })).finalized();
  await visitor.app.write('book', 'sign', { text: 'three' });
  await handKeys(visitor);
  await owner.app.sync();
  assert.equal((await owner.app.query('book', null)).length, 2);

  // Banned: the account writes no more; withdrawn: its entries never happened
  await admission['admission.ban']({ subject: 'account:acct:visitor' });
  assert.deepEqual((await admission['admission.ban'](null)).banned, ['account:acct:visitor']);
  const withdrawn = await admission['admission.withdraw']({ by: 'account:acct:visitor' });
  assert.equal(withdrawn.withdrawn, 2);
  assert.deepEqual(await owner.app.query('book', null), []);
  assert.equal((await admission['admission.withdraw']({ by: 'account:acct:visitor' })).withdrawn, 0);
  // How much history the service keeps: auto by default, all on request
  assert.deepEqual((await admission['admission.history'](null)).history, { keep: 'auto', minAgeDays: 30, minEntries: 10_000 });
  assert.deepEqual((await admission['admission.history']({ keep: 'auto', minAgeDays: 7 })).history, { keep: 'auto', minAgeDays: 7, minEntries: 10_000 });
  assert.deepEqual((await admission['admission.history']('all')).history.keep, 'all');
  await assert.rejects(admission['admission.history']({ keep: 'auto', minEntries: 10 }), /HISTORY_INPUT_INVALID|minEntries/u);
  await Promise.all([visitor.app.close(), owner.app.close()]);
});
