// Home's list of people is the source of truth for its linked pages (session/log-home-delegation.mjs):
// Home publishes a delegation view, a linked page imports it and delegates to it, a device of a
// listed account holds the role Home gives it, and loses it once a later cut drops the account; the
// host moves pages with central access, members move paranoid pages; a page's own removal wins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, LogSession, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createSqliteCasDriver, effectiveRole } from '@chronolog/peer-session/log-service';
import { bytesToHex } from '@chronolog/peer-session';
import { openLogPage } from '../../session/log-page.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { homeExtensions, homePageRoutes } from '../../session/log-home.mjs';
import { homeFollowing, revokeHomeDropped } from '../../session/log-home-delegation.mjs';

const PAGE = 'https://notes.test/', HOME = 'https://home.test/', PAGE_ID = 'abcdefghijkl';

/** A host: the log service under `_tendril/log/*`, sign-in attestations, and (for a page) its route to the owner's Home log. */
function host({ owner = 'acct:owner', home = null } = {}) {
  const identity = createLogIdentity({ accountId: 'sequencer' });
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
  let logId = null, homeSeal = null, central = null, homeInbox = null;
  const offer = () => (central ? { keyring: central.publicKeyHex, wrapKey: bytesToHex(central.wrapPublicKey) } : null);
  const self = {
    service,
    get logId() { return logId; },
    get central() { return central; },
    get homeSeal() { return homeSeal; },
    putCentral: () => { central = createLogIdentity({ accountId: 'keyring:central' }); },
    setHomeInbox: key => { homeInbox = key; },
    fetchAs: account => async (input, init = {}) => {
      const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
      const request = new Request(url, init);
      if (url.pathname === '/_tendril/log/page') {
        return Response.json({ logId, sequencerPublicKeyHex: identity.publicKeyHex, accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
          ...(account === owner ? { centralAccess: offer(), homeInbox, ...(home ? { homeLogId: home.logId } : {}) } : {}) });
      }
      if (url.pathname === '/_tendril/log/home-seal') return Response.json({ seal: request.method === 'GET' ? homeSeal : ((homeSeal = await request.json()), null) });
      if (url.pathname === '/_tendril/log/attest') {
        const { deviceHex } = await request.json();
        return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
      }
      // The owner's Home log, as the page's host forwards it (server/src/home-delegation.ts)
      const homeCall = /^\/_tendril\/log\/home\/([a-zA-Z]+)$/u.exec(url.pathname);
      if (homeCall) return home.handler(new Request(new URL(`/_tendril/log/${homeCall[1]}`, HOME), { method: 'POST', headers: request.headers, body: await request.text() }));
      const res = await handler(request);
      if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
      return res;
    },
    handler,
    /** As the host does after Home publishes: move the page to Home's latest cut, as its central keyring. */
    async advance(alias = 'home') {
      const session = new LogSession({ logId, identity: central, host: service, domains: [] });
      await session.bootFromHost();
      return session.importExportedView({ sourceHost: home.service, alias });
    },
    role: async publicKey => effectiveRole(await service.authorityRegisters(logId), await service.genesisOf(logId), publicKey),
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
  const sqliteDriver = await createSqliteCasDriver();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, sqliteDriver, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  const pageHost = host({ home: homeHost });
  let inboxKey = null;
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: async () => ({}),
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
        const keys = new Set([...regs.roles.keys(), ...regs.settledJoins.keys(), ...(regs.delegatedJoins?.keys() ?? [])]);
        const members = [...keys].filter(pk => !regs.revoked.has(pk) && effectiveRole(regs, genesis, pk) !== null)
          .map(publicKey => ({ publicKey, role: effectiveRole(regs, genesis, publicKey), accountId: regs.accounts.get(publicKey) ?? regs.settledJoins.get(publicKey) ?? null }));
        const d = regs.delegations?.get('home'), imp = regs.imports.get('home');
        return Response.json({ logId: pageHost.logId, admissionMode: regs.admissionMode, members, homeLinked: true,
          homeDelegation: d && imp ? { sourceLogId: imp.sourceLogId, maxRole: d.maxRole, height: imp.height, cutTimeMs: imp.cutTimeMs ?? null, grants: imp.grants?.size ?? 0 } : null });
      }
      return pageHost.handler(new Request(new URL(`/_tendril/log/${sub}`, PAGE), { method: init.method, headers: init.headers, body: init.body }));
    }) }).methods;

  // Home lists two more people: an administrator and a writer (each holds a Home device)
  for (const [accountId, role] of [['acct:partner', 'admin'], ['acct:friend', 'writer']]) {
    assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'account_role', accountId, role }])).ok, true);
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
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, sqliteDriver, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const laptop = await openPage('acct:owner');
  assert.deepEqual(laptop.app.delegations().map(d => [d.alias, d.maxRole, d.sourceLogId, d.grants.length]), [['home', 'admin', homeDevice.app.logId, 3]]);
  assert.equal(homeFollowing(laptop.app).following, true);
  assert.deepEqual((await homeMethods['homePages.access'](PAGE_ID)).followsHome, { sourceLogId: homeDevice.app.logId, maxRole: 'admin', height: status.height,
    cutTimeMs: laptop.app.delegations()[0].cutTimeMs, grants: 3, homeHeight: status.height, current: true });

  // The partner's page device joins and holds the role Home gives it (above the page's default)
  const partnerPage = await openPage('acct:partner');
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), 'admin');

  // Home removes the partner: its list drops the account, the host moves the page, the role goes
  const removed = await homeMethods['admission.removeHomeDevice'](partnerHome.app.publicKeyHex);
  assert.deepEqual(removed, { removed: true, removedFrom: [], pendingAccess: [], followingHome: [PAGE_ID] });
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.current, false);
  await pageHost.advance();
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.current, true);
  // Signed in, the device keeps the page's default role until an administrator removes it
  // (the host stops serving it at once: server/src/home-delegation.ts `homeDropped`)
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), 'writer');
  await laptop.app.sync();
  assert.deepEqual(await revokeHomeDropped(laptop.app, ['acct:partner']), [partnerPage.app.publicKeyHex]);
  assert.equal(await pageHost.role(partnerPage.app.publicKeyHex), null);
  await partnerPage.app.close();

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
  await homeMethods['homePages.follow'](PAGE_ID, true, { maxRole: 'writer' });
  assert.equal((await homeMethods['homePages.access'](PAGE_ID)).followsHome.maxRole, 'writer');
  await again.app.close();
  for (const s of [partnerHome, friendHome, homeDevice]) await s.app.close();
});

test('a paranoid page follows Home\'s list through its members, with no host moving it', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const sqliteDriver = await createSqliteCasDriver();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, sqliteDriver, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: async () => ({}) }).methods;
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'account_role', accountId: 'acct:friend', role: 'writer' }])).ok, true);
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();
  await homeMethods['homeDelegation.publish']();

  // A paranoid page (approval for every new device): it follows Home too, without any keyring
  const pageHost = host({ home: homeHost });
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, sqliteDriver, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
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
  await admission['admission.approve'](friendPage.app.publicKeyHex);
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), 'writer');

  // Home drops the friend; no host moves a paranoid page: the owner's next open does
  await homeMethods['admission.removeHomeDevice'](friendHome.app.publicKeyHex);
  assert.equal(homeFollowing(laptop.app).height, before.height);
  await laptop.app.close();
  const reopened = await openPage('acct:owner', laptopStore);
  const after = homeFollowing(reopened.app);
  assert.ok(after.height > before.height, 'the owner\'s device moved the page to Home\'s latest cut');
  assert.equal(after.grants, 1);
  // The device it approved holds its own grant: the host names the account Home dropped, and the
  // owner's device removes it (server/src/home-delegation.ts `homeDropped`)
  assert.deepEqual(await revokeHomeDropped(reopened.app, ['acct:friend']), [friendPage.app.publicKeyHex]);
  assert.equal(await pageHost.role(friendPage.app.publicKeyHex), null);
  for (const s of [friendPage, reopened, friendHome, homeDevice]) await s.app.close();
});
