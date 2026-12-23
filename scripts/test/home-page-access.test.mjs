// Home manages the access of the account's private pages as each page's Home keyring (an owner of
// the page log): invites that carry the page keys, removing devices, central access; and a page's
// devices keep the host's central-access keyring in step (session/log-central-access.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { bytesToHex, membersOf, pageRoleOf } from '@chronolog/peer-session';
import { accountSubject, addOwnerAccount, ownerGrantOf, registersOf } from '../../session/log-grants.mjs';
import { openLogPage as openPageLog } from '../../session/log-page.mjs';
// Each open keeps the page's central access and Home link in step once the device is open: wait for it
const openLogPage = async options => { const opened = await openPageLog(options); await opened.background; return opened; };
import { admissionExtensions } from '../../session/log-admission.mjs';
import { homeExtensions, homePageRoutes } from '../../session/log-home.mjs';
import { syncCentralAccess } from '../../session/log-central-access.mjs';
import { homeSealSlot } from './helpers/home-seal.mjs';
import { present } from './helpers/present.mjs';
import { fake } from './helpers/fake.mjs';

const PAGE = 'https://notes.test/', HOME = 'https://home.test/';
const PAGE_ID = 'abcdefghijkl';


/** A page host: the log service under `_tendril/log/*`, the host's page routes, and Home's route to the page. */
function pageHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null, homeInbox = null, central = null, centralOff = false;
  const homeSeal = homeSealSlot();
  const emailBindings = new Map();
  const offer = () => (central && !centralOff ? { keyring: central.publicKeyHex, wrapKey: bytesToHex(central.wrapPublicKey) } : null);
  const owned = async (sub, request) => {
    if (sub === 'access') {
      // As the host's page access summary (server/src/log-service.ts pageAccessSummary)
      const [regs, genesis] = await Promise.all([service.authorityRegisters(logId), service.genesisOf(logId)]);
      const keys = [...membersOf(genesis, regs)];
      const members = keys.filter(pk => pageRoleOf(genesis, regs, pk) !== null)
        .map(publicKey => ({ publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? regs.settledJoins.get(publicKey) ?? null,
          keyring: regs.keyringScopes.get(publicKey)?.replace(/^invite:.*/u, 'invite') ?? null,
          ...(publicKey === genesis.creatorPublicKeyHex ? { creator: true } : {}) }));
      return Response.json({ logId, admissionMode: regs.admissionMode, homeLinked: Boolean(homeSeal.seal && keys.includes(homeSeal.seal.keyring)), members });
    }
    if (sub === 'home-seal') return Response.json({ seal: homeSeal.seal });
    if (sub === 'invite-email') {
      const { inviteId, email } = await request.json();
      emailBindings.set(inviteId, email);
      return Response.json({ inviteId, email, link: `https://service.test/invite/${PAGE_ID}/${inviteId}` });
    }
    if (sub === 'central-access') {
      if (request.method === 'PUT') { centralOff = false; central = createLogIdentity(); return Response.json({ state: 'on', offer: offer() }); }
      if (request.method === 'DELETE') { centralOff = true; central = null; }
      return Response.json({ state: centralOff ? 'off' : 'on' });
    }
    return null;
  };
  const fetchAs = account => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
        ...(account === owner ? { homeInbox, centralAccess: offer() } : {}) });
    }
    if (url.pathname === '/_tendril/log/home-seal') return homeSeal.respond(request);
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await request.json();
      return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    const res = await handler(request);
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  // Home's origin: `_tendril/account/t/<page>/log/<sub>` reaches this page as its owner's Home
  const homeFetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/_tendril/account/overview') return Response.json({ pages: [{ id: PAGE_ID, summary: { log_id: logId } }], pagesNextCursor: null });
    const match = new RegExp(`^/_tendril/account/t/${PAGE_ID}/log/([a-zA-Z-]+)$`, 'u').exec(url.pathname);
    if (!match) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    const request = new Request(url, init);
    const answered = await owned(match[1], request);
    if (answered) return answered;
    return handler(new Request(new URL(`/_tendril/log/${match[1]}${url.search}`, PAGE), { method: init.method, headers: init.headers, ...(init.method === 'GET' ? {} : { body: init.body }) }));
  };
  return { fetchAs, homeFetch, emailBindings, setHomeInbox: key => { homeInbox = key; }, get logId() { return logId; }, get central() { return central; },
    putCentral: () => { centralOff = false; central = createLogIdentity(); }, offCentral: () => { centralOff = true; central = null; } };
}

const imports = {
  'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('Home manages a linked private page as its keyring: invites that carry the keys, removing a device, central access', { timeout: 240_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  // The owner's Home, with its inbox key published
  const homeHost = pageHost();
  const homeDevice = await openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: homeHost.fetchAs('acct:owner') });
  const host = pageHost();
  let published = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})),
    inbox: async input => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; },
    pages: homePageRoutes(HOME, host.homeFetch) }).methods;
  host.setHomeInbox((await homeMethods['homeInbox.ensure']()).inbox);

  // The owner's laptop creates the private page; it links itself to Home with an owner keyring
  const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { text: 'private' } })).finalized();
  assert.equal(laptop.app.members().find(m => m.keyringScope === 'home')?.role, 'owner');
  // A partner's account writes on the page and on Home (each of its devices has its own key per log)
  
  /** @type {import('@chronolog/peer-session/log-service').AuthorityAssertion[]} */
  const partnerWrites = [{ relation: 'grant', subject: accountSubject('acct:partner'), role: 'writer', target: 'page' }];
  assert.equal((await laptop.app.session.submitAuthority(partnerWrites)).ok, true);
  assert.equal((await homeDevice.app.session.submitAuthority(partnerWrites)).ok, true);
  const partnerPage = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:partner') });
  const partnerHome = await openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: homeHost.fetchAs('acct:partner') });
  assert.equal(partnerPage.app.isMember(partnerPage.app.publicKeyHex), true);
  await partnerPage.app.sync();
  await partnerPage.app.close();
  await laptop.app.close();

  // With the laptop gone, Home sees who holds access and invites someone with the page keys
  const access = await homeMethods['homePages.access'](PAGE_ID);
  assert.equal(access.managedByHome, true);
  const invite = await homeMethods['homePages.invite'](PAGE_ID, { role: 'reader' });
  assert.ok('fragment' in invite, 'an owner invites at once, with no proposal');
  assert.equal(invite.carriesKeys, true);
  assert.match(invite.fragment, /^invite=[0-9a-f]{64}$/u);
  const bound = await homeMethods['homePages.invite'](PAGE_ID, { role: 'writer', email: 'friend@example.test' });
  assert.ok('fragment' in bound, 'and binds the email invite');
  assert.equal(host.emailBindings.get(bound.inviteId), 'friend@example.test');
  assert.match(bound.link, new RegExp(`/invite/${PAGE_ID}/${bound.inviteId}#invite=[0-9a-f]{64}$`, 'u'));

  // The invitee's device opens the page with nobody else online
  const visitor = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(null) });
  const redeemed = (await admissionExtensions(visitor.app, { onJoined: visitor.bindTopics }).methods['admission.redeem'](invite.fragment));
  assert.equal(redeemed.waitingForKeys, false);
  assert.deepEqual(/** @type {{ text: string }[]} */ (visitor.app.topic('notes')).map(n => n.text), ['private']);

  // Home removes the device; the page keys rotate past it
  await homeMethods['homePages.remove'](PAGE_ID, visitor.app.publicKeyHex);
  const after = await homeMethods['homePages.access'](PAGE_ID);
  assert.equal(after.members.some(m => m.publicKey === visitor.app.publicKeyHex), false);
  await visitor.app.close();

  // Central access from Home: the host's keyring joins as a key courier, and leaves again
  await homeMethods['homePages.central'](PAGE_ID, true);
  const withCentral = await homeMethods['homePages.access'](PAGE_ID);
  assert.deepEqual(withCentral.members.filter(m => m.keyring === 'central').map(m => [m.publicKey, m.role]), [[host.central.publicKeyHex, 'courier']]);
  await homeMethods['homePages.central'](PAGE_ID, false);
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).members.some(m => m.keyring === 'central'), false);

  // Home's roster: the people's accounts, their role on Home, the role it maps to on pages, and
  // where it comes from (a Personal Home follows no team roster: every role is Home's own)
  await homeDevice.app.sync();
  const roster = await homeMethods['homeDevices.roster']();
  assert.deepEqual(roster.accounts.map(a => [a.accountId, a.homeRole, a.pageRole, a.source, a.devices.length]), [['acct:owner', 'owner', 'admin', 'home', 1], ['acct:partner', 'writer', 'writer', 'home', 1]]);
  assert.equal(roster.rosterLogId, undefined);
  // Removing the partner's device in Home removes the account from a page that does not follow
  // Home's list (its last Home device) by hand (scripts/test/home-delegation.test.mjs: pages that follow)
  const removed = await homeMethods['admission.removeHomeDevice'](partnerHome.app.publicKeyHex);
  assert.deepEqual(removed, { removed: true, removedFrom: [PAGE_ID], pendingAccess: [], followingHome: [] });
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).members.some(m => m.accountId === 'acct:partner'), false);
  await partnerHome.app.close();
  await homeDevice.app.close();
});

test('a page\'s administrator device keeps the host\'s central-access keyring in step with what the host offers', { timeout: 120_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  // The host offers its keyring from the start: the owner's device admits it as it opens the page
  host.putCentral();
  const first = host.central.publicKeyHex;
  const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  const central = () => laptop.app.members().filter(m => m.keyringScope === 'central').map(m => m.principalHex);
  assert.deepEqual(central(), [first]);
  assert.equal(await syncCentralAccess(laptop.app, undefined), null, 'the host said nothing');
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: first, wrapKey: bytesToHex(host.central.wrapPublicKey) }), { admitted: false, removed: [] });
  // Members seal it the page keys: a device that later holds its secret could open them
  assert.equal(laptop.app.members().find(m => m.principalHex === first)?.role, 'courier');
  // A replaced keyring retires the old one
  host.putCentral();
  const second = host.central.publicKeyHex;
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: second, wrapKey: bytesToHex(host.central.wrapPublicKey) }), { admitted: true, removed: [first] });
  // Turned off at the host: the keyring leaves the log
  assert.deepEqual(await syncCentralAccess(laptop.app, null), { admitted: false, removed: [second] });
  assert.deepEqual(central(), []);
  // Paranoid mode removes keyrings and admits none
  await admissionExtensions(laptop.app).methods['admission.paranoid'](true);
  host.putCentral();
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: host.central.publicKeyHex, wrapKey: bytesToHex(host.central.wrapPublicKey) }), { admitted: false, removed: [] });
  await laptop.app.close();
});

for (const several of [false, true]) {
  test(`an administrator's device follows the host's central access${several ? ' where two approve' : ''}: a new keyring takes the old one's place, and off takes it away`, { timeout: 120_000 }, async t => {
    const builtins = createBuiltinRuntime(), host = pageHost();
    const open = async (/** @type {string} */ account) => {
      const opened = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(account) });
      t.after(() => opened.app.close());
      return opened;
    };
    host.putCentral();
    const first = host.central.publicKeyHex, owner = await open('acct:owner');
    /** @type {import('@chronolog/peer-session/log-service').AuthorityAssertion[]} */
    const administers = [{ relation: 'grant', subject: accountSubject('acct:helper'), role: 'admin', target: 'page' }];
    assert.equal((await owner.app.session.submitAuthority(administers)).ok, true);
    if (several) {
      await addOwnerAccount(owner.app, 'acct:partner');
      const partner = await open('acct:partner');
      await owner.app.sync();
      const { pageOwnerExtensions } = await import('../../session/log-admission.mjs');
      await pageOwnerExtensions(owner.app).methods['governance.setQuorum']({ threshold: 2, roles: [], accounts: ['acct:owner', 'acct:partner'] });
      await partner.app.close();
    }
    const helper = await open('acct:helper');
    assert.equal(helper.app.members().find(m => m.principalHex === helper.app.publicKeyHex)?.role, 'admin');
    const central = () => helper.app.members().filter(m => m.keyringScope === 'central').map(m => m.principalHex);
    assert.deepEqual(central(), [first]);
    host.putCentral();
    const second = host.central.publicKeyHex;
    assert.deepEqual(await syncCentralAccess(helper.app, { keyring: second, wrapKey: bytesToHex(host.central.wrapPublicKey) }), { admitted: true, removed: [first] });
    assert.deepEqual(central(), [second]);
    host.offCentral();
    assert.deepEqual(await syncCentralAccess(helper.app, null), { admitted: false, removed: [second] });
    await owner.app.sync();
    assert.deepEqual(owner.app.members().filter(m => m.keyringScope === 'central'), [], 'the owner sees it gone');
  });
}

test('governance by roles, or by an M-of-N quorum: a gated change becomes a proposal another approver endorses', { timeout: 180_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const open = account => openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(account) });
  const { pageOwnerExtensions } = await import('../../session/log-admission.mjs');
  const owner = await open('acct:owner');
  // A second owner account (as the host's owner sync names one: a member of `grp:owners`)
  await addOwnerAccount(owner.app, 'acct:partner');
  const partner = await open('acct:partner');
  assert.equal(partner.app.isAdministrator(), true);
  const mine = (pageOwnerExtensions(owner.app).methods), theirs = (pageOwnerExtensions(partner.app).methods);
  // Roles by default: an owner's device changes the owner grant alone
  assert.equal((await mine['governance.state']()).quorum, null);
  assert.equal((await mine['admission.ownerGrant']('writer')).proposed, undefined);
  assert.equal((await mine['admission.ownerGrant']('admin')).proposed, undefined);
  // Two of the two owner accounts
  await mine['governance.setQuorum']({ threshold: 2, roles: [], accounts: ['acct:owner', 'acct:partner'] });
  await partner.app.sync();
  const state = await theirs['governance.state']();
  assert.equal(state.quorum.threshold, 2);
  assert.equal(state.approver, true);
  const changed = await mine['admission.ownerGrant']('writer');
  assert.ok(changed.proposed?.proposalId, 'the change waits for a second approver');
  assert.equal(ownerGrantOf(registersOf(owner.app)), 'owner');
  await partner.app.sync();
  const [pending] = (await theirs['governance.state']()).proposals;
  assert.deepEqual(pending.summary, ["Give the owner's new devices the writer role"]);
  assert.equal((await theirs['governance.endorse'](pending.proposalId)).result.applied, true);
  await owner.app.sync();
  assert.equal(ownerGrantOf(registersOf(owner.app)), 'writer');

  // Administrators are covered too: making somebody one waits, a writer is let in by one administrator
  const { syncAgentRoles } = await import('../../session/log-page.mjs');
  const writer = createLogIdentity().publicKeyHex, administrator = createLogIdentity().publicKeyHex;
  const approve = async (/** @type {string} */ key, /** @type {string} */ role) => /** @type {{ proposed?: { proposalId: string } }} */ (await mine['admission.approve'](key, role)).proposed;
  assert.equal(await approve(writer, 'writer'), undefined);
  const promoted = present(await approve(administrator, 'administrator'));
  assert.equal(owner.app.members().some(m => m.principalHex === administrator), false);
  await partner.app.sync();
  assert.equal((await theirs['governance.endorse'](promoted.proposalId)).result.applied, true);
  await owner.app.sync();
  assert.equal(owner.app.members().find(m => m.principalHex === administrator)?.role, 'admin');
  await assert.rejects(mine['admission.invite']({ role: 'administrator' }), { code: 'ADMISSION_INVITE_QUORUM' });
  assert.equal((await mine['admission.invite']({ role: 'writer' })).role, 'writer');

  // The page's agents get their roles as the host says; one that manages the page waits, asked for once
  const agents = [{ accountId: 'agent:writes', role: /** @type {const} */ ('courier') }, { accountId: 'agent:manages', role: /** @type {const} */ ('admin') }];
  await syncAgentRoles(owner.app, agents);
  await syncAgentRoles(owner.app, agents);
  const roles = [...registersOf(owner.app).grants.values()].filter(g => g.subject.startsWith('acct:agent:')).map(g => `${g.subject} ${g.role}`).sort();
  assert.deepEqual(roles, ['acct:agent:writes courier', 'acct:agent:writes writer']);
  assert.deepEqual((await mine['governance.state']()).proposals.map(p => p.summary), [['Make agent:manages administrator']]);
  for (const s of [owner, partner]) await s.app.close();
});

test('a quorum for owners is extended to administrators by setting it again', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const owner = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins: createBuiltinRuntime(), settlement: { slackMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  const { pageOwnerExtensions } = await import('../../session/log-admission.mjs');
  const mine = pageOwnerExtensions(owner.app).methods;
  assert.equal((await owner.app.session.submitAuthority([{ relation: 'quorum', quorum: { gated: ['govern'], threshold: 1, approvers: 'holders:govern' } }])).ok, true);
  const before = await mine['governance.state']();
  assert.equal(before.coversAdministrators, false);
  assert.deepEqual(before.settings, { threshold: 1, roles: ['owner'], accounts: [] });
  await mine['governance.setQuorum'](before.settings);
  const after = await mine['governance.state']();
  assert.equal(after.coversAdministrators, true);
  assert.deepEqual(after.settings, before.settings);
  await owner.app.close();
});
