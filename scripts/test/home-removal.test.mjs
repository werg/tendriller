// Removing one of the person's own devices from Home and from every page of theirs
// (session/log-home-removal.mjs): two devices of one account, several pages, a host that notes which
// browser holds which key, and pages that do not answer.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { LogApplicationSession, LogService, MemoryBytesStore, createBuiltinRuntime, createLogIdentity, connectLogService, createLogServiceHandler, decodeLogValue, encodeLogWire } from '@chronolog/peer-session/log-service';
import { bytesToHex, deviceSubjectOf, hexToBytes, membersOf, pageRoleOf, principalOfSubject } from '@chronolog/peer-session';
import { HOME_INBOX_ENTRY, deviceNote, homeExtensions, homePageRoutes, inboxKeyPair } from '../../session/log-home.mjs';
import { homeKeyringIdentity, homeSealRoute, openHomeSeal, renewHomeKeyring } from '../../session/log-home-keyring.mjs';
import { accountSubject, registersOf } from '../../session/log-grants.mjs';
import { madeBy } from '../../session/log-made-by.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { openLogPage as openPage } from '../../session/log-page.mjs';
import * as home from '../../docs/tutorial/templates/home/domain.mjs';
import { homeSealSlot } from './helpers/home-seal.mjs';
import { imports, topics } from './helpers/log-page-host.mjs';
import { fake } from './helpers/fake.mjs';

const OWNER = 'acct:owner', HOME_ID = 'homehomehome', builtins = createBuiltinRuntime();
const LAPTOP = 'a'.repeat(32), PHONE = 'b'.repeat(32), TABLET = 'd'.repeat(32);
/** @typedef {{ account: string, browser: string | null }} Visitor */

/** The account's host: Home and pages by id, the browsers it noted, and its answers to Home (server/src/log-service.ts, home-account-api.ts). */
function account({ central = false } = {}) {
  /** @type {Map<string, any>} */
  const pages = new Map();
  /** @type {{ inbox: string | null, down: Set<string>, noted: (browser: string | null, page: string) => string | null, calls: number, asked: string[], closed: Set<string | null>, before: ((sub: string, page: string | null) => void | Promise<void>) | null, afterMark: (() => void) | null, beforeInbox: (() => Promise<unknown>) | null }} */
  const state = { inbox: null, down: new Set(), noted: browser => browser, calls: 0, asked: [], closed: new Set(), before: null, afterMark: null, beforeInbox: null };
  const add = (/** @type {string} */ id) => {
    const base = `https://${id}.test/`;
    const identity = createLogIdentity(), service = new LogService({ identity, origins: origin => origin.endsWith('.test'), store: new MemoryBytesStore() });
    const handler = createLogServiceHandler(fake({ call: (/** @type {string} */ method, /** @type {readonly any[]} */ args) => /** @type {any} */ (service)[method](...args) }), { prefix: '/_tendril/log' });
    const seal = homeSealSlot(), browsers = new Map();
    // The key the host keeps for a page with central access (server/src/central-access.ts)
    const courier = createLogIdentity(), offer = central ? { keyring: courier.publicKeyHex, wrapKey: bytesToHex(courier.wrapPublicKey) } : null;
    /** @type {string | null} */
    let logId = null;
    const attest = (/** @type {string} */ deviceHex, /** @type {string} */ accountId) => service.issueJoinAttestation(/** @type {string} */ (logId), { deviceHex, accountId, issuedAtMs: Date.now() });
    const access = async () => {
      if (logId === null) return { logId: null };
      const [regs, genesis] = [await service.authorityRegisters(logId), await service.heldGenesis(logId)];
      const keys = [...membersOf(genesis, regs)];
      const list = regs.sources?.get('home');
      return { logId, private: regs.groups.size > 0, admissionMode: regs.admissionMode, homeLinked: Boolean(seal.seal && keys.includes(principalOfSubject(deviceSubjectOf(seal.seal.keyring)))), homeSeal: seal.hint(), homeDelegation: list ? { sourceLogId: /** @type {{ logId?: string }} */ (list.record)?.logId ?? null, cutTimeMs: Math.max(0, ...Object.values(list.lost ?? {})) } : null,
        members: keys.map(publicKey => ({ publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? null, keyring: regs.keyringScopes.get(publicKey) ?? null,
          ...(browsers.has(publicKey) ? { browser: browsers.get(publicKey), notedAtMs: 1 } : {}) })) };
    };
    const note = (/** @type {string} */ key, /** @type {Visitor} */ who) => { const pid = principalOfSubject(deviceSubjectOf(key)); const browser = state.noted(who.browser, id); if (browser && !browsers.has(pid)) browsers.set(pid, browser); };
    const as = (/** @type {Visitor} */ who) => async (/** @type {any} */ input, /** @type {RequestInit} */ init = {}) => {
      const request = new Request(input instanceof URL ? input.href : input, init), url = new URL(request.url), sub = url.pathname.replace('/_tendril/log/', '');
      if (state.down.has(id) || state.closed.has(who.browser)) throw TypeError('fetch failed');
      state.asked.push(`${id}/${sub}`);
      if (sub === 'page') {
        let genesisWire;
        if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost */ }
        return Response.json({ logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: who.account, role: who.account === OWNER ? 'owner' : 'guest', ...(who.account === OWNER ? { homeInbox: id === HOME_ID ? null : state.inbox, homeSeal: seal.hint(), centralAccess: offer, agents: [] } : {}) });
      }
      if (sub === 'home-seal') return seal.respond(request);
      if (sub === 'attest') { const { deviceHex } = await request.json(); note(deviceHex, who); return Response.json(attest(deviceHex, who.account)); }
      if (sub.startsWith('home/')) return pages.get(HOME_ID).handler(new Request(`${pages.get(HOME_ID).base}_tendril/log/${sub.slice(5)}${url.search}`, init));
      const response = await handler(await seal.request(request));
      if (sub === 'openLog' && response.ok) { logId ??= (/** @type {{ result?: { logId?: string } }} */ (decodeLogValue(new Uint8Array(await response.clone().arrayBuffer())))).result?.logId ?? null; }
      return response;
    };
    /** The host hands the page's keys to who has joined, with nobody else there. */
    const handOut = async () => {
      const host = connectLogService(`${base}_tendril/log`, { fetch: async (/** @type {any} */ input, /** @type {any} */ init) => handler(new Request(input, init)), signals: false });
      const session = await LogApplicationSession.open({ genesis: await service.heldGenesis(/** @type {string} */ (logId)), identity: courier, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
      try { await session.sync(); await session.sync(); } finally { await session.close(); }
    };
    const page = { id, base, handOut, as, access, attest, handler, seal, service, browsers, note, get logId() { return logId; } };
    pages.set(id, page);
    return page;
  };
  /** Home's own routes to the account and its pages, as the browser that has Home open. */
  const fromHome = (/** @type {string} */ browser) => async (/** @type {any} */ input, /** @type {RequestInit} */ init = {}) => {
    if (state.closed.has(browser)) throw TypeError('fetch failed');
    state.calls += 1;
    const url = new URL(input), at = /^\/_tendril\/account\/t\/([a-z2-7]{12})\/log\/([a-zA-Z-]+)$/u.exec(url.pathname);
    if (url.pathname === '/_tendril/account/devices/sign-out') {
      const { device } = JSON.parse(String(init.body)), of = pages.get(HOME_ID).browsers.get(principalOfSubject(deviceSubjectOf(device))) ?? null;
      if (of === browser) return Response.json({ error: { code: 'this_browser' } }, { status: 409 });
      return Response.json({ browser: of, pages: [...pages.keys()].map(id => ({ id, title: id, url: `https://${id}.test/` })), others: [] });
    }
    await state.before?.(at?.[2] ?? '', at?.[1] ?? null);
    if (state.closed.has(browser)) throw TypeError('fetch failed');
    if (!at) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    const page = pages.get(at[1]);
    if (state.down.has(at[1])) throw TypeError('fetch failed');
    if (at[2] === 'access') return Response.json(await page.access());
    if (at[2] === 'home-seal') return page.seal.respond(new Request(url, init));
    if (at[2] === 'hold-devices') return Response.json({ held: [], access: await page.access() });
    if (at[2] === 'attest') return Response.json(page.attest(JSON.parse(String(init.body)).deviceHex, OWNER));
    const answer = await page.handler(new Request(`${page.base}_tendril/log/${at[2]}${url.search}`, init));
    if (at[2] === 'submitAuthorityFact' || at[2] === 'submitEntry' || at[2] === 'selfAdmit') state.afterMark?.();
    return answer;
  };
  return { pages, state, add, fromHome };
}
/** @typedef {ReturnType<typeof account>} Account */

/** @type {any[]} */
const opened = [];
/** Every session a test opened closes with it, whatever happened. */
afterEach(async () => { for (const app of opened.splice(0).reverse()) await app.close().catch(() => {}); });
const settlement = { quietMs: 3_000, intervalMs: 20 };
async function openOn(/** @type {any} */ page, /** @type {Visitor} */ who, /** @type {object} */ options = {}, store = new MemoryBytesStore()) {
  const isHome = page.id === HOME_ID;
  const session = await openPage(/** @type {any} */ ({ base: page.base, store, builtins, settlement, syncIntervalMs: 50, fetch: page.as(who),
    ...(isHome ? { imports: home.imports, topics: home.topics, groups: home.groups, definition: home.definition } : { imports, topics }), ...options }));
  opened.push(session.app);
  await session.background;
  page.note(session.app.publicKeyHex, who);
  return { ...session, store };
}
/** Home on one of the person's devices, with its methods. */
async function openHome(/** @type {Account} */ world, /** @type {string} */ browser, store = new MemoryBytesStore()) {
  const device = await openOn(world.pages.get(HOME_ID), { account: OWNER, browser }, {}, store);
  await device.app.sync();
  const { methods, subscribe } = homeExtensions(device.app, { identity: device.identity, ready: device.background, notes: { list: deviceNote(store, 'home-list'), cameBack: deviceNote(store, 'came-back') }, backup: fake(async () => ({})), pages: homePageRoutes(world.pages.get(HOME_ID).base, world.fromHome(browser)),
    inbox: async input => { if (input) { await world.state.beforeInbox?.(); world.state.inbox = input.wrapKeyHex; } return { wrapKeyHex: world.state.inbox }; } });
  return { ...device, methods: /** @type {any} */ (methods), subscribe, store };
}
const until = async (/** @type {() => unknown} */ held, /** @type {string | (() => unknown)} */ what = 'the condition') => {
  for (let i = 0; i < 300; i += 1) { if (await held()) return; await new Promise(done => setTimeout(done, 50)); }
  throw Error(`waited too long for ${typeof what === 'string' ? what : JSON.stringify(await what())}`);
};
const add = async (/** @type {any} */ app, /** @type {string} */ text) => { const sent = await app.write('notes', 'add', { command: 'add', arguments: { text } }); await sent.materialized(); await app.sync(); };
const texts = (/** @type {any} */ app) => (app.topic('notes') ?? []).map((/** @type {{ text: string }} */ n) => n.text);
/** The removals Home keeps, as this device has them. @returns {Record<string, any>} */
const removalsOf = (/** @type {any} */ device) => device.app.topic('homeAccess')?.removals ?? {};
/** The state each page has in a removal, by id. */
const states = (/** @type {any} */ view) => Object.fromEntries(view.pages.map((/** @type {any} */ p) => [p.pageId, p.reason ? `${p.state}: ${p.reason}` : p.state]));

test('a removed device is out of Home and every page: it writes and reads nothing new anywhere, not with the page secret it kept either', { timeout: 300_000 }, async t => {
  const world = account();
  world.add(HOME_ID);
  // Home is made on the phone, the pages too; the laptop joins them all
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const ids = ['privateaaaaa', 'privatebbbbb', 'publicaaaaaa'];
  /** @type {Record<string, any>} */
  const mine = {}, lost = {};
  for (const id of ids) mine[id] = await openOn(world.add(id), { account: OWNER, browser: PHONE }, { privateLog: !id.startsWith('public') });
  const laptop = await openHome(world, LAPTOP);
  for (const id of ids) {
    lost[id] = await openOn(world.pages.get(id), { account: OWNER, browser: LAPTOP }, { privateLog: !id.startsWith('public') });
    await add(mine[id].app, 'before');
    await until(async () => { await lost[id].app.sync(); return texts(lost[id].app).includes('before'); }, `the laptop to read ${id}`);
  }
  // What the laptop can keep: the secret of each page's Home keyring, opened with Home's inbox key
  await until(async () => { await laptop.app.sync(); return Object.keys(/** @type {{ links?: object } | null} */ (laptop.app.topic('homeAccess'))?.links ?? {}).length > 0; }, 'the laptop to read Home’s directory');
  const inboxSeed = /** @type {any} */ (laptop.app.topic('homeAccess')).links[HOME_INBOX_ENTRY].secret;
  const oldKeyrings = ids.filter(id => world.pages.get(id).seal.seal).map(id => world.pages.get(id).seal.seal);
  assert.equal(oldKeyrings.length, 2, 'both private pages are linked to Home');

  const signedBefore = await laptop.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'admin', target: 'page' }]).then(r => r.ok === true, () => false);

  // One page does not answer when the phone removes the laptop
  world.state.down.add('privatebbbbb');
  const first = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop');
  assert.equal(first.done, false);
  assert.deepEqual(states(first), { privateaaaaa: 'done', privatebbbbb: 'open: unreachable', publicaaaaaa: 'done' });
  // Home closes; the next opening goes on with the page that is left
  await phone.app.close();
  world.state.down.clear();
  world.state.calls = 0;
  const again = await openHome(world, PHONE, phone.store);
  // By itself: nobody has to press anything
  await until(async () => (await again.methods['homeRemoval.state']()).removals.length === 0, 'Home to finish');
  t.diagnostic(`${world.state.calls} requests for Home and three pages, one of them not done before`);

  // Home's list takes nothing from it any more either
  const listed = async () => JSON.stringify(await again.methods['homeDelegation.status']());
  const list = await listed();
  assert.equal((await laptop.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:thief'), role: 'admin', target: 'page' }]).catch(() => ({ ok: false }))).ok, false);
  assert.equal(await listed(), list);
  t.diagnostic(`the laptop could sign Home’s list before: ${signedBefore}`);

  for (const id of ids) {
    const regs = await world.pages.get(id).service.authorityRegisters(world.pages.get(id).logId);
    assert.equal(regs.revoked.has(lost[id].app.id), true, `${id} removed the laptop`);
    assert.equal(regs.revoked.has(mine[id].app.id), false, `${id} keeps the phone`);
    assert.equal([...regs.accounts].filter(([key, owner]) => owner === OWNER && !regs.revoked.has(key) && !regs.keyringScopes.has(key)).length, 1, `${id}: nobody Home let in for the moment is left`);
    await mine[id].app.sync();
    await add(mine[id].app, 'after');
    // Whatever the laptop still shows itself, nothing it writes arrives
    await add(lost[id].app, 'from the laptop').catch(() => {});
    await mine[id].app.sync();
    assert.deepEqual(texts(mine[id].app), ['before', 'after'], id);
    if (!id.startsWith('public')) { await lost[id].app.sync().catch(() => {}); assert.equal(texts(lost[id].app).includes('after'), false, `${id}: the laptop reads nothing new`); }
  }
  // The secret it kept: that keyring is off the page, and the new seal does not open for the old inbox key
  const old = await inboxKeyPair(inboxSeed);
  for (const id of ids.slice(0, 2)) {
    const page = world.pages.get(id), regs = await page.service.authorityRegisters(page.logId);
    for (const { keyring } of oldKeyrings) assert.equal(regs.accounts.has(keyring) && !regs.revoked.has(keyring), false);
    assert.equal(oldKeyrings.some(seal => seal.keyring === page.seal.seal.keyring), false, 'the page has a new Home keyring');
    await assert.rejects(openHomeSeal({ logId: page.logId, seal: page.seal.seal, inbox: old }));
  }
});

/** A person with Home and one page, made on `by`, and opened on both devices. */
async function twoDevices(/** @type {string} */ by, /** @type {object} */ options = {}) {
  const world = account(), other = by === PHONE ? LAPTOP : PHONE, id = 'pagepagepage';
  world.add(HOME_ID); world.add(id);
  const homes = { [by]: await openHome(world, by) };
  await homes[by].methods['homeInbox.ensure']();
  const devices = { [by]: await openOn(world.pages.get(id), { account: OWNER, browser: by }, options) };
  homes[other] = await openHome(world, other);
  await homes[by].app.sync();
  await homes[by].app.confirmDevice(homes[other].app.id);
  devices[other] = await openOn(world.pages.get(id), { account: OWNER, browser: other }, options);
  await devices[by].app.sync();
  await devices[by].app.confirmDevice(devices[other].app.id);
  await homes[by].app.sync(); await homes[by].app.sync(); await homes[other].app.sync();
  const onPage = async (/** @type {string} */ browser) => !(await world.pages.get(id).service.authorityRegisters(world.pages.get(id).logId)).revoked.has(devices[browser].app.id);
  return { world, id, homes, devices, onPage, page: world.pages.get(id) };
}

test('Home and the page were both made on the lost laptop: the phone removes it from both', { timeout: 120_000 }, async t => {
  const { homes, devices, onPage, id } = await twoDevices(LAPTOP);
  await until(async () => { await homes[PHONE].app.sync(); return homes[PHONE].app.topic('homeAccess') !== undefined; }, 'the phone to read Home’s directory');
  // The laptop had Home open while the phone was there already
  await until(async () => { await homes[PHONE].methods['homeDelegation.publish'](); return homes[PHONE].methods['homeDelegation.failure']() === null; }, 'the phone to sign Home’s list');
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex);
  t.diagnostic(JSON.stringify([removed.home, removed.pages]).slice(0, 600));
  // On Home the confirmed phone removes the laptop; on a page the laptop created, Chronolog 0.4 §2.15
  // requires a confirmed device of the owner on that page (not a keyring) to remove its creator device.
  assert.equal(removed.home.state, 'done');
  assert.deepEqual(states(removed), { [id]: 'open: made-here' });
  await devices[PHONE].app.removeDevice(devices[LAPTOP].app.id);
  const finished = await homes[PHONE].methods['homeRemoval.continue'](homes[LAPTOP].app.publicKeyHex);
  assert.equal(finished.done, true);
  assert.deepEqual(states(finished), { [id]: 'done' });
  assert.equal(await onPage(LAPTOP), false);
  assert.equal(await onPage(PHONE), true);
});

test('the host names no browser, or a wrong one: nothing counts as removed that is still on the page, and the person says whose it is', { timeout: 120_000 }, async () => {
  for (const [what, noted] of /** @type {const} */ ([['none', () => null], ['the phone’s', (/** @type {string | null} */ browser, /** @type {string} */ page) => (page === HOME_ID ? browser : PHONE)]])) {
    const world = account(); world.state.noted = noted;
    world.add(HOME_ID); const page = world.add('pagepagepage');
    const phone = await openHome(world, PHONE); await phone.methods['homeInbox.ensure']();
    const mine = await openOn(page, { account: OWNER, browser: PHONE }), laptop = await openHome(world, LAPTOP), lost = await openOn(page, { account: OWNER, browser: LAPTOP });
    await phone.app.sync(); await phone.app.sync();
    const first = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex);
    assert.equal(first.done, false, what);
    assert.deepEqual(states(first), { pagepagepage: 'open: unclear' }, what);
    assert.deepEqual(first.pages[0].unclear.map((/** @type {any} */ e) => e.publicKey).sort(), [mine.app.id, lost.app.id].sort(), what);
    const second = await phone.methods['homeRemoval.sort'](laptop.app.publicKeyHex, { mine: [mine.app.id], gone: [lost.app.id] });
    assert.equal(second.done, true, what);
    const regs = await page.service.authorityRegisters(page.logId);
    assert.deepEqual([regs.revoked.has(lost.app.id), regs.revoked.has(mine.app.id)], [true, false], what);
  }
});

test('a page that approves every device is left to the person, with the way there', { timeout: 120_000 }, async () => {
  const { homes, onPage, id, devices } = await twoDevices(PHONE);
  await admissionExtensions(devices[PHONE].app, fake({})).methods['admission.paranoid']?.(true);
  await devices[PHONE].app.sync();
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex);
  assert.equal(removed.done, false);
  assert.deepEqual(states(removed), { [id]: 'open: approves' });
  assert.equal(removed.pages[0].url, `https://${id}.test/`);
  await devices[PHONE].app.removeDevice(devices[LAPTOP].app.id);
  assert.equal((await homes[PHONE].methods['homeRemoval.continue'](homes[LAPTOP].app.publicKeyHex)).done, true, 'and is done once it was removed there');
  assert.equal(await onPage(PHONE), true);
});

test('Home closed while it was on a page for a moment: the next opening takes that key off the page', { timeout: 120_000 }, async () => {
  const world = account(), id = 'pagepagepage';
  world.add(HOME_ID); const page = world.add(id);
  const homes = { [PHONE]: await openHome(world, PHONE) };
  await homes[PHONE].methods['homeInbox.ensure']();
  const devices = { [PHONE]: await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: false }) };
  homes[LAPTOP] = await openHome(world, LAPTOP);
  await homes[PHONE].app.sync();
  await homes[PHONE].app.confirmDevice(homes[LAPTOP].app.id);
  devices[LAPTOP] = await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: false });
  await homes[PHONE].app.sync(); await homes[PHONE].app.sync();
  const onPage = async (/** @type {string} */ browser) => !(await page.service.authorityRegisters(page.logId)).revoked.has(devices[browser].app.id);
  world.state.afterMark = () => { world.state.down.add(page.id); };
  const first = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex);
  assert.equal(first.done, false);
  const guests = async () => { const regs = await page.service.authorityRegisters(page.logId); return [...regs.settledJoins.keys()].filter(key => !regs.revoked.has(key) && ![PHONE, LAPTOP].some(b => devices[b].app.id === key)); };
  assert.equal((await guests()).length, 1, 'the key is still there');
  await homes[PHONE].app.close();
  world.state.afterMark = null; world.state.down.clear();
  const again = await openHome(world, PHONE, homes[PHONE].store);
  await until(async () => (await again.methods['homeRemoval.state']()).removals.length === 0, 'Home to finish');
  assert.deepEqual(await guests(), []);
  assert.deepEqual([await onPage(LAPTOP), await onPage(PHONE)], [false, true]);
});

test('taking a recovery code back names what it let in and what it gave to others, which stays until taken back too', { timeout: 120_000 }, async () => {
  const { homes, devices } = await twoDevices(PHONE);
  const { app } = devices[PHONE], admission = /** @type {any} */ (admissionExtensions(app, fake({})).methods);
  await devices[LAPTOP].app.sync();
  const theirs = /** @type {any} */ (admissionExtensions(devices[LAPTOP].app, fake({})).methods);
  await theirs['admission.invite']({ role: 'writer' });
  assert.equal((await devices[LAPTOP].app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:eve'), role: 'writer', target: 'page' }])).ok, true);
  await app.sync();
  // The same reading serves a device: here the laptop made both
  const made = await madeBy(app, [devices[LAPTOP].app.publicKeyHex]);
  assert.deepEqual([made.invites.map(i => i.role), made.grants.map(g => [g.accountId, g.role])], [['writer'], [['acct:eve', 'writer']]]);
  assert.deepEqual((await madeBy(app, [app.publicKeyHex])).grants, []);
  await admission['admission.takeBack'](made);
  assert.deepEqual(await madeBy(app, [devices[LAPTOP].app.publicKeyHex]), { invites: [], grants: [], keyrings: [] });
  assert.equal([...registersOf(app).grants.values()].some((/** @type {any} */ g) => g.subject === 'acct:eve'), false);
  // Removing the laptop takes the invitations it made along
  await theirs['admission.invite']({ role: 'reader' });
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex);
  assert.deepEqual([removed.done, removed.pages[0].invites], [true, 1]);
});

test('a device that may not sign Home’s list yet says so, and the recovery code hands the signing on to it', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const laptop = await openHome(world, LAPTOP), seed = 'c'.repeat(64);
  await laptop.methods['homeRecovery.enable'](seed);
  await laptop.methods['homeDelegation.publish']();
  await laptop.app.close();
  const phone = await openHome(world, PHONE);
  /** @type {(string | null)[]} */
  const told = [];
  phone.subscribe(message => { told.push(message.topic === 'homeList' ? message.failure?.code ?? null : message.topic); });
  await phone.methods['homeDelegation.publish']();
  assert.equal(phone.methods['homeDelegation.failure']().code, 'VIEW_SIGNER_REQUIRED');
  await phone.methods['homeRecovery.open'](seed);
  assert.equal(phone.methods['homeDelegation.failure'](), null);
  assert.deepEqual(told, ['VIEW_SIGNER_REQUIRED', null, 'homeCameBack']);
  assert.equal((await phone.methods['homeRemoval.state']()).cameBack, true);
});

test('the only device is lost: a new one alone comes back with the recovery code and removes it from Home and the pages', { timeout: 120_000 }, async () => {
  const world = account(), ids = ['privateaaaaa', 'publicaaaaaa'], seed = 'c'.repeat(64);
  world.add(HOME_ID);
  const laptop = await openHome(world, LAPTOP);
  await laptop.methods['homeInbox.ensure']();
  for (const id of ids) await (await openOn(world.add(id), { account: OWNER, browser: LAPTOP }, { privateLog: id.startsWith('private') })).app.close();
  await laptop.methods['homeRecovery.enable'](seed);
  await laptop.methods['homeDelegation.publish']();
  await until(async () => { await laptop.app.sync(); return laptop.app.topic('homeAccess') !== undefined; }, 'Home’s directory');
  world.state.closed.add(LAPTOP);
  await laptop.app.close();

  const phone = await openHome(world, PHONE);
  await phone.methods['homeRecovery.open'](seed);
  await until(async () => { await phone.app.sync(); return phone.app.topic('homeAccess') !== undefined; }, 'the phone to read Home’s directory');
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex);
  // The phone is confirmed on Home via the recovery code so Home removes the lost laptop; pages the
  // lost laptop created stay `made-here` under Chronolog 0.4 §2.15 until removed on the page itself.
  assert.deepEqual([removed.home, states(removed)], [{ state: 'done' }, Object.fromEntries(ids.map(id => [id, 'open: made-here']))]);
  assert.equal(phone.app.members().some(m => m.principalHex === laptop.app.id), false);
});

/** Home with one private page and one code, on the laptop; both devices read Home's directory. */
async function twoWithCode(/** @type {string} */ seed, creator = PHONE) {
  const world = account();
  world.add(HOME_ID);
  const laptop = await openHome(world, LAPTOP);
  await laptop.methods['homeInbox.ensure']();
  await laptop.methods['homeRecovery.enable'](seed);
  await laptop.methods['homeDelegation.publish']();
  const phone = await openHome(world, PHONE);
  await laptop.app.sync();
  await laptop.app.confirmDevice(phone.app.id);
  await until(async () => { await laptop.app.sync(); await phone.app.sync(); return phone.app.topic('homeAccess') !== undefined; }, 'the phone to read Home’s directory');
  const firstBrowser = creator, secondBrowser = creator === PHONE ? LAPTOP : PHONE;
  const page = await openOn(world.add('privateaaaaa'), { account: OWNER, browser: firstBrowser }, { privateLog: true });
  await add(page.app, 'before');
  await openOn(world.pages.get('privateaaaaa'), { account: OWNER, browser: secondBrowser }, { privateLog: true });
  await laptop.methods['homeDelegation.publish']();
  await phone.app.sync();
  return { world, laptop, phone, page };
}
/** What a new browser with this code gets of Home with everybody else offline: null when the code opens nothing. */
async function backWith(/** @type {Account} */ world, /** @type {string} */ seed) {
  world.state.closed.add(LAPTOP).add(PHONE);
  try {
    const tablet = await openHome(world, TABLET);
    const opens = await tablet.methods['homeRecovery.open'](seed).then(() => true, () => false);
    if (!opens) return null;
    await until(async () => { await tablet.app.sync(); return tablet.app.topic('homeAccess') !== undefined; }, 'the tablet to read Home’s directory');
    return tablet;
  } finally { world.state.closed.clear(); }
}

test('“somebody else could have it”: the old code goes before Home’s new secrets, the next one opens Home alone', { timeout: 200_000 }, async () => {
  const [old, next] = ['c'.repeat(64), 'e'.repeat(64)], { world, laptop, phone } = await twoWithCode(old);
  const code = phone.app.keyrings({ scope: 'recovery' })[0].principalHex, inbox = world.state.inbox;
  const holds = () => phone.app.members().some(m => m.principalHex === code);
  /** Whether the code was still in Home at each new inbox key. @type {boolean[]} */
  const at = [];
  let held = inbox;
  Object.defineProperty(world.state, 'inbox', { configurable: true, get: () => held, set: value => { if (value !== held) at.push(holds()); held = value; } });
  assert.equal((await phone.methods['homeRemoval.code']()).code, true);
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop', { dropCode: true });
  assert.deepEqual([removed.done, removed.home.state], [true, 'done']);
  assert.deepEqual(at, [false], 'one new inbox key, made once the code was gone');
  assert.equal((await phone.methods['homeRemoval.code']()).code, false);
  // Whoever has the old code is nobody in Home, before there is a new one and after
  assert.equal(await backWith(world, old), null);
  await phone.methods['homeRecovery.enable'](next);
  assert.equal(await backWith(world, old), null);
  // The sole holder of the keys, with the one device left off, gets back in with the new code, and into the page
  const tablet = await backWith(world, next);
  assert.ok(tablet, 'the new code opens Home');
  world.state.closed.add(PHONE).add(LAPTOP);
  assert.ok((await tablet.methods['homePages.invite']('privateaaaaa', { role: 'writer' })).fragment, 'and acts on the page with its present keyring');
});

test('“no, only I have them” leaves the code as it is, and it opens Home after the removal', { timeout: 120_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed);
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex);
  assert.equal(removed.done, true);
  assert.ok(await backWith(world, seed));
});

test('a stranger who came in with the code leaves with it, one’s own device that did stays', { timeout: 200_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed, LAPTOP);
  // A Home that approves every device: signing in lets nobody in, the code does
  assert.equal((await laptop.app.session.submitAuthority([{ relation: 'admission_mode', mode: 'approval' }, { relation: 'approval_scope', scope: 'every' }])).ok, true);
  const [mine, theirs] = [await openHome(world, TABLET), await openHome(world, 'e'.repeat(32))];
  for (const device of [mine, theirs]) await device.methods['homeRecovery.open'](seed);
  await until(async () => { await laptop.app.sync(); return (await laptop.methods['homeRemoval.code']()).through.length === 2; }, 'both to be told of');
  await laptop.methods['homeRemoval.start'](phone.app.publicKeyHex, 'Old phone', { dropCode: true, notMine: [theirs.app.publicKeyHex] });
  await until(async () => (await laptop.methods['homeRemoval.state']()).removals.length === 0, () => laptop.methods['homeRemoval.state']());
  const there = laptop.app.members().map(m => m.principalHex);
  assert.deepEqual([phone, theirs, mine, laptop].map(d => there.includes(d.app.id)), [false, false, true, true]);
});

test('where several people approve, taking back one’s own compromised code still completes at once and rotates Home’s secrets', { timeout: 120_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed), inbox = world.state.inbox;
  const partner = createLogIdentity();
  assert.equal((await phone.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:partner'), role: 'owner', target: 'page' }])).ok, true);
  const other = await openOn(world.pages.get(HOME_ID), { account: 'acct:partner', browser: null }, { identity: partner });
  await until(async () => { await phone.app.sync(); return phone.app.members().some(m => m.accountId === 'acct:partner'); }, 'the partner in Home');
  await phone.app.confirmDevice(other.app.id);
  await phone.app.setQuorum({ gated: ['anchor', 'govern'], need: 2, approvers: 'holders:govern' });
  await phone.app.sync();
  // Under Chronolog 0.4 (AUTHORITY_MODEL §3), revoking one's own recovery keyring and own device
  // requires no quorum capability, so a compromised code is stopped immediately and Home rotates secrets.
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop', { dropCode: true });
  assert.deepEqual([removed.done, removed.home.state, world.state.inbox === inbox], [true, 'done', false]);
  assert.equal(await backWith(world, seed), null);
});

test('a second device signs Home’s list by itself once the first has Home open', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const store = new MemoryBytesStore();
  const first = await openHome(world, LAPTOP, store);
  await first.methods['homeDelegation.publish']();
  await first.app.close();
  // The phone joins while the laptop is away; later somebody opens Home on the laptop and confirms it
  const phone = await openHome(world, PHONE), laptop = await openHome(world, LAPTOP, store);
  const signs = async () => { await phone.methods['homeDelegation.publish'](); return phone.methods['homeDelegation.failure']() === null; };
  assert.equal(await signs(), false);
  await laptop.app.sync();
  await laptop.app.confirmDevice(phone.app.id);
  await until(signs, 'the phone to sign');
  // It goes on without the laptop
  await laptop.app.close();
  await phone.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }]);
  await phone.methods['homeDelegation.publish']();
  assert.equal(phone.methods['homeDelegation.failure'](), null);
  const regs = await world.pages.get(HOME_ID).service.authorityRegisters(phone.app.logId);
  assert.equal([...regs.grants.values()].some(g => g.subject === accountSubject('acct:friend') && g.role === 'writer'), true);
});

test('closed at any moment of a removal, Home finishes it when it opens again, and until then counts no page that still has the device', { timeout: 300_000 }, async t => {
  // How many requests on the page still arrive: with none, the laptop is not out of Home yet either
  for (const last of [0, 1, 5, 9, 13, 16]) {
    const { world, id, homes, onPage } = await twoDevices(PHONE, { privateLog: true });
    let seen = 0;
    world.state.before = (_sub, page) => { if (page === id && (seen += 1) > last) world.state.closed.add(PHONE); };
    const cut = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex, 'Old laptop');
    assert.equal(world.state.closed.has(PHONE), true, `request ${last + 1} comes`);
    const claimed = cut.done || cut.pages.some((/** @type {any} */ p) => p.pageId === id && p.state === 'done');
    if (claimed) assert.equal(await onPage(LAPTOP), false, `after ${last} requests: nothing is said to be done that is not`);
    await homes[PHONE].app.close();
    world.state.before = null; world.state.closed.clear();
    const again = await openHome(world, PHONE, homes[PHONE].store);
    await until(async () => (await again.methods['homeRemoval.state']()).removals.length === 0, `Home to finish after ${last} requests`);
    assert.deepEqual([await onPage(LAPTOP), await onPage(PHONE)], [false, true]);
    assert.equal(again.app.members().some(m => m.principalHex === homes[LAPTOP].app.id), false);
    t.diagnostic(`closed after ${last} requests: ${JSON.stringify(states(cut))}`);
  }
});

test('two devices remove the lost one at the same moment: each gives Home new secrets, and both see it finished', { timeout: 200_000 }, async t => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const onPhone = await openOn(world.add('privateaaaaa'), { account: OWNER, browser: PHONE }, { privateLog: true });
  const laptop = await openHome(world, LAPTOP), tablet = await openHome(world, TABLET);
  await phone.app.sync();
  await phone.app.confirmDevice(tablet.app.id);
  const onLaptop = await openOn(world.pages.get('privateaaaaa'), { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await until(async () => { await phone.app.sync(); await tablet.app.sync(); return tablet.app.topic('homeAccess') !== undefined && tablet.app.can('admit') && phone.app.members().some((/** @type {any} */ m) => m.principalHex === laptop.app.id); }, 'the devices to know each other');
  // The first to have made Home a new inbox key waits for the other's, so that their work overlaps
  /** @type {(() => void)[]} */
  const waiting = [];
  let together = 0;
  world.state.beforeInbox = () => new Promise(go => { waiting.push(() => go(undefined)); together = Math.max(together, waiting.length); if (waiting.length === 2) for (const next of waiting.splice(0)) next(); else setTimeout(() => { for (const next of waiting.splice(0)) next(); }, 3_000); });
  const lost = laptop.app.publicKeyHex;
  const views = await Promise.all([phone, tablet].map(d => d.methods['homeRemoval.start'](lost, 'Laptop')));
  t.diagnostic(`${together} of them made a new key before hearing of the other's`);
  await until(async () => { await phone.app.sync(); await tablet.app.sync(); return [phone, tablet].every(d => Object.keys(removalsOf(d)).length === 0); }, async () => (await phone.methods['homeRemoval.state']()).removals);
  assert.ok(views.some(v => v.done && states(v).privateaaaaa === 'done'));
  await onPhone.app.sync();
  assert.ok(!onPhone.app.members().some((/** @type {any} */ m) => m.principalHex === onLaptop.app.id));
  // Home acts on the page as before, from either device
  for (const device of [phone, tablet]) assert.ok(await device.methods['homePages.asks']('privateaaaaa'));
});

test('a page sealed to an inbox key that another device’s replaced at the same moment still opens', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  await openOn(world.add('privateaaaaa'), { account: OWNER, browser: PHONE }, { privateLog: true });
  const laptop = await openHome(world, LAPTOP);
  await openOn(world.pages.get('privateaaaaa'), { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await until(async () => { await phone.app.sync(); return phone.app.members().some((/** @type {any} */ m) => m.principalHex === laptop.app.id); }, 'the laptop on Home');
  // The page's keyring is known by its seal alone, and the key it is sealed to has been replaced since
  const inbox = () => /** @type {any} */ (phone.app.topic('homeAccess')).links[HOME_INBOX_ENTRY], entry = inbox();
  const write = async (/** @type {string} */ command, /** @type {object} */ input) => (await phone.app.write('homeAccess', command, { command, arguments: input })).materialized();
  await write('unlink', { logId: world.pages.get('privateaaaaa').logId });
  await write('link', { logId: HOME_INBOX_ENTRY, origin: entry.origin, pageId: entry.pageId, secret: 'ab'.repeat(32) });
  assert.deepEqual(inbox().earlier, [entry.secret]);
  const view = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Laptop');
  assert.deepEqual([view.done, states(view)], [true, { privateaaaaa: 'done' }]);
});

test('Home opens a page whose own device replaces its Home keyring in the same moment', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const page = await openOn(world.add('privateaaaaa'), { account: OWNER, browser: PHONE }, { privateLog: true });
  const seal = homeSealRoute(homePageRoutes(world.pages.get(HOME_ID).base, world.fromHome(PHONE)), 'privateaaaaa');
  await until(async () => await seal() !== null, 'the page to be linked');
  // Home has a new inbox key, so the page's own devices give the page a new Home keyring
  const secret = 'ef'.repeat(32), { publicKey: homeInbox } = await inboxKeyPair(secret);
  await (await phone.app.write('homeAccess', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin: 'https://homehomehome.test', pageId: 'home-inbox', secret } })).materialized();
  let replaced = 0;
  // Home knows which keyring to act as, and is about to open the page's log
  world.state.before = async (sub, id) => {
    if (id !== 'privateaaaaa' || sub === 'access' || sub === 'home-seal') return;
    world.state.before = null;
    replaced += 1;
    const before = (await seal())?.keyring;
    (await renewHomeKeyring(page.app, { homeInbox, seal }))?.fill(0);
    assert.notEqual((await seal())?.keyring, before);
    await page.app.revokeKeyring(/** @type {string} */ (before));
  };
  assert.deepEqual(await phone.methods['homePages.asks']('privateaaaaa'), []);
  assert.equal(replaced, 1);
});

test('the device being removed has no say in its removal, and a finished one does not come back', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const laptop = await openHome(world, LAPTOP), device = laptop.app.id;
  await until(async () => { await phone.app.sync(); await laptop.app.sync(); return laptop.app.topic('homeAccess') !== undefined && phone.app.members().some((/** @type {any} */ m) => m.principalHex === device); }, 'the laptop on Home');
  await phone.app.confirmDevice(device);
  await laptop.app.sync();
  /** What Home's program answers: null, or why it refused. */
  const write = async (/** @type {any} */ on, /** @type {string} */ command, /** @type {object} */ input) => (await (await on.app.write('homeAccess', command, { command, arguments: { device, ...input } })).materialized()).rejectionCode;
  const removals = () => removalsOf(phone);
  assert.equal(await write(phone, 'removal', { label: 'Laptop' }), null);
  // While the device still reads Home, a secret made for the time after it would be none
  assert.equal(await write(phone, 'removal-step', { visit: 'cd'.repeat(32) }), 'device_reads_home');
  await laptop.app.sync();
  for (const [command, input] of /** @type {const} */ ([['removal-step', { browser: TABLET }], ['removal-done', {}]])) assert.equal(await write(laptop, command, input), 'invalid_removal');
  await phone.app.sync();
  assert.deepEqual([removals()[device]?.browser, removals()[device]?.visit], [null, null]);
  assert.equal((await phone.methods['homeRemoval.continue'](device)).done, true);
  assert.equal(await write(phone, 'removal-step', { open: [] }), null);
  assert.deepEqual(removals(), {});
});

test('after a removal, the person’s other device and a new one open Home and a private page with everybody else offline', { timeout: 200_000 }, async () => {
  const world = account({ central: true }), id = 'privateaaaaa';
  world.add(HOME_ID); const page = world.add(id);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const mine = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  const laptop = await openHome(world, LAPTOP);
  await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await phone.app.sync(); await phone.app.sync();
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex);
  assert.deepEqual([removed.done, states(removed)], [true, { [id]: 'done' }]);
  await mine.app.sync(); await add(mine.app, 'after');
  // Everybody goes offline
  for (const app of opened.splice(0).reverse()) await app.close();

  const tablet = await openOn(page, { account: OWNER, browser: TABLET }, { privateLog: true });
  await page.handOut();
  await until(async () => { await tablet.app.sync(); return texts(tablet.app).includes('after'); }, 'the new device to read the page');
  await add(tablet.app, 'from the tablet');
  await tablet.app.close();
  const tabletHome = await openHome(world, TABLET);
  await world.pages.get(HOME_ID).handOut();
  await until(async () => { await tabletHome.app.sync(); return Object.keys(/** @type {{ links?: object } | null} */ (tabletHome.app.topic('homeAccess'))?.links ?? {}).length > 0; }, 'the new device to read Home');
  // Home manages the page from there, with the keyring the removal made
  assert.ok((await tabletHome.methods['homePages.invite'](id, { role: 'reader' })).fragment);
  await tabletHome.app.close();
  const back = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true }, mine.store);
  await until(async () => { await back.app.sync(); return texts(back.app).includes('from the tablet'); }, 'the phone to read the page alone');
});

test('a private page only the removed device had opened: the person’s other device gets every key through Home and writes', { timeout: 120_000 }, async () => {
  const world = account(), id = 'privateaaaaa';
  world.add(HOME_ID); const page = world.add(id);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const laptop = await openHome(world, LAPTOP);
  const theirs = await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await add(theirs.app, 'before');
  await until(() => page.seal.seal, 'the page to be linked to Home');
  await phone.app.sync(); await phone.app.sync();
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex);
  // Home removes the laptop from Home; `privateaaaaa` was created on the laptop so Home leaves it `made-here`
  assert.deepEqual([removed.home.state, states(removed)], ['done', { [id]: 'open: made-here' }]);
  for (const { app } of [laptop, theirs]) await app.close();

  const mine = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  await mine.app.sync();
  const { secret } = await phone.methods['homeLink.secret']({ logId: page.logId, origin: new URL(page.base).origin, pageId: id, seal: page.seal.seal });
  await mine.app.unlockWith(await homeKeyringIdentity(hexToBytes(secret), page.logId));
  await mine.app.sync();
  const groups = /** @type {any} */ (registersOf(mine.app)).groups;
  for (const [group, { currentEpoch }] of groups) assert.equal(mine.app.session.getGroupKey(group, currentEpoch)?.epoch, currentEpoch, 'the newest key');
  assert.equal(mine.app.status.awaitingKeys, false);
  await add(mine.app, 'after');
  assert.deepEqual(texts(mine.app), ['before', 'after']);
});
