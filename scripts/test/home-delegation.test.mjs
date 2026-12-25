// Home's authority is the source of truth for its linked pages (session/log-home-delegation.mjs,
// Chronolog 0.4.0 docs/SHOWN.md §1): a linked page declares Home as a source (`setSource('home', { logId })`)
// and grants `from:home/<audience>` (capped at `maxRole`, with no `@signed-in` default join role).
// Members of Home join pages with a cryptographic seat from Home (`seatOf`); when Home removes them
// and the page hears a newer Home root (`hearFrom`), they lose their role on the page with no host stopgap.
// A page's own removal wins; a paranoid page (`approvalScope: 'every'`) still approves each device first;
// an organization Home and its team pages follow the host's roster log (`from:roster/*`); pages an
// agent opens follow Home before the owner's browser opens them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogApplicationSession, LogService, MemoryBytesStore, connectLogService, createLog, createLogIdentity, createLogServiceHandler, createBuiltinRuntime, decodeLogValue, encodeLogWire, notaryPolicy } from '@chronolog/peer-session/log-service';
import { bytesToHex, deviceSubjectOf, membersOf, pageRoleOf } from '@chronolog/peer-session';
import { accountRoleOf, accountSubject, grantsTo, registersOf, signedInRoleOf } from '../../session/log-grants.mjs';
import { openLogPage as openPageLog } from '../../session/log-page.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { homeExtensions, homePageRoutes, homeRoster } from '../../session/log-home.mjs';
import { delegateToRoster, homeFollowing, publishHomeDelegation, rosterDelegationOf } from '../../session/log-home-delegation.mjs';
import { homeSealSlot } from './helpers/home-seal.mjs';
import { fake } from './helpers/fake.mjs';

const openLogPage = async options => { const opened = await openPageLog(options); await opened.background; return opened; };
const PAGE = 'https://notes.test/', HOME = 'https://home.test/', PAGE_ID = 'abcdefghijkl';

async function soon(what, devices, check, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    for (const d of devices) await d.sync();
    const out = await check();
    if (out) return out;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 80));
  }
}

/**
 * A host: the log service under `_tendril/log/*`, sign-in attestations, and (for a page) its route
 * to the owner's Home log. With `team` (a Home) it keeps the team's roster log next to Home's.
 */
function host({ owner = 'acct:owner', home = null, team = false } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: origin => origin.endsWith('.test'), store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null, central = null, homeInbox = null;
  const homeSeal = homeSealSlot();
  const rosterKeyring = team ? createLogIdentity() : null;
  let rosterLogId = null, rosterApp = null;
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
        const genesisWire = logId ? await service.heldGenesis(logId).then(encodeLogWire, () => undefined) : undefined;
        return Response.json({ logId, genesisWire, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === owner ? 'owner' : account ? 'guest' : null,
          ...(account === owner ? { centralAccess: offer(), homeInbox, ...(home ? { homeLogId: home.logId } : {}), ...(rosterOf() ? { rosterLogId: rosterOf() } : {}) } : {}) });
      }
      if (url.pathname === '/_tendril/log/home-seal') return homeSeal.respond(request);
      if (url.pathname === '/_tendril/log/attest') {
        const { deviceHex } = await request.json();
        return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
      }
      const homeCall = /^\/_tendril\/log\/home\/([a-zA-Z]+)$/u.exec(url.pathname);
      if (homeCall) return home.handler(new Request(new URL(`/_tendril/log/${homeCall[1]}${url.search}`, HOME), { method: request.method, headers: request.headers, ...(request.method === 'GET' ? {} : { body: await request.arrayBuffer() }) }));
      const rosterCall = /^\/_tendril\/log\/roster\/([a-zA-Z]+)$/u.exec(url.pathname);
      if (rosterCall) return (home ?? self).handler(new Request(new URL(`/_tendril/log/${rosterCall[1]}${url.search}`, HOME), { method: request.method, headers: request.headers, ...(request.method === 'GET' ? {} : { body: await request.arrayBuffer() }) }));
      const res = await handler(await homeSeal.request(request));
      if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = /** @type {{ result?: { logId?: string } } | null} */ (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())))?.result?.logId ?? logId;
      return res;
    },
    handler,
    get rosterLogId() { return rosterLogId; },
    get rosterApp() { return rosterApp; },
    async ensureRoster() {
      if (rosterApp) return rosterApp;
      const genesis = await createLog(service, {
        creator: rosterKeyring,
        finality: notaryPolicy(identity.publicKeyHex),
        domains: [{ domain: 'roster', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['roster'] }],
        grants: [{ subject: '@signed-in', role: 'reader', target: 'page' }],
      });
      rosterLogId = genesis.logId;
      rosterApp = await LogApplicationSession.open({ genesis, identity: rosterKeyring, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
      await rosterApp.sync();
      return rosterApp;
    },
    async closeRoster() { await rosterApp?.close(); rosterApp = null; },
    role: async publicKey => pageRoleOf(await service.heldGenesis(logId), await service.authorityRegisters(logId), publicKey),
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

/** Open a page log as a device holding a seat on `sourceApp` (`from:<alias>/<audience>`). */
async function joinBySeat(pageHost, sourceApp, sourceOwner, { alias, audience, identity }) {
  await soon(`${alias}/${audience} seat`, [sourceOwner, sourceApp], () => sourceApp.session.seatFor(alias, [audience]));
  const genesis = await pageHost.service.heldGenesis(pageHost.logId);
  const app = await LogApplicationSession.open({ genesis, identity, host: pageHost.service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.join({ seatOf: sourceApp.session, source: alias, audiences: [audience] });
  return app;
}

test('a linked page follows Home\'s list: seated Home members join with Home\'s role, a dropped member loses it, a page removal wins', { timeout: 300_000 }, async () => {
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
      const url = new URL(typeof input === 'string' ? input : input.url);
      const sub = new RegExp(`^/_tendril/account/t/${PAGE_ID}/log/([a-zA-Z-]+)$`, 'u').exec(url.pathname)?.[1];
      if (url.pathname === '/_tendril/account/overview') return Response.json({ pages: [{ id: PAGE_ID, summary: { log_id: pageHost.logId } }] });
      if (sub === 'home-seal') return Response.json({ seal: pageHost.homeSeal });
      if (sub === 'access') {
        const regs = await pageHost.service.authorityRegisters(pageHost.logId);
        const genesis = await pageHost.service.heldGenesis(pageHost.logId);
        const members = [...membersOf(genesis, regs)].filter(pk => pageRoleOf(genesis, regs, pk) !== null)
          .map(publicKey => ({ publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? null }));
        const src = regs.sources?.get('home');
        const requests = [...regs.joinRequests].map(([publicKey, r]) => ({ publicKey, accountId: r.accountId ?? null,
          role: r.role ?? accountRoleOf(regs, r.accountId) ?? signedInRoleOf(regs) }));
        return Response.json({ logId: pageHost.logId, admissionMode: regs.admissionMode, members, requests, homeLinked: true, defaultJoinRole: signedInRoleOf(regs),
          homeDelegation: src ? { sourceLogId: /** @type {{ logId?: string }} */ (src.record)?.logId ?? null, maxRole: 'admin', cutTimeMs: Math.max(0, ...Object.values(src.lost ?? {})), grants: 0 } : null });
      }
      return pageHost.handler(new Request(new URL(`/_tendril/log/${sub}${url.search}`, PAGE), { method: init.method, headers: init.headers, ...(init.method === 'GET' ? {} : { body: init.body }) }));
    }) }).methods;

  // Home lists two more people: an administrator (confirmed on Home) and a writer
  for (const [accountId, role] of [['acct:partner', 'admin'], ['acct:friend', 'writer']]) {
    assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject(accountId), role, target: 'page' }])).ok, true);
  }
  const partnerHome = await openHome('acct:partner');
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();
  await homeDevice.app.confirmDevice(partnerHome.app.id);
  await partnerHome.app.sync();
  await homeMethods['homeDelegation.publish']();
  const status = await homeMethods['homeDelegation.status']();
  assert.deepEqual(status.grants.map(g => [g.accountId, g.role]), [['acct:friend', 'writer'], ['acct:owner', 'admin'], ['acct:partner', 'admin']]);
  assert.equal((await homeMethods['homeDelegation.publish']()).published, false);

  // The owner's laptop creates a private page with central access; linking to Home follows Home's authority
  pageHost.setHomeInbox((await homeMethods['homeInbox.ensure']()).inbox);
  pageHost.putCentral();
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const laptop = await openPage('acct:owner');
  assert.deepEqual(laptop.app.sources().map(s => [s.name, s.logId]), [['home', homeDevice.app.logId]]);
  assert.equal(homeFollowing(laptop.app).following, true);
  assert.equal(signedInRoleOf(registersOf(laptop.app)), null);

  // Partner joins the page using their Home admin seat
  const partnerPage = await joinBySeat(pageHost, partnerHome.app, homeDevice.app, { alias: 'home', audience: 'admin', identity: partnerHome.identity });
  assert.equal(await pageHost.role(partnerPage.id), 'admin');

  // A page's own device removal wins over Home's seat
  const friendPage = await joinBySeat(pageHost, friendHome.app, homeDevice.app, { alias: 'home', audience: 'writer', identity: friendHome.identity });
  assert.equal(await pageHost.role(friendPage.id), 'writer');
  await laptop.app.sync();
  await laptop.app.removeDevice(friendPage.id);
  assert.equal(await pageHost.role(friendPage.id), null);
  await friendPage.close();

  // Home removes the partner: once the page hears Home's newer authority root, partner's role drops
  const stopHearing = laptop.app.hearFrom(homeDevice.app);
  try {
    await homeDevice.app.removeDevice(partnerHome.app.id);
    await publishHomeDelegation(homeDevice.app, []);
    await soon('partner removed from page', [homeDevice.app, laptop.app], async () => (await pageHost.role(partnerPage.id)) === null);
    await partnerPage.sync().catch(() => {});
    assert.equal(partnerPage.isMember() && partnerPage.status.standing?.reads !== false, false);
  } finally {
    stopHearing();
  }
  await partnerPage.close();

  // An account Home does not list asks to join; approving gives it writer
  const stranger = await openPage('acct:stranger');
  assert.equal(stranger.app.isMember(), false);
  await laptop.app.sync();
  assert.deepEqual(laptop.app.joinRequests().map(r => [r.accountId, r.role]), [['acct:stranger', null]]);
  await homeMethods['homePages.approve'](PAGE_ID, stranger.app.publicKeyHex);
  assert.equal(await pageHost.role(stranger.app.id), 'writer');
  await stranger.app.close();

  // Following off from Home's access sheet restores the page's default join role; reopening stays off
  await homeMethods['homePages.follow'](PAGE_ID, false);
  await laptop.app.sync();
  await laptop.app.close();
  const again = await openPage('acct:owner');
  assert.equal(homeFollowing(again.app).following, false);
  assert.equal(signedInRoleOf(registersOf(again.app)), 'writer');
  const guest = await openPage('acct:guest');
  assert.equal(await pageHost.role(guest.app.id), 'writer');
  await homeMethods['homePages.follow'](PAGE_ID, true, { maxRole: 'writer' });
  await again.app.sync();
  assert.equal(homeFollowing(again.app).maxRole, 'writer');
  assert.equal(signedInRoleOf(registersOf(again.app)), null);
  assert.equal(await pageHost.role(guest.app.id), 'writer');
  for (const s of [guest, again, partnerHome, friendHome, homeDevice]) await s.app.close();
});

test('a paranoid page follows Home through its members, with no host moving it', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const openHome = account => openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:owner');
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();

  const pageHost = host({ home: homeHost });
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const laptopStore = new MemoryBytesStore();
  const laptop = await openPage('acct:owner', laptopStore);
  const admission = admissionExtensions(laptop.app).methods;
  await admission['admission.paranoid'](true);
  await laptop.app.setApprovalScope('every');
  assert.equal(laptop.app.admissionMode, 'approval');
  assert.equal(homeFollowing(laptop.app).following, true);

  // Under approvalScope 'every', even a seated Home member waits for approval before taking its seat
  const friendPage = await joinBySeat(pageHost, friendHome.app, homeDevice.app, { alias: 'home', audience: 'writer', identity: friendHome.identity });
  assert.equal(friendPage.isMember(), false);
  await laptop.app.sync();
  await laptop.app.approveJoin(friendPage.id, 'inherit');
  assert.equal(await pageHost.role(friendPage.id), 'writer');
  assert.deepEqual(grantsTo(await pageHost.service.authorityRegisters(pageHost.logId), deviceSubjectOf(friendPage.id)), []);

  // Home removes the friend; the owner's device hears Home and drops the friend on the paranoid page
  const stopHearing = laptop.app.hearFrom(homeDevice.app);
  try {
    await homeDevice.app.removeDevice(friendHome.app.id);
    await soon('friend removed on paranoid page', [homeDevice.app, laptop.app], async () => (await pageHost.role(friendPage.id)) === null);
  } finally {
    stopHearing();
  }
  await friendPage.close();
  for (const s of [laptop, friendHome, homeDevice]) await s.app.close();
});

test('an organization Home and its team pages follow the host\'s roster log: a member the roster drops loses its roles', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host({ owner: 'acct:steward', team: true });
  const roster = await homeHost.ensureRoster();
  const coownerId = createLogIdentity(), memberId = createLogIdentity();
  await roster.admitMember({ principalHex: coownerId.publicKeyHex, role: 'admin', accountId: 'acct:coowner' });
  await roster.admitMember({ principalHex: memberId.publicKeyHex, role: 'writer', accountId: 'acct:member' });
  await roster.sync();
  const rosterGenesis = await homeHost.service.heldGenesis(homeHost.rosterLogId);
  const coownerRoster = await LogApplicationSession.open({ genesis: rosterGenesis, identity: coownerId, host: homeHost.service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  const memberRoster = await LogApplicationSession.open({ genesis: rosterGenesis, identity: memberId, host: homeHost.service, store: new MemoryBytesStore(), syncIntervalMs: 0 });

  homeHost.putCentral();
  const openHome = (account, store = new MemoryBytesStore()) => openLogPage({ base: HOME, store, imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs(account) });
  const homeDevice = await openHome('acct:steward');
  assert.deepEqual(homeDevice.app.sources().map(s => [s.name, s.logId]), [['roster', homeHost.rosterLogId]]);
  assert.equal(signedInRoleOf(registersOf(homeDevice.app)), null);

  // Roster member joins Home via roster seat
  const memberHome = await joinBySeat(homeHost, memberRoster, roster, { alias: 'roster', audience: 'writer', identity: memberId });
  assert.equal(await homeHost.role(memberHome.id), 'writer');

  // Team page follows both Home and the roster
  const pageHost = host({ owner: 'acct:lead', home: homeHost });
  pageHost.putCentral();
  const openPage = (account, store = new MemoryBytesStore()) => openLogPage({ base: PAGE, store, imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const creator = await openPage('acct:lead');
  assert.deepEqual(creator.app.sources().map(s => [s.name, s.logId]).sort(),
    [['home', homeDevice.app.logId], ['roster', homeHost.rosterLogId]]);
  assert.equal(homeFollowing(creator.app).roster.rosterLogId, homeHost.rosterLogId);
  assert.equal(signedInRoleOf(registersOf(creator.app)), null);

  // Roster members join the team page via their roster seats
  const coownerPage = await joinBySeat(pageHost, coownerRoster, roster, { alias: 'roster', audience: 'admin', identity: coownerId });
  const memberPage = await joinBySeat(pageHost, memberRoster, roster, { alias: 'roster', audience: 'writer', identity: memberId });
  assert.equal(await pageHost.role(coownerPage.id), 'admin');
  assert.equal(await pageHost.role(memberPage.id), 'writer');
  // Someone off the roster asks to join
  const payer = await openPage('acct:payer');
  assert.equal(payer.app.isMember(), false);

  // Roster drops member: both Home and the team page drop member while keeping coowner
  const stopHome = homeDevice.app.hearFrom(roster), stopPage = creator.app.hearFrom(roster);
  try {
    await roster.removeDevice(memberId.id);
    await roster.session.tellFollowed().catch(() => {});
    await soon('member dropped from team page & Home', [roster, homeDevice.app, creator.app], async () =>
      (await pageHost.role(memberPage.id)) === null && (await homeHost.role(memberHome.id)) === null);
    assert.equal(await pageHost.role(coownerPage.id), 'admin');
  } finally {
    stopHome(); stopPage();
  }

  // Page caps what the roster may give: maxRole 'writer' caps coowner to 'writer'
  await delegateToRoster(creator.app, { rosterLogId: homeHost.rosterLogId, source: homeHost.service, maxRole: 'writer', force: true });
  assert.equal(await pageHost.role(coownerPage.id), 'writer');
  assert.equal(rosterDelegationOf(creator.app).max, 'writer');

  for (const s of [payer.app, coownerPage, memberPage, memberHome, creator.app, homeDevice.app, coownerRoster, memberRoster]) await s.close();
  await homeHost.closeRoster();
});

test('a Personal Home follows no roster: it lists its own people, and an account role with no device stays off its list', { timeout: 300_000 }, async () => {
  const home = await import('../../docs/tutorial/templates/home/domain.mjs');
  const builtins = createBuiltinRuntime();
  const homeHost = host();
  const homeDevice = await openLogPage({ base: HOME, store: new MemoryBytesStore(), imports: home.imports, topics: home.topics, groups: home.groups,
    definition: home.definition, builtins, syncIntervalMs: 0, fetch: homeHost.fetchAs('acct:owner') });
  const homeMethods = homeExtensions(homeDevice.app, { identity: homeDevice.identity, backup: fake(async () => ({})) }).methods;
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  assert.deepEqual(homeDevice.app.sources(), []);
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
  assert.equal((await homeDevice.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  const friendHome = await openHome('acct:friend');
  await homeDevice.app.sync();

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

  // Home's member joins via seat; owner joins via sign-in; stranger waits
  const friend = await joinBySeat(pageHost, friendHome.app, homeDevice.app, { alias: 'home', audience: 'writer', identity: friendHome.identity });
  assert.equal(await pageHost.role(friend.id), 'writer');
  const openPage = account => openLogPage({ base: PAGE, store: new MemoryBytesStore(), imports, topics, builtins, syncIntervalMs: 0, fetch: pageHost.fetchAs(account) });
  const owner = await openPage('acct:owner');
  assert.ok(['owner', 'admin'].includes(await pageHost.role(owner.app.id)));
  const stranger = await openPage('acct:stranger');
  assert.equal(stranger.app.isMember(), false);
  await friend.close();
  for (const x of [stranger, owner, agent, friendHome, homeDevice]) await x.app.close();
});
