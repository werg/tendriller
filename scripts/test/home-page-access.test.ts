// Home manages the access of the account's private pages as each page's Home keyring (an owner of
// the page log): invites that carry the page keys, removing devices, central access; and a page's
// devices keep the host's central-access keyring in step (session/log-central-access.ts).
import { approvesNewcomers } from '../../contract/page-rules.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime,
  decodeLogValue, encodeLogWire, type AuthorityAssertion,
} from '@chronolog/peer-session/log-service';
import { agree, bytesToHex, deviceSubjectOf, membersOf, pageRoleOf, principalOfSubject, ruleStatement, type KeyHex } from '@chronolog/peer-session';
import { accountSubject, addOwnerAccount, ownerGrantOf, registersOf } from '../../session/log-grants.ts';
import { openLogPage as openPageLog, syncAgentRoles } from '../../session/log-page.ts';
import { admissionExtensions, pageOwnerExtensions } from '../../session/log-admission.ts';
import { homeExtensions, homePageRoutes, type HostKeysState } from '../../session/log-home.ts';
import { syncCentralAccess } from '../../session/log-central-access.ts';
import { seenDevices } from '../../session/log-arrivals.ts';
import { recoveryExtensions } from '../../session/log-recovery.ts';
import { governanceExtensions } from '../../session/log-governance.ts';
import { homeSealSlot } from './helpers/home-seal.ts';
import { present } from './helpers/present.ts';
import { fake } from './helpers/fake.ts';

// Each open keeps the page's central access and Home link in step once the device is open: wait for it
const openLogPage = async (options: Parameters<typeof openPageLog>[0]) => {
  const opened = await openPageLog(options);
  await opened.background;
  return opened;
};

const PAGE = 'https://notes.test/', HOME = 'https://home.test/';
const PAGE_ID = 'abcdefghijkl';

/** A page host: the log service under `_tendril/log/*`, the host's page routes, and Home's route to the page. */
function pageHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: [new URL(PAGE).origin, new URL(HOME).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({
    call: async (method: string, args: unknown[]) => Reflect.apply(Reflect.get(service, method), service, args),
  }, { prefix: '/_tendril/log' });
  let logId: string | null = null;
  let homeInbox: string | null = null;
  let central: ReturnType<typeof createLogIdentity> | null = null;
  let centralOff = false;
  const homeSeal = homeSealSlot();
  const emailBindings = new Map<string, string>();
  const offer = () => (central && !centralOff ? { keyring: central.publicKeyHex, wrapKey: bytesToHex(central.wrapPublicKey) } : null);
  const owned = async (sub: string, request: Request): Promise<Response | null> => {
    if (sub === 'access') {
      // As the host's page access summary (server/src/log-service.ts pageAccessSummary)
      const currentLogId = present(logId);
      const [regs, genesis] = await Promise.all([service.authorityRegisters(currentLogId), service.heldGenesis(currentLogId)]);
      const keys = [...membersOf(genesis, regs)];
      const members = keys.filter(pk => pageRoleOf(genesis, regs, pk) !== null)
        .map(publicKey => ({
          publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? null,
          keyring: regs.keyringScopes.get(publicKey)?.replace(/^invite:.*/u, 'invite') ?? null,
          ...(publicKey === genesis.creator ? { creator: true } : {}),
        }));
      return Response.json({ logId, approvesNewcomers: approvesNewcomers(regs), homeLinked: Boolean(homeSeal.seal && keys.includes(principalOfSubject(deviceSubjectOf(homeSeal.seal.keyring)))), members });
    }
    if (sub === 'home-seal') return request.method === 'PUT' ? homeSeal.respond(request) : Response.json({ seal: homeSeal.seal });
    if (sub === 'invite-email') {
      const { inviteId, email } = await request.json() as { inviteId: string; email: string };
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
  const fetchAs = (account: string | null) => async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      let genesisWire: string | undefined;
      if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost */ }
      return Response.json({
        logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex,
        finality: 'host', accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
        ...(account === owner ? { homeInbox, centralAccess: offer() } : {}),
      });
    }
    if (url.pathname === '/_tendril/log/home-seal') return homeSeal.respond(request);
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await request.json() as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(present(logId), { deviceHex, accountId: present(account), issuedAtMs: Date.now() }));
    }
    const res = present(await handler(await homeSeal.request(request)));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      logId = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } }).result?.logId ?? logId;
    }
    return res;
  };
  // Home's origin: `_tendril/account/t/<page>/log/<sub>` reaches this page as its owner's Home
  const homeFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.pathname === '/_tendril/account/overview') return Response.json({ pages: [{ id: PAGE_ID, summary: { log_id: logId } }], pagesNextCursor: null });
    const match = new RegExp(`^/_tendril/account/t/${PAGE_ID}/log/([a-zA-Z-]+)$`, 'u').exec(url.pathname);
    if (!match) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    const request = new Request(url, init);
    const answered = await owned(match[1], request);
    if (answered) return answered;
    return present(await handler(new Request(new URL(`/_tendril/log/${match[1]}${url.search}`, PAGE), {
      method: init.method, headers: init.headers, ...(init.method === 'GET' ? {} : { body: init.body }),
    })));
  };
  return {
    fetchAs, homeFetch, emailBindings,
    setHomeInbox: (key: string | null) => { homeInbox = key; },
    get logId() { return logId; },
    get central() { return central; },
    get homeSeal() { return homeSeal.seal; },
    offer,
    putCentral: () => { centralOff = false; central = createLogIdentity(); },
    offCentral: () => { centralOff = true; central = null; },
  };
}

const imports = {
  'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('Home manages a linked private page as its keyring: invites that carry the keys, removing a device, central access', { timeout: 240_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const builtins = createBuiltinRuntime();
  // The owner's Home, with its inbox key published
  const homeHost = pageHost();
  const homeDevice = await openLogPage({
    base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: homeHost.fetchAs('acct:owner'),
  });
  const host = pageHost();
  let published: string | null = null;
  const homeMethods = homeExtensions(homeDevice.app, {
    identity: homeDevice.identity, backup: fake(async () => ({})),
    inbox: async (input?: { wrapKeyHex: string }) => { if (input) published = input.wrapKeyHex; return { wrapKeyHex: published }; },
    pages: homePageRoutes(HOME, host.homeFetch, 'https://service.example/invite/homeaaaaaaaa/'),
  }).methods;
  host.setHomeInbox((await homeMethods['homeInbox.ensure']()).inbox);

  // The owner's laptop creates the private page; it links itself to Home with an owner keyring
  const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { text: 'private' } })).finalized();
  assert.equal(laptop.app.members().find(m => m.keyringScope === 'home')?.role, 'owner');
  // A partner's account writes on the page and on Home (each of its devices has its own key per log)
  const partnerWrites: AuthorityAssertion[] = [{ relation: 'grant', subject: accountSubject('acct:partner'), role: 'writer', target: 'page' }];
  assert.equal((await laptop.app.session.submitAuthority(partnerWrites)).ok, true);
  assert.equal((await homeDevice.app.session.submitAuthority(partnerWrites)).ok, true);
  const partnerPage = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:partner') });
  const partnerHome = await openLogPage({
    base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: homeHost.fetchAs('acct:partner'),
  });
  assert.equal(partnerPage.app.isMember(partnerPage.app.id), true);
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
  assert.equal(invite.link, `https://service.example/invite/${PAGE_ID}/${invite.inviteId}#${invite.fragment}`, 'they sign in at the service, as the page shows itself to nobody it does not know');
  const bound = await homeMethods['homePages.invite'](PAGE_ID, { role: 'writer', email: 'friend@example.test' });
  assert.ok('fragment' in bound, 'and binds the email invite');
  assert.equal(host.emailBindings.get(present(bound.inviteId)), 'friend@example.test');
  assert.match(present(bound.link), new RegExp(`/invite/${PAGE_ID}/${present(bound.inviteId)}#invite=[0-9a-f]{64}$`, 'u'));

  // The invitee's device opens the page with nobody else online
  const visitor = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(null) });
  const redeemed = await admissionExtensions(visitor.app, { onJoined: visitor.bindTopics }).methods['admission.redeem'](invite.fragment);
  assert.equal(redeemed.waitingForKeys, false);
  assert.deepEqual((visitor.app.topic('notes') as Array<{ text: string }>).map(n => n.text), ['private']);

  // Home removes the device; the page keys rotate past it
  await homeMethods['homePages.remove'](PAGE_ID, visitor.app.id);
  const after = await homeMethods['homePages.access'](PAGE_ID);
  assert.equal(present(after.members).some(m => m.publicKey === visitor.app.id), false);
  await visitor.app.close();

  // Central access from Home: the host's keyring joins as a key courier, and leaves again
  await homeMethods['homePages.central'](PAGE_ID, true);
  const withCentral = await homeMethods['homePages.access'](PAGE_ID);
  assert.deepEqual(present(withCentral.members).filter(m => m.keyring === 'central').map(m => [m.publicKey, m.role]), [[host.central!.id, 'courier']]);
  await homeMethods['homePages.central'](PAGE_ID, false);
  assert.equal(present((await homeMethods['homePages.access'](PAGE_ID)).members).some(m => m.keyring === 'central'), false);

  // Home's roster: the people's accounts, their role on Home, the role it maps to on pages, and
  // where it comes from (a Personal Home follows no team roster: every role is Home's own)
  await homeDevice.app.sync();
  const roster = await homeMethods['homeDevices.roster']();
  assert.deepEqual(roster.accounts.map(a => [a.accountId, a.homeRole, a.pageRole, a.source, a.devices.length]), [['acct:owner', 'owner', 'admin', 'home', 1], ['acct:partner', 'writer', 'writer', 'home', 1]]);
  assert.equal(roster.rosterLogId, undefined);
  // Removing the partner's device in Home removes the account from a page that does not follow
  // Home's list (its last Home device) by hand (scripts/test/home-delegation.test.ts: pages that follow)
  const removed = await homeMethods['admission.removeHomeDevice'](partnerHome.app.id);
  assert.deepEqual(removed, { removed: true, removedFrom: [PAGE_ID], pendingAccess: [], followingHome: [] });
  assert.equal(present((await homeMethods['homePages.access'](PAGE_ID)).members).some(m => m.accountId === 'acct:partner'), false);
  await partnerHome.app.close();
  await homeDevice.app.close();
});

test('a page\'s administrator device keeps the host\'s central-access keyring in step with what the host offers', { timeout: 120_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  // The host offers its keyring from the start: the owner's device admits it as it opens the page
  host.putCentral();
  const firstKey = host.central!.publicKeyHex, first = host.central!.id;
  const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  const central = () => laptop.app.members().filter(m => m.keyringScope === 'central').map(m => m.principalHex);
  assert.deepEqual(central(), [first]);
  assert.equal(await syncCentralAccess(laptop.app, undefined), null, 'the host said nothing');
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: firstKey, wrapKey: bytesToHex(host.central!.wrapPublicKey) }), { admitted: false, removed: [] });
  // Members seal it the page keys: a device that later holds its secret could open them
  assert.equal(laptop.app.members().find(m => m.principalHex === first)?.role, 'courier');
  // A replaced keyring retires the old one
  host.putCentral();
  const secondKey = host.central!.publicKeyHex, second = host.central!.id;
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: secondKey, wrapKey: bytesToHex(host.central!.wrapPublicKey) }), { admitted: true, removed: [first] });
  // Turned off at the host: the keyring leaves the log
  assert.deepEqual(await syncCentralAccess(laptop.app, null), { admitted: false, removed: [second] });
  assert.deepEqual(central(), []);
  // Paranoid mode removes keyrings and admits none
  await admissionExtensions(laptop.app).methods['admission.paranoid'](true);
  host.putCentral();
  assert.deepEqual(await syncCentralAccess(laptop.app, { keyring: host.central!.publicKeyHex, wrapKey: bytesToHex(host.central!.wrapPublicKey) }), { admitted: false, removed: [] });
  await laptop.app.close();
});

// `todo`: Chronolog 0.26.0 refuses this removal under a rule that counts a named group (fixed in 0.27.0)
for (const several of [false, true]) {
  test(`an administrator's device follows the host's central access${several ? ' where two approve' : ''}: a new keyring takes the old one's place, and off takes it away`, { todo: several, timeout: 120_000 }, async t => {
    const builtins = createBuiltinRuntime(), host = pageHost();
    const open = async (account: string) => {
      const opened = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(account) });
      t.after(() => opened.app.close());
      return opened;
    };
    host.putCentral();
    const first = host.central!.id, owner = await open('acct:owner');
    const administers: AuthorityAssertion[] = [{ relation: 'grant', subject: accountSubject('acct:helper'), role: 'admin', target: 'page' }];
    assert.equal((await owner.app.session.submitAuthority(administers)).ok, true);
    if (several) {
      await addOwnerAccount(owner.app, 'acct:partner');
      const partner = await open('acct:partner');
      await owner.app.sync();
      await owner.app.confirmDevice(partner.app.id);
      await pageOwnerExtensions(owner.app).methods['governance.setQuorum']({ threshold: 2, roles: [], accounts: ['acct:owner', 'acct:partner'] });
      await partner.app.close();
    }
    const helper = await open('acct:helper');
    await owner.app.sync();
    await owner.app.confirmDevice(helper.app.id);
    await helper.app.sync();
    assert.equal(helper.app.members().find(m => m.principalHex === helper.app.id)?.role, 'admin');
    const central = () => helper.app.members().filter(m => m.keyringScope === 'central').map(m => m.principalHex);
    assert.deepEqual(central(), [first]);
    host.putCentral();
    const secondKey = host.central!.publicKeyHex, second = host.central!.id;
    assert.deepEqual(await syncCentralAccess(helper.app, { keyring: secondKey, wrapKey: bytesToHex(host.central!.wrapPublicKey) }), { admitted: true, removed: [first] });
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
  const open = (account: string) => openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs(account) });
  const owner = await open('acct:owner');
  // A second owner account (as the host's owner sync names one: a member of `grp:owners`)
  await addOwnerAccount(owner.app, 'acct:partner');
  const partner = await open('acct:partner');
  await owner.app.sync();
  await owner.app.confirmDevice(partner.app.id);
  await partner.app.sync();
  assert.equal(partner.app.can('govern'), true);
  const mine = pageOwnerExtensions(owner.app).methods, theirs = pageOwnerExtensions(partner.app).methods;
  // Roles by default: an owner's device changes the owner grant alone
  assert.equal((await mine['governance.state']()).quorum, null);
  const ownerGrant = async (role: 'owner' | 'admin' | 'writer') =>
    (await mine['admission.ownerGrant'](role)) as { proposed?: { proposalId: string } };
  assert.equal((await ownerGrant('writer')).proposed, undefined);
  assert.equal((await ownerGrant('admin')).proposed, undefined);
  // Two of the two owner accounts
  await mine['governance.setQuorum']({ threshold: 2, roles: [], accounts: ['acct:owner', 'acct:partner'] });
  await partner.app.sync();
  const state = await theirs['governance.state']();
  assert.equal(present(state.quorum).need, 2);
  assert.equal(state.approver, true);
  const changed = await ownerGrant('writer');
  assert.ok(changed.proposed?.proposalId, 'the change waits for a second approver');
  assert.equal(ownerGrantOf(registersOf(owner.app)), 'owner');
  await partner.app.sync();
  const [pending] = (await theirs['governance.state']()).proposals;
  assert.deepEqual(pending.summary, ["Give the owner's new devices the writer role"]);
  assert.equal((await theirs['governance.endorse'](pending.proposalId)).result.applied, true);
  await owner.app.sync();
  assert.equal(ownerGrantOf(registersOf(owner.app)), 'writer');

  // Administrators are covered too: making somebody one waits, a writer is let in by one administrator
  const writer = createLogIdentity().publicKeyHex, administratorIdentity = createLogIdentity(), administrator = administratorIdentity.publicKeyHex;
  const approve = async (key: string, role: string) =>
    ((await mine['admission.approve'](key, role)) as { proposed?: { proposalId: string } }).proposed;
  assert.equal(await approve(writer, 'writer'), undefined);
  const promoted = present(await approve(administrator, 'administrator'));
  assert.equal(owner.app.members().some(m => m.principalHex === administratorIdentity.id), false);
  await partner.app.sync();
  assert.equal((await theirs['governance.endorse'](promoted.proposalId)).result.applied, true);
  await owner.app.sync();
  assert.equal(owner.app.members().find(m => m.principalHex === administratorIdentity.id)?.role, 'admin');
  await assert.rejects(mine['admission.invite']({ role: 'administrator' }), { code: 'ADMISSION_INVITE_QUORUM' });
  assert.equal(present(await mine['admission.invite']({ role: 'writer' })).role, 'writer');

  // The page's agents get their roles as the host says; one that manages the page waits, asked for once
  const agents = [{ accountId: 'agent:writes', role: 'courier' as const }, { accountId: 'agent:manages', role: 'admin' as const }];
  await syncAgentRoles(owner.app, agents);
  await syncAgentRoles(owner.app, agents);
  const roles = [...present(registersOf(owner.app)).grants.values()].filter(g => g.subject.startsWith('acct:agent:')).map(g => `${g.subject} ${g.role}`).sort();
  assert.deepEqual(roles, ['acct:agent:writes courier', 'acct:agent:writes writer']);
  assert.deepEqual((await mine['governance.state']()).proposals.map(p => p.summary), [['Make agent:manages administrator']]);
  for (const s of [owner, partner]) await s.app.close();
});

test('a quorum for owners is extended to administrators by setting it again', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const owner = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins: createBuiltinRuntime(), settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
  const mine = pageOwnerExtensions(owner.app).methods;
  // An assistant that publishes does so until several people confirm who owns the page
  const hosted = [{ accountId: 'mcp:writes', role: 'writer' as const, publishes: true }];
  const roles = () => [...present(registersOf(owner.app)).grants.values()].filter(g => g.subject === accountSubject('mcp:writes')).map(g => `${g.role} ${g.target}`).sort();
  await syncAgentRoles(owner.app, [], hosted);
  await syncAgentRoles(owner.app, [], hosted);
  assert.deepEqual(roles(), ['admin branch:main', 'admin branch:preview', 'publisher page', 'writer page']);
  assert.equal((await owner.app.session.submitAuthority([ruleStatement({ at: '/', may: ['govern', 'renew'], ways: [agree({ of: ['has:govern'], need: 1 })] })])).ok, true);
  await syncAgentRoles(owner.app, [], hosted);
  assert.deepEqual(roles(), ['writer page']);
  const before = await mine['governance.state']();
  assert.equal(before.coversAdministrators, false);
  assert.deepEqual(present(before.settings), { threshold: 1, roles: ['owner'], accounts: [] });
  await mine['governance.setQuorum'](before.settings);
  const after = await mine['governance.state']();
  assert.equal(after.coversAdministrators, true);
  assert.deepEqual(after.settings, before.settings);
  // Letting each replace their own key is part of what is set, and said; left out, it is off
  const own = { ...present(after.settings), renewOwnKeyrings: true };
  const { proposed } = await mine['governance.setQuorum'](own);
  // (one approver, who is this one: it is done at once)
  assert.equal(proposed, null);
  const renewing = await mine['governance.state']();
  assert.deepEqual([renewing.quorum?.renewOwnKeyrings, renewing.settings], [true, own]);
  await mine['governance.setQuorum'](before.settings);
  assert.equal((await mine['governance.state']()).quorum?.renewOwnKeyrings, false);
  await owner.app.close();
});

for (const keptInHome of [false, true]) {
  test(`"Only I hold the key": nothing the host held opens Home or the page any more, and Home still does, ${keptInHome ? 'with the page kept in Home' : 'with the page known only by its seal'}`, { timeout: 240_000 }, async () => {
    const home = await import('../../docs/tutorial/templates/home/domain.ts');
    const builtins = createBuiltinRuntime();
    const homeHost = pageHost(), host = pageHost();
    homeHost.putCentral();
    const openHome = () => openLogPage({
      base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
      definition: home.definition, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: homeHost.fetchAs('acct:owner'),
    });
    const homeDevice = await openHome();
    let published: string | null = null;
    let earlier: string | null = null;
    let choice: HostKeysState = 'kept';
    let enrollment: string | null = null;
    let hosted = false;
    let stopAt: string | null = null;
    const steps: string[] = [];
    type HostKeysFn = NonNullable<Parameters<typeof homeExtensions>[1]['hostKeys']>;
    const hostKeys: HostKeysFn = async (input: { action?: string; after?: unknown }) => {
      if (input.action) {
        steps.push(input.action);
        if (stopAt === input.action) { stopAt = null; throw Error('the connection broke'); }
      }
      if (!input.action) {
        return { state: choice, ...(input.after === undefined ? {} : { pages: [{ id: PAGE_ID, logId: present(host.logId), kept: Boolean(host.offer()) }], next: null }) };
      }
      if (input.action === 'leave' && choice !== 'leaving') { choice = 'leaving'; earlier = published; published = null; }
      if (input.action === 'forget') { host.offCentral(); return { pages: [{ id: PAGE_ID, logId: present(host.logId), kept: false }], next: null }; }
      if (input.action === 'finish') choice = 'none';
      return { state: choice };
    };
    const extensions = (device: typeof homeDevice) => homeExtensions(device.app, {
      identity: device.identity,
      // As server/src/home-recovery.ts and host-keys.ts answer
      backup: fake(async input => {
        if (!input) return { accountStorage: true, passkeyStorage: true, enrollment, hosted, passkey: false };
        if (input.action === 'forget') hosted = false;
        return {};
      }),
      inbox: async (input?: { wrapKeyHex: string }) => {
        if (input) { published = input.wrapKeyHex; return { ok: true }; }
        return { wrapKeyHex: published, ...(published === null && choice === 'leaving' ? { renew: earlier ?? '' } : {}) };
      },
      central: async (method?: 'GET' | 'PUT' | 'DELETE') => {
        if (method === 'DELETE') homeHost.offCentral();
        return { state: homeHost.offer() ? 'on' : 'off', offer: homeHost.offer() };
      },
      hostKeys,
      pages: homePageRoutes(HOME, host.homeFetch),
    }).methods;
    const methods = extensions(homeDevice);
    host.setHomeInbox((await methods['homeInbox.ensure']()).inbox);
    host.putCentral();
    const laptop = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
    await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { text: 'before' } })).finalized();
    const seal = host.homeSeal!;
    if (keptInHome) await methods['homeLink.secret']({ logId: laptop.app.logId, origin: new URL(PAGE).origin, pageId: PAGE_ID, seal });
    const held = { home: homeHost.central!.id, page: host.central!.id, link: principalOfSubject(deviceSubjectOf(seal.keyring)) };
    assert.ok(homeDevice.app.isMember(held.home) && laptop.app.isMember(held.page) && laptop.app.isMember(held.link), 'the host held a key to each');
    await laptop.app.close();

    // Chosen before the person holds a code of their own: nothing happens
    hosted = true;
    enrollment = 'e';
    assert.deepEqual(await methods['hostKeys.leave']({ wait: true }), { state: 'kept', changed: false, later: [] });
    hosted = false;
    assert.deepEqual(await methods['hostKeys.status'](), { state: 'kept', pages: [PAGE_ID] });
    // A run that stops half way goes on at the next one
    stopAt = 'finish';
    await assert.rejects(methods['hostKeys.leave']({ wait: true }), /connection broke/u);
    assert.equal(choice, 'leaving');
    const linkAfterFirst = host.homeSeal!.keyring;
    assert.deepEqual(await methods['hostKeys.leave']({ wait: true }), { state: 'none', changed: true, later: [] });
    assert.equal(host.homeSeal!.keyring, linkAfterFirst, 'a page already done is not done again');
    assert.deepEqual(await methods['hostKeys.status'](), { state: 'none', pages: [] });
    const count = steps.length;
    assert.equal((await methods['hostKeys.leave']({ wait: true })).changed, false);
    assert.equal(steps.length, count, 'and once through, nothing is asked again');

    // None of the keys the host held is on a log any more; the page has one Home keyring, a new one
    await homeDevice.app.sync();
    assert.equal(homeDevice.app.isMember(held.home), false);
    assert.notEqual(published, earlier);
    const again = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner') });
    assert.equal(again.app.isMember(held.page), false);
    assert.equal(again.app.isMember(held.link), false);
    assert.deepEqual(again.app.keyrings({ scope: 'home' }).map(m => m.principalHex), [principalOfSubject(deviceSubjectOf(host.homeSeal!.keyring))]);
    // Home still opens the page with nobody else online, what was written before included
    const { secret } = await methods['homeLink.secret']({ logId: again.app.logId, origin: new URL(PAGE).origin, pageId: PAGE_ID, seal: host.homeSeal });
    assert.equal((await admissionExtensions(again.app, { onJoined: again.bindTopics }).methods['admission.keyring.unlock'](secret)).unlocked, true);
    await again.bindTopics();
    assert.deepEqual(((again.app.topic('notes') ?? []) as Array<{ text: string }>).map(n => n.text), ['before']);
    await again.app.close();
    await homeDevice.app.close();
  });
}

test('a device that joins between a page\'s opening and its first look at the person\'s devices is news', async () => {
  const [self, tablet, laptop] = ['1', '2', '3'].map(digit => digit.repeat(64)), store = new MemoryBytesStore();
  const looks = () => seenDevices(fake<Parameters<typeof seenDevices>[0]>({ logId: 'log', publicKeyHex: self as KeyHex }), { store }).unseen([tablet, laptop], new Set([self, tablet]));
  assert.deepEqual(await looks(), { news: [laptop], first: [tablet] });
  assert.deepEqual(await looks(), { news: [laptop], first: [tablet] }, 'and stays that at later openings');
});

test('a device names the devices of its own account that joined while it was away, until the person says they know them', { timeout: 240_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.ts');
  const host = pageHost(), builtins = createBuiltinRuntime();
  const device = async () => {
    const store = new MemoryBytesStore();
    const opened = await openLogPage({
      base: HOME, store, imports: home.imports, topics: home.topics, groups: home.groups, definition: home.definition, builtins,
      settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50, fetch: host.fetchAs('acct:owner'),
    });
    // Each call is a new opening on this device: only its store remembers
    const opening = (kept: Pick<MemoryBytesStore, 'get' | 'put'> = store) =>
      admissionExtensions(opened.app, { store: kept, home: true, ownDevicesAfterMs: 0 }).methods;
    /** What an opening says once it is through with this device's store: the first state does not wait for that. */
    const found = async () => {
      const busy = new Set<Promise<unknown>>();
      const watched = <T>(work: Promise<T>): Promise<T> => { busy.add(work); void work.finally(() => busy.delete(work)).catch(() => {}); return work; };
      const methods = opening({ get: key => watched(store.get(key)), put: (key, bytes) => watched(store.put(key, bytes)) });
      await methods['admission.state']();
      await new Promise(resolve => setTimeout(resolve, 10)); // it begins a moment after the opening
      do { await Promise.allSettled(busy); await new Promise(resolve => setImmediate(resolve)); } while (busy.size);
      return (await methods['admission.state']()).notices;
    };
    const notices = async () => {
      await opened.app.sync();
      return (await found()).map(n => ({ kind: n.kind, devices: 'devices' in n ? n.devices.map(d => d.publicKey) : [] }));
    };
    const confirm = (keys: string[]) => opening()['admission.confirmDevices'](keys);
    const until = async (met: () => boolean) => {
      for (let i = 0; !met(); i += 1) { assert.ok(i < 400, 'in time'); await opened.app.sync(); await new Promise(resolve => setTimeout(resolve, 25)); }
    };
    const holdsKeys = () => until(() => { const group = opened.app.groupOfTopic('access'); return group !== null && opened.app.holdsGroup(group); });
    return { ...opened, key: opened.app.id, opening, found, notices, confirm, until, holdsKeys };
  };
  const phone = await device();
  assert.deepEqual(await phone.notices(), [], 'nothing to compare with, and nobody else');

  // The first opening on a second device lists what is there, plainly and once
  const laptop = await device();
  assert.deepEqual(await laptop.notices(), [{ kind: 'own-devices', devices: [phone.key] }]);
  await laptop.holdsKeys();
  await laptop.confirm([phone.key]);
  assert.deepEqual(await laptop.notices(), []);

  // The phone was away meanwhile, and names the laptop on every opening, with how and when it came
  await phone.until(() => phone.app.isMember(laptop.key));
  const foundNotices = (await phone.found()) as unknown as Array<{ devices: Array<{ way: string; atMs: number }> }>;
  const [{ devices: [arrived] }] = foundNotices;
  assert.equal(arrived.way, 'account');
  assert.ok(Math.abs(arrived.atMs - Date.now()) < 240_000);
  assert.deepEqual(await phone.notices(), [{ kind: 'own-device', devices: [laptop.key] }]);
  // A person's first write waits for the state, and the state for no store: this one never answers
  const never = () => new Promise<never>(() => {});
  const at = await phone.opening({ get: never, put: never })['admission.state']();
  assert.equal(at.phase, 'admitted');
  assert.deepEqual(at.notices, []);

  // A tablet joins, and says itself that it is known: its own word counts for nothing
  const stays = laptop.opening();
  const named = async () => (await stays['admission.state']()).notices.flatMap(n => 'devices' in n ? n.devices.map(d => d.publicKey) : []);
  assert.deepEqual(await named(), []);
  const tablet = await device();
  await tablet.holdsKeys();
  await tablet.confirm([tablet.key, laptop.key]);
  assert.deepEqual(await laptop.notices(), [{ kind: 'own-device', devices: [tablet.key] }]);
  // An opening that was there before the tablet hears of it too
  for (let i = 0; !(await named()).includes(tablet.key); i += 1) { assert.ok(i < 200, 'the open page names the tablet'); await new Promise(resolve => setTimeout(resolve, 25)); }
  assert.deepEqual((await stays['admission.confirmDevices']([tablet.key])).notices, []);
  assert.deepEqual(await laptop.notices(), []);
  // Nor does the laptop's, while the phone does not know the laptop; once it does, one confirmation was enough
  await phone.until(() => (phone.app.topic('access') as { confirmed?: Record<string, unknown[]> } | undefined)?.confirmed?.[laptop.key]?.length === 2);
  assert.deepEqual((await phone.notices()).map(n => n.devices).flat().sort(), [laptop.key, tablet.key].sort());
  // A device that only signed in does no more than write, and those that it calls its person's do no more for it. The word of the one that made Home counts for the log too
  await phone.app.sync();
  assert.deepEqual([laptop, tablet].map(d => phone.app.can('bind', { who: d.key })), [false, false]);
  await phone.confirm([laptop.key]);
  await laptop.until(() => laptop.app.can('bind'));
  assert.deepEqual([laptop, tablet].map(d => laptop.app.can('bind', { who: d.key })), [true, false]);
  assert.deepEqual(await phone.notices(), []);
  for (const open of [phone, laptop, tablet]) await open.app.close();
});

/** The owner's private page, asking for approval of each device, and what a device of an account can do with it. */
async function approvalPage() {
  const host = pageHost(), builtins = createBuiltinRuntime();
  const open = async (account: string | null) => {
    const fetch = host.fetchAs(account);
    const opened = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, settlement: { quietMs: 1_000, intervalMs: 20 }, syncIntervalMs: 50, fetch });
    const signIn = async () => (await fetch(new URL('_tendril/log/attest', PAGE), { method: 'POST', body: JSON.stringify({ deviceHex: opened.app.publicKeyHex }) })).json();
    const read = () => ((opened.app.topic('notes') ?? []) as Array<{ text: string }>).map(note => note.text);
    const write = async (text: string) => { await (await opened.app.write('notes', 'add', { command: 'add', arguments: { text } })).finalized(); };
    const until = async (what: string, met: () => unknown) => {
      for (let i = 0; !met(); i += 1) { assert.ok(i < 400, what); await opened.app.sync().catch(() => {}); await new Promise(resolve => setTimeout(resolve, 25)); }
    };
    return { ...opened, read, write, until, methods: { ...admissionExtensions(opened.app).methods, ...recoveryExtensions(opened.app, { signIn: fake(signIn) }).methods } };
  };
  return { open, owner: await open('acct:owner') };
}
const newCode = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

test('a page that asks for approval of each device: its recovery code lets the owner back in with every other device gone, and is replaced after use', { timeout: 240_000 }, async () => {
  const { open, owner } = await approvalPage();
  await owner.write('before the switch');
  await owner.methods['admission.keyring.enroll'](newCode());
  const code = newCode();
  await assert.rejects(owner.methods['admission.recoveryCode.set'](code), { code: 'RECOVERY_CODE_UNAVAILABLE' });
  const { state } = await owner.methods['admission.paranoid'](true, { recoveryCode: code });
  assert.equal(present(state).recoveryCode, 'set');
  assert.deepEqual(present(state).keyrings.map(k => k.scope), ['recovery'], 'the passkey and Home went, the code stayed');

  // Somebody else, approved after the switch, writes too; then everybody is gone
  const partner = await open('acct:partner');
  await owner.until('the partner asks', () => owner.app.joinRequests().length === 1);
  await owner.methods['admission.approve'](partner.app.publicKeyHex, 'writer');
  await partner.until('the partner reads', () => partner.read().length === 1);
  await partner.write('after the switch, by somebody else');
  await owner.until('the owner reads it', () => owner.read().length === 2);
  await partner.app.close();
  await owner.app.close();

  const second = await open('acct:owner');
  assert.equal((await second.methods['admission.state']()).phase, 'waiting-approval');
  assert.equal((await second.methods['admission.state']()).homeRecoveryEnabled, true, 'the waiting device can offer the code');
  await assert.rejects(second.methods['admission.recoveryCode.open'](newCode()), { code: 'RECOVERY_CODE_UNKNOWN' });
  assert.equal(second.app.isMember(), false);
  const opened = await second.methods['admission.recoveryCode.open'](code);
  await second.until('the content opens', () => second.read().length === 2);
  assert.deepEqual(second.read(), ['before the switch', 'after the switch, by somebody else']);
  assert.equal(opened.administrator, true);
  await second.write('back again');
  // Used once, it is replaced: the old code opens nothing any more, the next one does
  assert.equal((await second.methods['admission.state']()).recoveryCode, 'used');
  const next = newCode();
  assert.equal(((await second.methods['admission.recoveryCode.set'](next)) as { recoveryCode?: string | null }).recoveryCode, 'set');
  await second.app.close();
  const third = await open('acct:owner');
  await assert.rejects(third.methods['admission.recoveryCode.open'](code), { code: 'RECOVERY_CODE_UNKNOWN' });
  await third.methods['admission.recoveryCode.open'](next);
  await third.until('the content opens', () => third.read().length === 3);
  await third.app.close();

  // The code signs the approval itself: it does not matter whose device the host says this is, or that it says nothing
  for (const account of ['acct:somebody-else', null]) {
    const device = await open(account);
    assert.equal(device.app.isMember(), false);
    await device.methods['admission.recoveryCode.open'](next);
    await device.until('the content opens', () => device.read().length >= 3);
    assert.equal(device.app.can('admit'), true);
    await device.write(`with the code alone: ${account}`);
    await device.app.close();
  }
});

test('a page where two people confirm each device: its code and the other approver in the same moment let the device in', { timeout: 240_000 }, async () => {
  const { open, owner } = await approvalPage();
  await owner.write('kept');
  const code = newCode();
  await owner.methods['admission.paranoid'](true, { recoveryCode: code });
  const partner = await open('acct:partner');
  await owner.until('the partner asks', () => owner.app.joinRequests().length === 1);
  await addOwnerAccount(owner.app, 'acct:partner');
  await owner.methods['admission.approve'](partner.app.publicKeyHex);
  await partner.until('the partner reads', () => partner.read().length === 1);
  await governanceExtensions(owner.app).methods['governance.setQuorum']({ threshold: 2, roles: ['owner'], accounts: [] });
  await owner.app.sync();
  await owner.app.close();

  const back = await open('acct:owner');
  await back.app.sync();
  await partner.until('the device asks', () => partner.app.joinRequests().length === 1);
  // The other approver confirms after this device looked for a proposal and before its own is on the log
  const hostApi = back.app.session.host as unknown as { selfAdmit: (logId: string, given: unknown) => Promise<{ ok?: boolean; code?: string }> };
  const selfAdmit = hostApi.selfAdmit.bind(hostApi);
  let raced = false;
  hostApi.selfAdmit = async (logId, given) => {
    const res = await selfAdmit(logId, given);
    if (!raced && res.ok === false && res.code === 'AUTHORITY_RULE_ASKS') {
      raced = true;
      await partner.methods['admission.approve'](back.app.publicKeyHex);
    }
    return res;
  };
  await back.methods['admission.recoveryCode.open'](code);
  await back.until('the content opens', () => back.read().length === 1);
  await partner.app.sync();
  assert.equal(partner.app.proposals().length, 0);
  for (const page of [back, partner]) await page.app.close();
});

for (const order of ['before', 'after']) {
  test(`a page that asks for approval of each device: trusted contacts named ${order} the switch bring the owner back with every other device gone`, { timeout: 240_000 }, async () => {
    const { open, owner } = await approvalPage();
    await owner.write('kept');
    const contacts = [await open('acct:ana'), await open('acct:ben')];
    const name = () => owner.methods['recovery.setup']({
      threshold: 2, delayMs: 1_000,
      guardians: contacts.map(contact => ({ publicKey: contact.app.publicKeyHex, wrapKey: bytesToHex(contact.identity.wrapPublicKey) })),
    });
    if (order === 'before') await name();
    await owner.methods['admission.paranoid'](true);
    if (order === 'after') await name();
    await owner.app.sync();
    await owner.app.close();

    const back = await open('acct:owner');
    const asked = await back.methods['recovery.request']({ label: 'New laptop' });
    await new Promise(resolve => setTimeout(resolve, 2_500));
    for (const contact of contacts) {
      await contact.app.sync();
      await contact.methods['recovery.approve'](back.app.publicKeyHex, asked.code);
    }
    await back.app.sync();
    await back.methods['recovery.complete']();
    await back.until('the content opens', () => back.read().length === 1);
    assert.deepEqual(back.read(), ['kept']);
    assert.equal(back.app.can('admit'), true);
    await back.write('and writable');
    for (const contact of contacts) await contact.app.close();
    await back.app.close();
  });
}
