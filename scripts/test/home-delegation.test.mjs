// Home's list of people is the source of truth for its linked pages (session/log-home-delegation.mjs):
// Home publishes a delegation view, a linked page imports it and delegates to it (with no default
// join role), a device of a listed account holds the role Home gives it, and loses it on the page's
// own log once a later cut drops the account (no host stopgap); an account Home does not list asks
// to join; the host moves pages with central access, members move paranoid pages, whose approvals of
// listed accounts inherit; a page's own removal wins; pages an agent opens follow too. An
// organization's Home and its team's pages follow the host's team roster log: a member the roster
// drops loses its roles with no device online.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, LogSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { deviceSubjectOf, membersOf, pageRoleOf } from '@chronolog/peer-session';
import { accountRoleOf, accountSubject, grantsTo, registersOf, signedInRoleOf } from '../../session/log-grants.mjs';
import { bytesToHex } from '@chronolog/peer-session';
import { openLogPage as openPageLog } from '../../session/log-page.mjs';
// These tests follow Home as each open keeps the page in step: wait for that housekeeping
const openLogPage = async options => { const opened = await openPageLog(options); await opened.background; return opened; };
import { admissionExtensions } from '../../session/log-admission.mjs';
import { homeExtensions, homePageRoutes } from '../../session/log-home.mjs';
import { homeFollowing } from '../../session/log-home-delegation.mjs';
import { homeSealSlot } from './helpers/home-seal.mjs';
import { fake } from './helpers/fake.mjs';
// The extension's methods answer `unknown`; these tests read their answers.

const PAGE = 'https://notes.test/', HOME = 'https://home.test/', PAGE_ID = 'abcdefghijkl';

/**
 * A host: the log service under `_tendril/log/*`, sign-in attestations, and (for a page) its route
 * to the owner's Home log. With `team` (a Home) it keeps the team's roster log next to Home's, as
 * server/src/team-roster.ts does; a team's page (`home` with a team) reaches it through its host.
 */
function host({ owner = 'acct:owner', home = null, team = false } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null, central = null, homeInbox = null;
  const homeSeal = homeSealSlot();
  // The team's roster log: its only member is a keyring the host keeps; the host publishes its view
  const rosterKeyring = team ? createLogIdentity() : null;
  let rosterLogId = null;
  const rosterOf = () => (home ? home.rosterLogId : rosterLogId);
  const offer = () => (central ? { keyring: central.publicKeyHex, wrapKey: bytesToHex(central.wrapPublicKey) } : null);
  const self = {
    service,
    issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host',
    get logId() { return logId; },
    get central() { return central; },
    get homeSeal() { return homeSeal.seal; },
    putCentral: () => { central = createLogIdentity(); },
    setHomeInbox: key => { homeInbox = key; },
    fetchAs: account => async (input, init = {}) => {
      const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      const request = new Request(url, init);
      if (url.pathname === '/_tendril/log/page') {
        return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
          ...(account === owner ? { centralAccess: offer(), homeInbox, ...(home ? { homeLogId: home.logId } : {}), ...(rosterOf() ? { rosterLogId: rosterOf() } : {}) } : {}) });
      }
      if (url.pathname === '/_tendril/log/home-seal') return homeSeal.respond(request);
      if (url.pathname === '/_tendril/log/attest') {
        const { deviceHex } = await request.json();
        return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
      }
      // The owner's Home log, as the page's host forwards it (server/src/home-delegation.ts)
      const homeCall = /^\/_tendril\/log\/home\/([a-zA-Z]+)$/u.exec(url.pathname);
      if (homeCall) return home.handler(new Request(new URL(`/_tendril/log/${homeCall[1]}${url.search}`, HOME), { method: request.method, headers: request.headers, ...(request.method === 'GET' ? {} : { body: await request.text() }) }));
      // The team's roster log, next to the team Home's own (on a team's page, forwarded to Home's)
      const rosterCall = /^\/_tendril\/log\/roster\/([a-zA-Z]+)$/u.exec(url.pathname);
      if (rosterCall) return (home ?? self).handler(new Request(new URL(`/_tendril/log/${rosterCall[1]}${url.search}`, HOME), { method: request.method, headers: request.headers, ...(request.method === 'GET' ? {} : { body: await request.text() }) }));
      const res = await handler(request);
      if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
      return res;
    },
    handler,
    get rosterLogId() { return rosterLogId; },
    /** As the host does after a source publishes: move the log to its latest cut, as its central keyring. */
    async advance(alias = 'home') {
      const session = new LogSession({ logId, identity: central, host: service, domains: [] });
      await session.bootFromHost();
      return session.importExportedView({ sourceHost: (home ?? self).service, alias });
    },
    /** As server/src/team-roster.ts does whenever the team's roster changes: publish the roster log's next cut. */
    async publishRoster(members) {
      if (rosterLogId === null) {
        rosterLogId = (await createLog(service, { creator: rosterKeyring, domains: [{ domain: 'roster', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['roster'] }], grants: [{ subject: '@signed-in', role: 'reader', target: 'page' }] })).logId;
      }
      const ROLE = { owner: 'admin', admin: 'admin', member: 'writer' };
      const grants = members.filter(([, role]) => ROLE[role]).map(([accountId, role]) => ({ accountId, role: ROLE[role] }));
      const session = new LogSession({ logId: rosterLogId, identity: rosterKeyring, host: service, domains: [] });
      await session.bootFromHost();
      return session.publishDelegationView(grants, { viewName: 'roster', domain: 'roster' });
    },
    role: async publicKey => pageRoleOf(await service.genesisOf(logId), await service.authorityRegisters(logId), publicKey),
  };
  return self;
}

const imports = {
  'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };`,
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

test('a linked page follows Home\'s list: listed accounts join with Home\'s role, a dropped account loses it, a page removal wins', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  const pageHost = host({ home: homeHost });
  let inboxKey = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})),
    inbox: async input => { if (input) inboxKey = input.wrapKeyHex; return { wrapKeyHex: inboxKey }; },
    pages: homePageRoutes(HOME, async (input, init = {}) => {
      // Home's route to the page (`_tendril/account/t/<page>/log/<sub>`): the access summary and the log service
      const url = new URL(typeof input === 'string' ? input : input.url);
      const sub = new RegExp(`^/_tendril/account/t/${PAGE_ID}/log/([a-zA-Z-]+)$`, 'u').exec(url.pathname)?.[1];
      if (url.pathname === '/_tendril/account/overview') return Response.json({ pages: [{ id: PAGE_ID, summary: { log_id: pageHost.logId } }] });
      if (sub === 'home-seal') return Response.json({ seal: pageHost.homeSeal });
      if (sub === 'access') {
        const regs = await pageHost.service.authorityRegisters(pageHost.logId);
        const genesis = await pageHost.service.genesisOf(pageHost.logId);
        const members = [...membersOf(genesis, regs)].filter(pk => pageRoleOf(genesis, regs, pk) !== null)
          .map(publicKey => ({ publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? regs.settledJoins.get(publicKey) ?? null }));
        const d = regs.delegations?.get('home'), imp = regs.imports.get('home');
        // As server/src/log-service.ts pageAccessSummary: a request's role (null: nothing names it) and whether Home lists it
        const requests = [...regs.joinRequests].map(([publicKey, r]) => ({ publicKey, accountId: r.accountId ?? null,
          ...(d && imp?.grants?.has(`account:${r.accountId}`) ? { throughHome: true } : {}),
          role: r.role ?? accountRoleOf(regs, r.accountId) ?? signedInRoleOf(regs) }));
        return Response.json({ logId: pageHost.logId, admissionMode: regs.admissionMode, members, requests, homeLinked: true, defaultJoinRole: signedInRoleOf(regs),
          homeDelegation: d && imp ? { sourceLogId: imp.sourceLogId, maxRole: d.max, cutTimeMs: imp.cutTimeMs, grants: imp.grants?.size ?? 0 } : null });
      }
      return pageHost.handler(new Request(new URL(`/_tendril/log/${sub}${url.search}`, PAGE), { method: init.method, headers: init.headers, ...(init.method === 'GET' ? {} : { body: init.body }) }));
    }) }).methods;

  // Home lists two more people: an administrator and a writer (each holds a Home device)
  for (const [accountId, role] of [['acct:partner', 'admin'], ['acct:friend', 'writer']]) {
    assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject(accountId), role, target: 'page' }])).ok, true);
  }
  const partnerHome = await openHome('acct:partner');
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();
  // Home publishes its list on its own as its roster changes (or now, if it has not yet)
  await homeMethods['homeDelegation.publish']();
  const status = await homeMethods['homeDelegation.status']();
  assert.deepEqual(status.grants.map(g => [g.accountId, g.role]), [['acct:friend', 'writer'], ['acct:owner', 'admin'], ['acct:partner', 'admin']]);
  // Nothing changed: no new cut
  assert.equal((await homeMethods['homeDelegation.publish']()).published, false);

  // The owner's laptop creates a private page with central access; linking to Home follows Home's list
  pageHost.setHomeInbox((await homeMethods['homeInbox.ensure']()).inbox);
  pageHost.putCentral();
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const laptop = await openPage('acct:owner');
  assert.deepEqual(laptop.app.delegations().map(d => [d.alias, d.max, d.sourceLogId, d.grants.length]), [['home', 'admin', homeDevice.app.logId, 3]]);
  assert.equal(homeFollowing(laptop.app).following, true);
  // Home's list decides: a signed-in account the page names no other way gets no role
  assert.equal(signedInRoleOf(registersOf(laptop.app)), null);
  assert.deepEqual((await homeMethods['homePages.access'](PAGE_ID)).followsHome, { sourceLogId: homeDevice.app.logId, maxRole: 'admin', cutTimeMs: laptop.app.delegations()[0].cutTimeMs, grants: 3, homeCutTimeMs: status.cutTimeMs, current: true });

  // The partner's page device joins and holds the role Home gives it (above the page's default)
  const partnerPage = await openPage('acct:partner');
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), 'admin');

  // The page's owner removes them here alone: Home's list gives the role no more, until the owner lets them back in
  const { methods: onPage } = admissionExtensions(laptop.app);
  await laptop.app.sync();
  await onPage['admission.remove'](partnerPage.app.publicKeyHex);
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), null);
  await assert.rejects(openPage('acct:partner').then(async page => { const role = await pageHost.role(page.app.publicKeyHex); await page.app.close(); if (!role) throw Error('no role'); }));
  await onPage['admission.letBackIn']('acct:partner', 'writer');
  const partnerAgain = await openPage('acct:partner');
  assert.equal(await pageHost.role(partnerAgain.app.publicKeyHex), 'admin');
  await partnerPage.app.close();

  // Home removes the partner: its list drops the account, the host moves the page, the role goes
  const removed = await homeMethods['admission.removeHomeDevice'](partnerHome.app.publicKeyHex);
  assert.deepEqual(removed, { removed: true, removedFrom: [], pendingAccess: [], followingHome: [PAGE_ID] });
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.current, false);
  await pageHost.advance();
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.current, true);
  // The page has no default join role: the partner's device holds nothing on the log itself, with
  // no administrator or host acting on it
  assert.equal(await pageHost.role(partnerAgain.app.publicKeyHex), null);
  await partnerAgain.app.sync();
  assert.equal(partnerAgain.app.isMember(), false);
  await partnerAgain.app.close();

  // An account Home does not list asks to join; Home's access sheet shows it and lets it in
  const stranger = await openPage('acct:stranger');
  assert.equal(stranger.app.isMember(), false);
  await laptop.app.sync();
  assert.deepEqual(laptop.app.joinRequests().map(r => [r.accountId, r.role]), [['acct:stranger', null]]);
  const asking = await homeMethods['homePages.access'](PAGE_ID);
  assert.deepEqual(asking.requests.map(r => [r.accountId, r.role, Boolean(r.throughHome)]), [['acct:stranger', null, false]]);
  assert.equal(asking.defaultJoinRole, null);
  await homeMethods['homePages.approve'](PAGE_ID, stranger.app.publicKeyHex);
  // Nothing on the page names it: it joins with a role of its own (writer), not one that follows Home
  assert.equal(await pageHost.role(stranger.app.publicKeyHex), 'writer');
  await stranger.app.close();

  // A page's own removal wins over Home's list: the friend stays listed, its device is out
  const friendPage = await openPage('acct:friend');
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), 'writer');
  await laptop.app.sync();
  await laptop.app.removeMember(friendPage.app.publicKeyHex);
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), null);
  await friendPage.app.close();

  // Following off from Home's access sheet, and on again with a lower cap
  await homeMethods['homePages.follow'](PAGE_ID, false);
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome, null);
  await laptop.app.sync();
  // The owner turned it off: opening the page does not turn it back on
  await laptop.app.close();
  const again = await openPage('acct:owner');
  assert.equal(homeFollowing(again.app).following, false);
  // Off, the page's own default join role is back (the partner Home dropped stays out)
  assert.equal(signedInRoleOf(registersOf(again.app)), 'writer');
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), null);
  const guest = await openPage('acct:guest');
  assert.equal(await pageHost.role(guest.app.publicKeyHex), 'writer');
  await homeMethods['homePages.follow'](PAGE_ID, true, { maxRole: 'writer' });
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.maxRole, 'writer');
  // Following again takes nobody's access away: the guest keeps its role as the page's own grant
  assert.equal(await pageHost.role(guest.app.publicKeyHex), 'writer');
  await again.app.sync();
  assert.equal(signedInRoleOf(registersOf(again.app)), null);
  for (const s of [guest, again]) await s.app.close();
  for (const s of [partnerHome, friendHome, homeDevice]) await s.app.close();
});

test('a paranoid page follows Home\'s list through its members, with no host moving it', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})) }).methods;
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();
  await homeMethods['homeDelegation.publish']();

  // A paranoid page (approval for every new device): it follows Home too, without any keyring
  const pageHost = host({ home: homeHost });
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const laptopStore = new MemoryBytesStore();
  const laptop = await openPage('acct:owner', laptopStore);
  const admission = admissionExtensions(laptop.app).methods;
  await admission['admission.paranoid'](true);
  assert.equal(laptop.app.admissionMode, 'approval');
  const before = homeFollowing(laptop.app);
  assert.equal(before.following, true);

  // Paranoid mode trusts no host's sign-in: a listed account's device waits for approval like any other
  const friendPage = await openPage('acct:friend');
  assert.equal(friendPage.app.isMember(), false);
  await laptop.app.sync();
  const pending = (await admission['admission.state']()).pending;
  assert.deepEqual(pending.map(p => [p.accountId, p.role, Boolean(p.throughHome)]), [['acct:friend', null, true]]);
  // Approved with no role chosen, a listed account's device inherits: its role follows Home's list
  await admission['admission.approve'](friendPage.app.publicKeyHex);
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), 'writer');
  // No grant of its own: it holds what its account is given
  assert.deepEqual(grantsTo(await pageHost.service.authorityRegisters(pageHost.logId), deviceSubjectOf(friendPage.app.publicKeyHex)), []);

  // Home drops the friend; no host moves a paranoid page: the owner's next open does
  await homeMethods['admission.removeHomeDevice'](friendHome.app.publicKeyHex);
  assert.equal(homeFollowing(laptop.app).cutTimeMs, before.cutTimeMs);
  await laptop.app.close();
  const reopened = await openPage('acct:owner', laptopStore);
  const after = homeFollowing(reopened.app);
  assert.ok(after.cutTimeMs > before.cutTimeMs, 'the owner\'s device moved the page to Home\'s latest cut');
  assert.equal(after.grants, 1);
  // The device was approved to inherit, so Home's list taking the account out takes its role away
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), null);
  for (const s of [friendPage, reopened, friendHome, homeDevice]) await s.app.close();
});

test('an organization Home and its team pages follow the host\'s roster log: a member the roster drops loses its roles with no device online', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const { homeRoster } = await import('../../session/log-home.mjs');
  const { delegateToRoster, followRosterDelegation, rosterDelegationOf } = await import('../../session/log-home-delegation.mjs');
  const builtins = createBuiltinRuntime();
  // The team's Home, opened by its steward's device; the host keeps the team's roster log next to
  // Home's (server/src/team-roster.ts) and publishes it: owners and administrators administer,
  // members write, billing members get nothing
  const homeHost = host({ owner: 'acct:steward', team: true });
  let members = [['acct:steward', 'owner'], ['acct:coowner', 'owner'], ['acct:lead', 'admin'], ['acct:member', 'member'], ['acct:payer', 'billing']];
  await homeHost.publishRoster(members);
  homeHost.putCentral();
  const openHome = (account, store = new MemoryBytesStore()) => openLogPage({ base: HOME, store, imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:steward');
  // Home's own log follows the roster (the host names it in log/page), up to administrator
  assert.deepEqual(homeDevice.app.delegations().map(d => [d.alias, d.max, d.sourceLogId]), [['roster', 'admin', homeHost.rosterLogId]]);
  assert.equal(signedInRoleOf(registersOf(homeDevice.app)), null);
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})) }).methods;
  // Home's sheet lists the roster's members, device or not; Home's own view lists only what Home's
  // own log decides (its steward): pages follow the roster themselves
  const sheet = homeRoster(homeDevice.app);
  assert.equal(sheet.rosterLogId, homeHost.rosterLogId);
  assert.deepEqual(sheet.accounts.map(a => [a.accountId, a.source, a.pageRole, a.devices.length]),
    [['acct:coowner', 'roster', 'admin', 0], ['acct:lead', 'roster', 'admin', 0], ['acct:member', 'roster', 'writer', 0], ['acct:steward', 'home', 'admin', 1]]);
  await homeMethods['homeDelegation.publish']();
  assert.deepEqual((await homeMethods['homeDelegation.status']()).grants.map(g => [g.accountId, g.role]), [['acct:steward', 'admin']]);
  // A roster member opens Home and writes there, through the roster
  const memberHome = await openHome('acct:member');
  assert.equal(await homeHost.role(memberHome.app.publicKeyHex), 'writer');
  assert.equal(homeRoster(homeDevice.app).accounts.find(a => a.accountId === 'acct:member').devices.length, 0);
  await homeDevice.app.sync();
  assert.deepEqual(homeRoster(homeDevice.app).accounts.find(a => a.accountId === 'acct:member').devices, [memberHome.app.publicKeyHex]);

  // A team page: the host names the team's Home and roster to its owner (server/src/home-delegation.ts homeOfPage)
  const pageHost = host({ owner: 'acct:lead', home: homeHost });
  pageHost.putCentral();
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const creatorStore = new MemoryBytesStore();
  const creator = await openPage('acct:lead', creatorStore);
  assert.deepEqual(creator.app.delegations().map(d => [d.alias, d.max, d.sourceLogId]).sort(),
    [['home', 'admin', homeDevice.app.logId], ['roster', 'admin', homeHost.rosterLogId]]);
  assert.equal(homeFollowing(creator.app).roster.rosterLogId, homeHost.rosterLogId);
  assert.equal(signedInRoleOf(registersOf(creator.app)), null);
  // Roster members sign in on the team page for the first time and hold the roster's role at once
  const coowner = await openPage('acct:coowner');
  assert.equal(await pageHost.role(coowner.app.publicKeyHex), 'admin');
  const memberPage = await openPage('acct:member');
  assert.equal(await pageHost.role(memberPage.app.publicKeyHex), 'writer');
  // A billing member and someone off the roster ask to join
  const payer = await openPage('acct:payer');
  assert.equal(payer.app.isMember(), false);
  await creator.app.sync();
  assert.deepEqual(creator.app.joinRequests().map(r => [r.accountId, r.role]), [['acct:payer', null]]);

  // Every device closes. The roster drops the member: the host publishes the next cut and moves
  // Home's log and the page (as their central keyrings); nothing else is online
  for (const x of [payer, memberPage, coowner, creator, memberHome, homeDevice]) await x.app.close();
  members = members.filter(([accountId]) => accountId !== 'acct:member');
  const cut = await homeHost.publishRoster(members);
  assert.equal((await homeHost.advance('roster')).cutTimeMs, cut.cutTimeMs);
  assert.equal((await pageHost.advance('roster')).cutTimeMs, cut.cutTimeMs);
  assert.equal(await pageHost.role(memberPage.app.publicKeyHex), null);
  assert.equal(await homeHost.role(memberHome.app.publicKeyHex), null);
  assert.equal(await pageHost.role(coowner.app.publicKeyHex), 'admin');

  // Member devices move a log as they open (all that moves a paranoid page): the owner's device,
  // reopened past a later cut the host did not relay
  members = members.filter(([accountId]) => accountId !== 'acct:coowner');
  const later = await homeHost.publishRoster(members);
  const reopened = await openPage('acct:lead', creatorStore);
  assert.equal(rosterDelegationOf(reopened.app).cutTimeMs, later.cutTimeMs);
  assert.equal(await pageHost.role(coowner.app.publicKeyHex), null);
  assert.deepEqual(await followRosterDelegation(reopened.app, homeHost.service), { cutTimeMs: later.cutTimeMs, moved: false });

  // A page caps what the roster may give: following up to writer, the lead's co-administrator writes there
  members = [...members, ['acct:coowner', 'admin']];
  await homeHost.publishRoster(members);
  await delegateToRoster(reopened.app, { rosterLogId: homeHost.rosterLogId, source: homeHost.service, maxRole: 'writer', force: true });
  assert.equal(await pageHost.role(coowner.app.publicKeyHex), 'writer');
  await reopened.app.close();
});

test('a Personal Home follows no roster: it lists its own people, and an account role with no device stays off its list', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const { homeRoster } = await import('../../session/log-home.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const homeDevice = await openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner') });
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})) }).methods;
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  assert.deepEqual(homeDevice.app.delegations(), []);
  assert.equal(homeRoster(homeDevice.app).rosterLogId, undefined);
  await homeMethods['homeDelegation.publish']();
  assert.deepEqual((await homeMethods['homeDelegation.status']()).grants.map(g => g.accountId), ['acct:owner']);
  await homeDevice.app.close();
});

test('a page an agent opens follows Home before the owner\'s browser opens it', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})) }).methods;
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();
  await homeMethods['homeDelegation.publish']();

  // The agent (it manages the page) creates the page log: its page API names the owner's Home log
  // and reaches it (`log/home/*`, server/src/log-service.ts handleAgentLog)
  const pageHost = host({ home: homeHost });
  const agentFetch = pageHost.fetchAs('agent:a1');
  const agent = await openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: agentFetch,
    identity: createLogIdentity(),
    pageInfo: async () => ({ logId: pageHost.logId, issuerPublicKeyHex: pageHost.issuerPublicKeyHex, anchorKeyHex: pageHost.anchorKeyHex, finality: 'host', accountId: 'agent:a1', role: 'agent',
      mayCreate: pageHost.logId === null, owner: 'acct:owner', agents: [{ accountId: 'agent:a1', role: 'admin' }], homeLogId: homeDevice.app.logId }),
    homeSource: connectLogService(new URL('_tendril/log', HOME).href, { fetch: homeHost.fetchAs('agent:a1'), signals: false }) });
  assert.equal(agent.created, true);
  assert.equal(homeFollowing(agent.app).following, true);
  assert.equal(signedInRoleOf(registersOf(agent.app)), null);
  // Home's people hold their roles at once; others ask
  const openPage = account => openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const friend = await openPage('acct:friend');
  assert.equal(await pageHost.role(friend.app.publicKeyHex), 'writer');
  const owner = await openPage('acct:owner');
  assert.ok(['owner', 'admin'].includes(await pageHost.role(owner.app.publicKeyHex)));
  const stranger = await openPage('acct:stranger');
  assert.equal(stranger.app.isMember(), false);
  for (const x of [stranger, owner, friend, agent, friendHome, homeDevice]) await x.app.close();
});
