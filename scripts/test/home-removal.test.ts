// Removing one of the person's own devices from Home and from every page of theirs
// (session/log-home-removal.ts): two devices of one account, several pages, a host that notes which
// browser holds which key, and pages that do not answer.
import { agreedTo } from '../../session/log-approval.ts';
import { approvesNewcomers } from '../../contract/page-rules.ts';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createBuiltinRuntime, createLogIdentity,
  connectLogService, createLogServiceHandler, decodeLogValue, encodeLogWire,
} from '@chronolog/peer-session/log-service';
import { agree, approvedFirst, bytesToHex, deviceSubjectOf, hexToBytes, membersOf, pageRoleOf, principalOfSubject, ruleStatement, type PrincipalId } from '@chronolog/peer-session';
import { HOME_INBOX_ENTRY, deviceNote, homeExtensions, homePageRoutes, inboxKeyPair } from '../../session/log-home.ts';
import { homeKeyringIdentity, homeSealRoute, openHomeSeal, renewHomeKeyring, retireHomeKeyrings } from '../../session/log-home-keyring.ts';
import { accountSubject, registersOf } from '../../session/log-grants.ts';
import { madeBy } from '../../session/log-made-by.ts';
import { describeAssertions } from '../../session/log-governance.ts';
import { homeProposer } from '../../session/log-home-relink.ts';
import { admissionExtensions } from '../../session/log-admission.ts';
import { openLogPage as openPage } from '../../session/log-page.ts';
import * as home from '../../docs/tutorial/templates/home/domain.ts';
import { homeSealSlot } from './helpers/home-seal.ts';
import { imports, topics } from './helpers/log-page-host.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

const OWNER = 'acct:owner', HOME_ID = 'homehomehome', builtins = createBuiltinRuntime();
const LAPTOP = 'a'.repeat(32), PHONE = 'b'.repeat(32), TABLET = 'd'.repeat(32);

interface Visitor {
  account: string;
  browser: string | null;
}

interface AccountPage {
  id: string;
  base: string;
  handOut: () => Promise<void>;
  as: (who: Visitor) => (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  access: () => Promise<Record<string, unknown>>;
  attest: (deviceHex: string, accountId: string) => ReturnType<LogService['issueJoinAttestation']>;
  handler: ReturnType<typeof createLogServiceHandler>;
  seal: ReturnType<typeof homeSealSlot>;
  service: LogService;
  browsers: Map<string, string>;
  note: (key: string, who: Visitor) => void;
  readonly logId: string | null;
}

interface AccountState {
  inbox: string | null;
  down: Set<string>;
  noted: (browser: string | null, page: string) => string | null;
  calls: number;
  asked: string[];
  closed: Set<string | null>;
  before: ((sub: string, page: string | null) => void | Promise<void>) | null;
  afterMark: (() => void) | null;
  beforeInbox: (() => Promise<unknown>) | null;
}

/** The account's host: Home and pages by id, the browsers it noted, and its answers to Home (server/src/log-service.ts, home-account-api.ts). */
function account({ central = false } = {}) {
  const pages = new Map<string, AccountPage>();
  const state: AccountState = {
    inbox: null, down: new Set(), noted: browser => browser, calls: 0, asked: [], closed: new Set(),
    before: null, afterMark: null, beforeInbox: null,
  };
  const add = (id: string): AccountPage => {
    const base = `https://${id}.test/`;
    const identity = createLogIdentity();
    const service = new LogService({ identity, origins: (origin: string) => origin.endsWith('.test'), store: new MemoryBytesStore() });
    const handler = createLogServiceHandler(fake({
      call: (method: string, args: readonly unknown[]) => Reflect.apply(Reflect.get(service, method), service, args),
    }), { prefix: '/_tendril/log' });
    const seal = homeSealSlot(), browsers = new Map<string, string>();
    // The key the host keeps for a page with central access (server/src/central-access.ts)
    const courier = createLogIdentity();
    const offer = central ? { keyring: courier.publicKeyHex, wrapKey: bytesToHex(courier.wrapPublicKey) } : null;
    let logId: string | null = null;
    const attest = (deviceHex: string, accountId: string) =>
      service.issueJoinAttestation(logId!, { deviceHex, accountId, issuedAtMs: Date.now() });
    const access = async (): Promise<Record<string, unknown>> => {
      if (logId === null) return { logId: null };
      const [regs, genesis] = [await service.authorityRegisters(logId), await service.heldGenesis(logId)];
      const keys = [...membersOf(genesis, regs)];
      const list = regs.sources?.get('home');
      return {
        logId, private: regs.groups.size > 0, approvesNewcomers: approvesNewcomers(regs),
        homeLinked: Boolean(seal.seal && keys.includes(principalOfSubject(deviceSubjectOf(seal.seal.keyring)))),
        homeSeal: seal.hint(),
        homeDelegation: list ? { sourceLogId: (list.record as { logId?: string } | undefined)?.logId ?? null, cutTimeMs: Math.max(0, ...Object.values(list.lost ?? {})) } : null,
        members: keys.map(publicKey => ({
          publicKey, role: pageRoleOf(genesis, regs, publicKey), accountId: regs.accounts.get(publicKey) ?? null,
          keyring: regs.keyringScopes.get(publicKey) ?? null,
          ...(browsers.has(publicKey) ? { browser: browsers.get(publicKey), notedAtMs: 1 } : {}),
        })),
      };
    };
    const note = (key: string, who: Visitor): void => {
      const pid = principalOfSubject(deviceSubjectOf(key));
      const browser = state.noted(who.browser, id);
      if (browser && !browsers.has(pid)) browsers.set(pid, browser);
    };
    const as = (who: Visitor) => async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const request = new Request(input instanceof URL ? input.href : input, init);
      const url = new URL(request.url), sub = url.pathname.replace('/_tendril/log/', '');
      if (state.down.has(id) || state.closed.has(who.browser)) throw TypeError('fetch failed');
      state.asked.push(`${id}/${sub}`);
      if (sub === 'page') {
        let genesisWire: string | undefined;
        if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost */ }
        return Response.json({
          logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex,
          finality: 'host', accountId: who.account, role: who.account === OWNER ? 'owner' : 'guest',
          ...(who.account === OWNER ? { homeInbox: id === HOME_ID ? null : state.inbox, homeSeal: seal.hint(), centralAccess: offer, agents: [] } : {}),
        });
      }
      if (sub === 'home-seal') return seal.respond(request);
      if (sub === 'attest') {
        const { deviceHex } = await request.json() as { deviceHex: string };
        note(deviceHex, who);
        return Response.json(attest(deviceHex, who.account));
      }
      if (sub.startsWith('home/')) {
        const homePage = pages.get(HOME_ID)!;
        return present(await homePage.handler(new Request(`${homePage.base}_tendril/log/${sub.slice(5)}${url.search}`, init)));
      }
      const response = present(await handler(await seal.request(request)));
      if (sub === 'openLog' && response.ok) {
        logId ??= (decodeLogValue(new Uint8Array(await response.clone().arrayBuffer())) as { result?: { logId?: string } }).result?.logId ?? null;
      }
      return response;
    };
    /** The host hands the page's keys to who has joined, with nobody else there. */
    const handOut = async (): Promise<void> => {
      const host = connectLogService(`${base}_tendril/log`, {
        fetch: (async (input: string | URL | Request, init?: RequestInit) => present(await handler(new Request(input, init)))) as typeof fetch,
        signals: false,
      });
      const session = await LogApplicationSession.open({ genesis: await service.heldGenesis(logId!), identity: courier, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
      try { await session.sync(); await session.sync(); } finally { await session.close(); }
    };
    const page: AccountPage = { id, base, handOut, as, access, attest, handler, seal, service, browsers, note, get logId() { return logId; } };
    pages.set(id, page);
    return page;
  };
  /** Home's own routes to the account and its pages, as the browser that has Home open. */
  const fromHome = (browser: string) => async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (state.closed.has(browser)) throw TypeError('fetch failed');
    state.calls += 1;
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const at = /^\/_tendril\/account\/t\/([a-z2-7]{12})\/log\/([a-zA-Z-]+)$/u.exec(url.pathname);
    if (url.pathname === '/_tendril/account/devices/sign-out') {
      const { device } = JSON.parse(String(init.body)) as { device: string };
      const of = pages.get(HOME_ID)!.browsers.get(principalOfSubject(deviceSubjectOf(device))) ?? null;
      if (of === browser) return Response.json({ error: { code: 'this_browser' } }, { status: 409 });
      return Response.json({ browser: of, pages: [...pages.keys()].map(id => ({ id, title: id, url: `https://${id}.test/` })), others: [] });
    }
    await state.before?.(at?.[2] ?? '', at?.[1] ?? null);
    if (state.closed.has(browser)) throw TypeError('fetch failed');
    if (!at) return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    const page = pages.get(at[1])!;
    if (state.down.has(at[1])) throw TypeError('fetch failed');
    if (at[2] === 'access') return Response.json(await page.access());
    if (at[2] === 'home-seal') return page.seal.respond(new Request(url, init));
    if (at[2] === 'hold-devices') return Response.json({ held: [], access: await page.access() });
    if (at[2] === 'attest') return Response.json(page.attest((JSON.parse(String(init.body)) as { deviceHex: string }).deviceHex, OWNER));
    const answer = present(await page.handler(new Request(`${page.base}_tendril/log/${at[2]}${url.search}`, init)));
    if (at[2] === 'submitAuthorityFact' || at[2] === 'submitEntry' || at[2] === 'selfAdmit') state.afterMark?.();
    return answer;
  };
  return { pages, state, add, fromHome };
}
type Account = ReturnType<typeof account>;

interface PageRemovalView {
  pageId: string;
  state: string;
  reason?: string;
  url?: string;
  invites?: number;
  unclear?: Array<{ publicKey: string }>;
}

const opened: Array<{ close(): Promise<unknown> }> = [];
/** Every session a test opened closes with it, whatever happened. */
afterEach(async () => { for (const app of opened.splice(0).reverse()) await app.close().catch(() => {}); });
const settlement = { quietMs: 3_000, intervalMs: 20 };

async function openOn(page: AccountPage, who: Visitor, options: Record<string, unknown> = {}, store = new MemoryBytesStore()) {
  const isHome = page.id === HOME_ID;
  const session = await openPage({
    base: page.base, store, builtins, settlement, syncIntervalMs: 50, fetch: page.as(who),
    ...(isHome ? { imports: home.imports, topics: home.topics, groups: home.groups, definition: home.definition } : { imports, topics }),
    ...options,
  } as Parameters<typeof openPage>[0]);
  opened.push(session.app);
  await session.background;
  page.note(session.app.publicKeyHex, who);
  return { ...session, store };
}

/** Home on one of the person's devices, with its methods. */
async function openHome(world: Account, browser: string, store = new MemoryBytesStore()) {
  const homePage = world.pages.get(HOME_ID)!;
  const device = await openOn(homePage, { account: OWNER, browser }, {}, store);
  await device.app.sync();
  const { methods, subscribe } = homeExtensions(device.app, {
    identity: device.identity, ready: device.background,
    notes: { list: deviceNote(store, 'home-list'), cameBack: deviceNote(store, 'came-back') },
    backup: fake(async () => ({})),
    pages: homePageRoutes(homePage.base, world.fromHome(browser)),
    inbox: async (input?: { wrapKeyHex: string }) => {
      if (input) { await world.state.beforeInbox?.(); world.state.inbox = input.wrapKeyHex; }
      return { wrapKeyHex: world.state.inbox };
    },
  });
  return { ...device, methods: methods as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, subscribe, store };
}

const until = async (held: () => unknown, what: string | (() => unknown) = 'the condition'): Promise<void> => {
  for (let i = 0; i < 300; i += 1) { if (await held()) return; await new Promise(done => setTimeout(done, 50)); }
  throw Error(`waited too long for ${typeof what === 'string' ? what : JSON.stringify(await what())}`);
};
const add = async (app: LogApplicationSession, text: string): Promise<void> => {
  const sent = await app.write('notes', 'add', { command: 'add', arguments: { text } });
  await sent.materialized();
  await app.sync();
};
const texts = (app: LogApplicationSession): string[] => ((app.topic('notes') ?? []) as Array<{ text: string }>).map(n => n.text);
/** The removals Home keeps, as this device has them. */
const removalsOf = (device: { app: LogApplicationSession }): Record<string, unknown> =>
  (device.app.topic('access') as { removals?: Record<string, unknown> } | undefined)?.removals ?? {};
/** The state each page has in a removal, by id. */
const states = (view: { pages: PageRemovalView[] }): Record<string, string> =>
  Object.fromEntries(view.pages.map(p => [p.pageId, p.reason ? `${p.state}: ${p.reason}` : p.state]));

test('a removed device is out of Home and every page: it writes and reads nothing new anywhere, not with the page secret it kept either', { timeout: 300_000 }, async t => {
  const world = account();
  world.add(HOME_ID);
  // Home is made on the phone, the pages too; the laptop joins them all
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const ids = ['privateaaaaa', 'privatebbbbb', 'publicaaaaaa'];
  const mine: Record<string, Awaited<ReturnType<typeof openOn>>> = {};
  const lost: Record<string, Awaited<ReturnType<typeof openOn>>> = {};
  for (const id of ids) mine[id] = await openOn(world.add(id), { account: OWNER, browser: PHONE }, { privateLog: !id.startsWith('public') });
  const laptop = await openHome(world, LAPTOP);
  for (const id of ids) {
    lost[id] = await openOn(world.pages.get(id)!, { account: OWNER, browser: LAPTOP }, { privateLog: !id.startsWith('public') });
    await add(mine[id].app, 'before');
    await until(async () => { await lost[id].app.sync(); return texts(lost[id].app).includes('before'); }, `the laptop to read ${id}`);
  }
  // What the laptop can keep: the secret of each page's Home keyring, opened with Home's inbox key
  await until(async () => { await laptop.app.sync(); return Object.keys((laptop.app.topic('access') as { links?: object } | null)?.links ?? {}).length > 0; }, 'the laptop to read Home’s directory');
  const inboxSeed = (laptop.app.topic('access') as { links: Record<string, { secret: string }> }).links[HOME_INBOX_ENTRY].secret;
  const oldKeyrings = ids.filter(id => world.pages.get(id)!.seal.seal).map(id => world.pages.get(id)!.seal.seal!);
  assert.equal(oldKeyrings.length, 2, 'both private pages are linked to Home');

  const signedBefore = await laptop.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'admin', target: 'page' }]).then(r => r.ok === true, () => false);

  // One page does not answer when the phone removes the laptop
  world.state.down.add('privatebbbbb');
  const first = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop') as { done: boolean; pages: PageRemovalView[] };
  assert.equal(first.done, false);
  assert.deepEqual(states(first), { privateaaaaa: 'done', privatebbbbb: 'open: unreachable', publicaaaaaa: 'done' });
  // Home closes; the next opening goes on with the page that is left
  await phone.app.close();
  world.state.down.clear();
  world.state.calls = 0;
  const again = await openHome(world, PHONE, phone.store);
  // By itself: nobody has to press anything
  await until(async () => ((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length === 0, 'Home to finish');
  t.diagnostic(`${world.state.calls} requests for Home and three pages, one of them not done before`);

  // Home's list takes nothing from it any more either
  const listed = async () => JSON.stringify(await again.methods['homeDelegation.status']());
  const list = await listed();
  assert.equal((await laptop.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:thief'), role: 'admin', target: 'page' }]).catch(() => ({ ok: false }))).ok, false);
  assert.equal(await listed(), list);
  t.diagnostic(`the laptop could sign Home’s list before: ${signedBefore}`);

  for (const id of ids) {
    const page = world.pages.get(id)!;
    const regs = await page.service.authorityRegisters(present(page.logId));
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
    const page = world.pages.get(id)!, pageLogId = present(page.logId), regs = await page.service.authorityRegisters(pageLogId);
    for (const { keyring } of oldKeyrings) assert.equal(regs.accounts.has(keyring as PrincipalId) && !regs.revoked.has(keyring as PrincipalId), false);
    assert.equal(oldKeyrings.some(seal => seal.keyring === page.seal.seal!.keyring), false, 'the page has a new Home keyring');
    await assert.rejects(openHomeSeal({ logId: pageLogId, seal: page.seal.seal!, inbox: old }));
  }
});

/** The page's log as the Home keyring of `secret` (which this wipes). */
async function asKeyring(page: ReturnType<ReturnType<typeof account>['add']>, secret: Uint8Array): Promise<LogApplicationSession> {
  const logId = present(page.logId), identity = await homeKeyringIdentity(secret, logId);
  secret.fill(0);
  const host = connectLogService(`${page.base}_tendril/log`, {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => present(await page.handler(new Request(input, init)))) as typeof fetch,
    signals: false,
  });
  const app = await LogApplicationSession.open({ genesis: await page.service.heldGenesis(logId), identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  opened.push(app);
  return app;
}

/** A person with Home and one page, made on `by`, and opened on both devices. */
async function twoDevices(by: string, options: Record<string, unknown> = {}) {
  const world = account(), other = by === PHONE ? LAPTOP : PHONE, id = 'pagepagepage';
  world.add(HOME_ID);
  world.add(id);
  const homes: Record<string, Awaited<ReturnType<typeof openHome>>> = { [by]: await openHome(world, by) };
  await homes[by].methods['homeInbox.ensure']();
  const page = world.pages.get(id)!;
  const devices: Record<string, Awaited<ReturnType<typeof openOn>>> = { [by]: await openOn(page, { account: OWNER, browser: by }, options) };
  homes[other] = await openHome(world, other);
  await homes[by].app.sync();
  await homes[by].app.confirmDevice(homes[other].app.id);
  devices[other] = await openOn(page, { account: OWNER, browser: other }, options);
  await devices[by].app.sync();
  await devices[by].app.confirmDevice(devices[other].app.id);
  await homes[by].app.sync();
  await homes[by].app.sync();
  await homes[other].app.sync();
  const onPage = async (browser: string) => !(await page.service.authorityRegisters(present(page.logId))).revoked.has(devices[browser].app.id);
  return { world, id, homes, devices, onPage, page };
}

test('Home and the page were both made on the lost laptop: the phone removes it from both', { timeout: 120_000 }, async t => {
  const { homes, devices, onPage, id } = await twoDevices(LAPTOP);
  await until(async () => { await homes[PHONE].app.sync(); return homes[PHONE].app.topic('access') !== undefined; }, 'the phone to read Home’s directory');
  // The laptop had Home open while the phone was there already
  await until(async () => { await homes[PHONE].methods['homeDelegation.publish'](); return homes[PHONE].methods['homeDelegation.failure']() === null; }, 'the phone to sign Home’s list');
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex) as { home: { state: string }; pages: PageRemovalView[] };
  t.diagnostic(JSON.stringify([removed.home, removed.pages]).slice(0, 600));
  // On Home the confirmed phone removes the laptop; on a page the laptop created, Chronolog 0.4 §2.15
  // requires a confirmed device of the owner on that page (not a keyring) to remove its creator device.
  assert.equal(removed.home.state, 'done');
  assert.deepEqual(states(removed), { [id]: 'open: made-here' });
  await devices[PHONE].app.removeDevice(devices[LAPTOP].app.id);
  const finished = await homes[PHONE].methods['homeRemoval.continue'](homes[LAPTOP].app.publicKeyHex) as { done: boolean; pages: PageRemovalView[] };
  assert.equal(finished.done, true);
  assert.deepEqual(states(finished), { [id]: 'done' });
  assert.equal(await onPage(LAPTOP), false);
  assert.equal(await onPage(PHONE), true);
});

test('the host names no browser, or a wrong one: nothing counts as removed that is still on the page, and the person says whose it is', { timeout: 120_000 }, async () => {
  const cases: Array<[string, (browser: string | null, page: string) => string | null]> = [
    ['none', () => null],
    ['the phone’s', (browser, page) => (page === HOME_ID ? browser : PHONE)],
  ];
  for (const [what, noted] of cases) {
    const world = account();
    world.state.noted = noted;
    world.add(HOME_ID);
    const page = world.add('pagepagepage');
    const phone = await openHome(world, PHONE);
    await phone.methods['homeInbox.ensure']();
    const mine = await openOn(page, { account: OWNER, browser: PHONE });
    const laptop = await openHome(world, LAPTOP);
    const lost = await openOn(page, { account: OWNER, browser: LAPTOP });
    await phone.app.sync();
    await phone.app.sync();
    const first = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex) as { done: boolean; pages: PageRemovalView[] };
    assert.equal(first.done, false, what);
    assert.deepEqual(states(first), { pagepagepage: 'open: unclear' }, what);
    assert.deepEqual((first.pages[0].unclear ?? []).map(e => e.publicKey).sort(), [mine.app.id, lost.app.id].sort(), what);
    const second = await phone.methods['homeRemoval.sort'](laptop.app.publicKeyHex, { mine: [mine.app.id], gone: [lost.app.id] }) as { done: boolean };
    assert.equal(second.done, true, what);
    const regs = await page.service.authorityRegisters(present(page.logId));
    assert.deepEqual([regs.revoked.has(lost.app.id), regs.revoked.has(mine.app.id)], [true, false], what);
  }
});

test('a page that approves every device is left to the person, with the way there', { timeout: 120_000 }, async () => {
  const { homes, onPage, id, devices } = await twoDevices(PHONE);
  await admissionExtensions(devices[PHONE].app, fake({})).methods['admission.paranoid']?.(true);
  await devices[PHONE].app.sync();
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex) as { done: boolean; pages: PageRemovalView[] };
  assert.equal(removed.done, false);
  assert.deepEqual(states(removed), { [id]: 'open: approves' });
  assert.equal(removed.pages[0].url, `https://${id}.test/`);
  await devices[PHONE].app.removeDevice(devices[LAPTOP].app.id);
  assert.equal(((await homes[PHONE].methods['homeRemoval.continue'](homes[LAPTOP].app.publicKeyHex)) as { done: boolean }).done, true, 'and is done once it was removed there');
  assert.equal(await onPage(PHONE), true);
});

test('Home closed while it was on a page for a moment: the next opening takes that key off the page', { timeout: 120_000 }, async () => {
  const world = account(), id = 'pagepagepage';
  world.add(HOME_ID);
  const page = world.add(id);
  const homes: Record<string, Awaited<ReturnType<typeof openHome>>> = { [PHONE]: await openHome(world, PHONE) };
  await homes[PHONE].methods['homeInbox.ensure']();
  const devices: Record<string, Awaited<ReturnType<typeof openOn>>> = { [PHONE]: await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: false }) };
  homes[LAPTOP] = await openHome(world, LAPTOP);
  await homes[PHONE].app.sync();
  await homes[PHONE].app.confirmDevice(homes[LAPTOP].app.id);
  devices[LAPTOP] = await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: false });
  await homes[PHONE].app.sync();
  await homes[PHONE].app.sync();
  const onPage = async (browser: string) => !(await page.service.authorityRegisters(present(page.logId))).revoked.has(devices[browser].app.id);
  world.state.afterMark = () => { world.state.down.add(page.id); };
  const first = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex) as { done: boolean };
  assert.equal(first.done, false);
  const guests = async () => {
    const regs = await page.service.authorityRegisters(present(page.logId));
    return [...regs.settledJoins.keys()].filter(key => !regs.revoked.has(key) && ![PHONE, LAPTOP].some(b => devices[b].app.id === key));
  };
  assert.equal((await guests()).length, 1, 'the key is still there');
  await homes[PHONE].app.close();
  world.state.afterMark = null;
  world.state.down.clear();
  const again = await openHome(world, PHONE, homes[PHONE].store);
  await until(async () => ((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length === 0, 'Home to finish');
  assert.deepEqual(await guests(), []);
  assert.deepEqual([await onPage(LAPTOP), await onPage(PHONE)], [false, true]);
});

test('what a device made is read on a private page from a device that started at a checkpoint', { timeout: 120_000 }, async () => {
  const { page, devices } = await twoDevices(PHONE, { privateLog: true });
  const laptop = devices[LAPTOP].app, phone = devices[PHONE].app;
  const theirs = admissionExtensions(laptop, fake({})).methods as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await theirs['admission.invite']({ role: 'writer' });
  await phone.sync();
  await until(async () => { await phone.sync(); return (await phone.publishCheckpoint()).some(c => c.domain === 'authority'); }, 'a checkpoint of the authority');
  const fresh = (await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true })).app;
  await fresh.sync();
  assert.notEqual(present(fresh.session.authority).base, null, 'it started at the checkpoint');
  assert.deepEqual((await madeBy(fresh, [laptop.publicKeyHex])).invites.map(i => i.role), ['writer']);
});

test('taking a recovery code back names what it let in and what it gave to others, which stays until taken back too', { timeout: 120_000 }, async () => {
  const { homes, devices } = await twoDevices(PHONE);
  const { app } = devices[PHONE];
  const admission = admissionExtensions(app, fake({})).methods as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await devices[LAPTOP].app.sync();
  const theirs = admissionExtensions(devices[LAPTOP].app, fake({})).methods as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await theirs['admission.invite']({ role: 'writer' });
  assert.equal((await devices[LAPTOP].app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:eve'), role: 'writer', target: 'page' }])).ok, true);
  await app.sync();
  // The same reading serves a device: here the laptop made both
  const made = await madeBy(app, [devices[LAPTOP].app.publicKeyHex]);
  assert.deepEqual([made.invites.map(i => i.role), made.grants.map(g => [g.accountId, g.role])], [['writer'], [['acct:eve', 'writer']]]);
  assert.deepEqual((await madeBy(app, [app.publicKeyHex])).grants, []);
  await admission['admission.takeBack'](made);
  assert.deepEqual(await madeBy(app, [devices[LAPTOP].app.publicKeyHex]), { invites: [], grants: [], keyrings: [] });
  assert.equal([...present(registersOf(app)).grants.values()].some((g) => g.subject === 'acct:eve'), false);
  // Removing the laptop takes the invitations it made along
  await theirs['admission.invite']({ role: 'reader' });
  const removed = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex) as { done: boolean; pages: PageRemovalView[] };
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
  const told: Array<string | null> = [];
  phone.subscribe(message => {
    const m = message as { topic: string; failure?: { code?: string } | null };
    told.push(m.topic === 'homeList' ? m.failure?.code ?? null : m.topic);
  });
  await phone.methods['homeDelegation.publish']();
  assert.equal((phone.methods['homeDelegation.failure']() as unknown as { code: string }).code, 'VIEW_SIGNER_REQUIRED');
  await phone.methods['homeRecovery.open'](seed);
  assert.equal(phone.methods['homeDelegation.failure'](), null);
  assert.deepEqual(told, ['VIEW_SIGNER_REQUIRED', null, 'homeCameBack']);
  assert.equal(((await phone.methods['homeRemoval.state']()) as { cameBack: boolean }).cameBack, true);
});

test('the only device is lost: a new one alone comes back with the recovery code and removes it from Home and the pages', { timeout: 120_000 }, async () => {
  const world = account(), ids = ['privateaaaaa', 'publicaaaaaa'], seed = 'c'.repeat(64);
  world.add(HOME_ID);
  const laptop = await openHome(world, LAPTOP);
  await laptop.methods['homeInbox.ensure']();
  for (const id of ids) await (await openOn(world.add(id), { account: OWNER, browser: LAPTOP }, { privateLog: id.startsWith('private') })).app.close();
  await laptop.methods['homeRecovery.enable'](seed);
  await laptop.methods['homeDelegation.publish']();
  await until(async () => { await laptop.app.sync(); return laptop.app.topic('access') !== undefined; }, 'Home’s directory');
  world.state.closed.add(LAPTOP);
  await laptop.app.close();

  const phone = await openHome(world, PHONE);
  await phone.methods['homeRecovery.open'](seed);
  await until(async () => { await phone.app.sync(); return phone.app.topic('access') !== undefined; }, 'the phone to read Home’s directory');
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex) as { home: { state: string }; pages: PageRemovalView[] };
  // The phone is confirmed on Home via the recovery code so Home removes the lost laptop; pages the
  // lost laptop created stay `made-here` under Chronolog 0.4 §2.15 until removed on the page itself.
  assert.deepEqual([removed.home, states(removed)], [{ state: 'done' }, Object.fromEntries(ids.map(id => [id, 'open: made-here']))]);
  assert.equal(phone.app.members().some(m => m.principalHex === laptop.app.id), false);
});

/** Home with one private page and one code, on the laptop; both devices read Home's directory. */
async function twoWithCode(seed: string, creator = PHONE) {
  const world = account();
  world.add(HOME_ID);
  const laptop = await openHome(world, LAPTOP);
  await laptop.methods['homeInbox.ensure']();
  await laptop.methods['homeRecovery.enable'](seed);
  await laptop.methods['homeDelegation.publish']();
  const phone = await openHome(world, PHONE);
  await laptop.app.sync();
  await laptop.app.confirmDevice(phone.app.id);
  await until(async () => { await laptop.app.sync(); await phone.app.sync(); return phone.app.topic('access') !== undefined; }, 'the phone to read Home’s directory');
  const firstBrowser = creator, secondBrowser = creator === PHONE ? LAPTOP : PHONE;
  const page = await openOn(world.add('privateaaaaa'), { account: OWNER, browser: firstBrowser }, { privateLog: true });
  await add(page.app, 'before');
  await openOn(world.pages.get('privateaaaaa')!, { account: OWNER, browser: secondBrowser }, { privateLog: true });
  await laptop.methods['homeDelegation.publish']();
  await phone.app.sync();
  return { world, laptop, phone, page };
}
/** What a new browser with this code gets of Home with everybody else offline: null when the code opens nothing. */
async function backWith(world: Account, seed: string) {
  world.state.closed.add(LAPTOP).add(PHONE);
  try {
    const tablet = await openHome(world, TABLET);
    const opens = await tablet.methods['homeRecovery.open'](seed).then(() => true, () => false);
    if (!opens) return null;
    await until(async () => { await tablet.app.sync(); return tablet.app.topic('access') !== undefined; }, 'the tablet to read Home’s directory');
    return tablet;
  } finally { world.state.closed.clear(); }
}

test('“somebody else could have it”: the old code goes before Home’s new secrets, the next one opens Home alone', { timeout: 200_000 }, async () => {
  const [old, next] = ['c'.repeat(64), 'e'.repeat(64)], { world, laptop, phone } = await twoWithCode(old);
  const code = phone.app.keyrings({ scope: 'recovery' })[0].principalHex, inbox = world.state.inbox;
  const holds = () => phone.app.members().some(m => m.principalHex === code);
  /** Whether the code was still in Home at each new inbox key. */
  const at: boolean[] = [];
  let held = inbox;
  Object.defineProperty(world.state, 'inbox', {
    configurable: true,
    get: () => held,
    set: (value: string | null) => { if (value !== held) at.push(holds()); held = value; },
  });
  assert.equal(((await phone.methods['homeRemoval.code']()) as { code: boolean }).code, true);
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop', { dropCode: true }) as { done: boolean; home: { state: string } };
  assert.deepEqual([removed.done, removed.home.state], [true, 'done']);
  assert.deepEqual(at, [false], 'one new inbox key, made once the code was gone');
  assert.equal(((await phone.methods['homeRemoval.code']()) as { code: boolean }).code, false);
  // Whoever has the old code is nobody in Home, before there is a new one and after
  assert.equal(await backWith(world, old), null);
  await phone.methods['homeRecovery.enable'](next);
  assert.equal(await backWith(world, old), null);
  // The sole holder of the keys, with the one device left off, gets back in with the new code, and into the page
  const tablet = await backWith(world, next);
  assert.ok(tablet, 'the new code opens Home');
  world.state.closed.add(PHONE).add(LAPTOP);
  assert.ok(((await tablet.methods['homePages.invite']('privateaaaaa', { role: 'writer' })) as { fragment?: string }).fragment, 'and acts on the page with its present keyring');
});

test('“no, only I have them” leaves the code as it is, and it opens Home after the removal', { timeout: 120_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed);
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex) as { done: boolean };
  assert.equal(removed.done, true);
  assert.ok(await backWith(world, seed));
});

test('a stranger who came in with the code leaves with it, one’s own device that did stays', { timeout: 200_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed, LAPTOP);
  // A Home that approves every device: signing in lets nobody in, the code does
  assert.equal((await laptop.app.session.submitAuthority([ruleStatement(approvedFirst('every'))])).ok, true);
  const [mine, theirs] = [await openHome(world, TABLET), await openHome(world, 'e'.repeat(32))];
  for (const device of [mine, theirs]) await device.methods['homeRecovery.open'](seed);
  await until(async () => { await laptop.app.sync(); return ((await laptop.methods['homeRemoval.code']()) as { through: unknown[] }).through.length === 2; }, 'both to be told of');
  await laptop.methods['homeRemoval.start'](phone.app.publicKeyHex, 'Old phone', { dropCode: true, notMine: [theirs.app.publicKeyHex] });
  await until(async () => ((await laptop.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length === 0, () => laptop.methods['homeRemoval.state']());
  const there = laptop.app.members().map(m => m.principalHex);
  assert.deepEqual([phone, theirs, mine, laptop].map(d => there.includes(d.app.id)), [false, false, true, true]);
});

test('where several people approve, taking back one’s own compromised code still completes at once and rotates Home’s secrets', { timeout: 120_000 }, async () => {
  const seed = 'c'.repeat(64), { world, laptop, phone } = await twoWithCode(seed), inbox = world.state.inbox;
  const partner = createLogIdentity();
  assert.equal((await phone.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:partner'), role: 'owner', target: 'page' }])).ok, true);
  const other = await openOn(world.pages.get(HOME_ID)!, { account: 'acct:partner', browser: null }, { identity: partner });
  await until(async () => { await phone.app.sync(); return phone.app.members().some(m => m.accountId === 'acct:partner'); }, 'the partner in Home');
  await phone.app.confirmDevice(other.app.id);
  await phone.app.rule(agreeOnAccess());
  await phone.app.sync();
  // Under Chronolog 0.4 (AUTHORITY_MODEL §3), revoking one's own recovery keyring and own device
  // requires no quorum capability, so a compromised code is stopped immediately and Home rotates secrets.
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop', { dropCode: true }) as { done: boolean; home: { state: string } };
  assert.deepEqual([removed.done, removed.home.state, world.state.inbox === inbox], [true, 'done', false]);
  assert.equal(await backWith(world, seed), null);
});

/** Two people agree on who owns and administers the page, and on a new keyring for one's own unless `renew`. */
const agreeOnAccess = ({ renew = false } = {}) => ({ at: '/', may: ['anchor', 'govern', ...(renew ? [] : ['renew'])], ways: [agree({ of: ['has:govern'], need: 2 })] });

/**
 * Home and one private page where the owner and a partner have to agree on who governs (`need: 2`), with a page
 * device for the phone and two for the laptop, none of which the host names a browser for.
 */
async function quorumPage(more: string[] = [], { named = false, renew = false } = {}) {
  const world = account();
  if (!named) world.state.noted = () => null;
  world.add(HOME_ID);
  const page = world.add('pagepagepage');
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const mine = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  const laptop = await openHome(world, LAPTOP);
  const lost = [];
  for (const browser of named ? [LAPTOP] : [LAPTOP, `${LAPTOP}-2`]) lost.push(await openOn(page, { account: OWNER, browser }, { privateLog: true }));
  const others: Array<{ home: Awaited<ReturnType<typeof openHome>>; page: Awaited<ReturnType<typeof openOn>> }> = [];
  for (const browser of more) others.push({ home: await openHome(world, browser), page: await openOn(page, { account: OWNER, browser }, { privateLog: true }) });
  await phone.app.sync();
  await mine.app.sync();
  assert.equal((await mine.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:partner'), role: 'owner', target: 'page' }])).ok, true);
  const partner = await openOn(page, { account: 'acct:partner', browser: null }, { identity: createLogIdentity(), privateLog: true });
  await until(async () => { await mine.app.sync(); return mine.app.members().some(m => m.accountId === 'acct:partner'); }, 'the partner on the page');
  await mine.app.confirmDevice(partner.app.id);
  await mine.app.rule(agreeOnAccess({ renew }));
  await add(mine.app, 'before');
  await phone.app.sync();
  const logId = present(page.logId);
  const directory = () => phone.app.topic('access') as { links?: Record<string, { secret: string }>; proposed?: Record<string, { secret: string }> };
  await until(async () => { await phone.app.sync(); return directory()?.links?.[HOME_INBOX_ENTRY] !== undefined; }, 'Home’s directory');
  const inbox = await inboxKeyPair(present(directory().links)[HOME_INBOX_ENTRY].secret);
  const seal = present(page.seal.seal);
  /** The secret of the page's Home keyring as the laptop could have read it. */
  const oldSecret = await openHomeSeal({ logId, seal, inbox });
  const registers = () => page.service.authorityRegisters(logId);
  const asked = async () => { await partner.app.sync(); return partner.app.proposals(); };
  const remove = async (device: string, gone: string[], mineToo: string[] = []) => {
    await phone.methods['homeRemoval.start'](device);
    return await phone.methods['homeRemoval.sort'](device, { mine: [mine.app.id, ...mineToo], gone }) as { done: boolean; home: { state: string }; pages: PageRemovalView[] };
  };
  return { world, page, phone, laptop, mine, lost, others, partner, logId, oldKeyring: seal.keyring, oldSecret, directory, registers, asked, remove };
}
const revoked = (regs: { revoked: ReadonlyMap<PrincipalId, unknown> }, key: string): boolean => regs.revoked.has(principalOfSubject(deviceSubjectOf(key)));
/** The keys of the owner's own devices on a page. */
const ownerDevices = (regs: Awaited<ReturnType<LogService['authorityRegisters']>>): string[] =>
  [...regs.accounts].flatMap(([key, owner]) => (owner === OWNER && !regs.revoked.has(key) && !regs.keyringScopes.has(key) ? [key] : [])).sort();

test('where several people approve, the old Home key goes at once and Home manages the page again once they approve the new one', { timeout: 120_000 }, async () => {
  const { world, page, phone, laptop, mine, lost, partner, logId, oldKeyring, oldSecret, directory, registers, asked, remove } = await quorumPage();
  const first = await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  assert.deepEqual([first.done, first.home.state, states(first)], [false, 'done', { pagepagepage: 'open: relink' }]);

  // Removing one's own devices needs nobody: every one named is out, and so is the keyring the laptop could read
  let regs = await registers();
  assert.deepEqual([...lost.map(d => revoked(regs, d.app.id)), revoked(regs, oldKeyring), revoked(regs, mine.app.id)], [true, true, true, false]);
  const old = await asKeyring(page, oldSecret);
  await old.sync().catch(() => {});
  assert.equal(await old.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:thief'), role: 'writer', target: 'page' }]).then(r => r.ok === true, () => false), false, 'the old key acts no more');
  assert.equal([...(await registers()).grants.values()].some(g => g.subject === 'acct:thief'), false);

  // One proposal, whose secret Home keeps, and whose yes of the owner counts already
  const proposals = await asked();
  assert.deepEqual(proposals.map(p => [agreedTo(p), describeAssertions(p.assertions)]), [[1, ['Let a new Home key manage this page as owner']]]);
  const waiting = present(present(directory().proposed)[logId]).secret;
  const seal = present(page.seal.seal);
  assert.notEqual(seal.keyring, oldKeyring);

  // Trying again, and a device of the page opening, put nothing new to anybody
  const again = await phone.methods['homeRemoval.continue'](laptop.app.publicKeyHex) as { pages: PageRemovalView[] };
  assert.deepEqual(states(again), { pagepagepage: 'open: relink' });
  await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true }, mine.store);
  assert.deepEqual([(await asked()).map(p => p.proposalId), present(page.seal.seal).keyring, present(directory().proposed)[logId].secret], [proposals.map(p => p.proposalId), seal.keyring, waiting]);
  // Home says what it waits for, and manages the page meanwhile as the device it proposed by
  const access = await phone.methods['homePages.access'](page.id) as { managedByHome: boolean; awaitsApproval: boolean };
  assert.deepEqual([access.managedByHome, access.awaitsApproval], [true, true]);
  assert.ok(((await phone.methods['homePages.invite'](page.id, { role: 'writer' })) as { fragment?: string }).fragment, 'it acts before the new key has its rights');

  assert.equal((await partner.app.voice(proposals[0].proposalId, 'yes')).applied, true);
  // The next opening of Home sees it by itself
  await phone.app.close();
  const reopened = await openHome(world, PHONE, phone.store);
  await until(async () => ((await reopened.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length === 0, () => reopened.methods['homeRemoval.state']());
  regs = await registers();
  assert.deepEqual(ownerDevices(regs), [mine.app.id], 'the device Home proposed by has left');
  assert.deepEqual([...regs.keyringScopes].filter(([key, scope]) => scope === 'home' && !regs.revoked.has(key)).map(([key]) => key), [principalOfSubject(deviceSubjectOf(seal.keyring))]);
  const managed = await reopened.methods['homePages.access'](page.id) as { managedByHome: boolean; awaitsApproval: boolean };
  assert.deepEqual([managed.managedByHome, managed.awaitsApproval], [true, false]);
  assert.ok(((await reopened.methods['homePages.invite'](page.id, { role: 'writer' })) as { fragment?: string }).fragment, 'and acts on the page as the new keyring');
});

test('where several people approve, a new Home key they do not confirm is reported as turned down and asked again only at Try again', { timeout: 120_000 }, async () => {
  const { world, page, phone, laptop, mine, lost, partner, logId, directory, asked, remove } = await quorumPage();
  await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  const [first] = await asked();
  const kept = present(directory().proposed)[logId].secret;
  await mine.app.sync();
  await mine.app.withdrawProposal(first.proposalId);
  await until(async () => (await asked()).length === 0, 'the proposal is gone');
  // The next opening of Home sees it, and puts nothing to anybody by itself
  await phone.app.close();
  const reopened = await openHome(world, PHONE, phone.store);
  const removal = async () => ((await reopened.methods['homeRemoval.state']()) as { removals: Array<{ running: boolean; pages: PageRemovalView[] }> }).removals[0];
  const reason = async () => (await removal())?.pages.map(p => p.reason);
  // Home has written what it found once the run is over
  await until(async () => { const now = await removal(); return now?.running === false && now.pages[0]?.reason === 'turned-down'; }, () => reopened.methods['homeRemoval.state']());
  assert.deepEqual(await asked(), []);
  const access = await reopened.methods['homePages.access'](page.id) as { managedByHome: boolean; awaitsApproval: boolean; approvalDeclined: boolean };
  assert.deepEqual([access.managedByHome, access.awaitsApproval, access.approvalDeclined], [true, true, true]);
  assert.ok(((await reopened.methods['homePages.invite'](page.id, { role: 'writer' })) as { fragment?: string }).fragment);
  // Try again asks once more, for the same key
  await reopened.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
  const [second, ...more] = await asked();
  const now = () => (reopened.app.topic('access') as { proposed?: Record<string, { secret: string }> }).proposed?.[logId]?.secret;
  assert.deepEqual([second && second.proposalId !== first.proposalId, more.length, now(), await reason()], [true, 0, kept, ['relink']]);
  assert.equal((await partner.app.voice(second.proposalId, 'yes')).applied, true);
  await reopened.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
  assert.deepEqual(((await reopened.methods['homeRemoval.state']()) as { removals: unknown[] }).removals, []);
});

test('where several people approve, Try again pressed while Home goes on by itself still asks them once more', { timeout: 120_000 }, async () => {
  const { world, phone, laptop, mine, lost, asked, remove } = await quorumPage();
  await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  const [first] = await asked();
  await mine.app.sync();
  await mine.app.withdrawProposal(first.proposalId);
  await until(async () => (await asked()).length === 0, 'the proposal is gone');
  await phone.app.close();
  // Hold Home's own run at its first step on the page
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  world.state.before = async (method, id) => {
    if (id !== 'pagepagepage' || method !== 'hold-devices') return;
    world.state.before = null;
    held.resolve();
    await release.promise;
  };
  const reopened = await openHome(world, PHONE, phone.store);
  await held.promise;
  const pressed = reopened.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
  release.resolve();
  await pressed;
  const [second, ...more] = await asked();
  assert.deepEqual([second !== undefined && second.proposalId !== first.proposalId, more.length], [true, 0]);
});

test('where several people approve, another removal while the new Home key waits puts another one to them', { timeout: 120_000 }, async () => {
  const { page, phone, laptop, mine, lost, others: [tablet], partner, logId, directory, registers, asked, remove } = await quorumPage([TABLET]);
  assert.deepEqual(states(await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id), [tablet.page.app.id])), { pagepagepage: 'open: relink' });
  const [before] = await asked();
  const kept = present(directory().proposed)[logId].secret, proposer = homeProposer(kept, logId).publicKeyHex;
  // The tablet could read the waiting key in Home: it, and the device that proposed by it, are worth nothing after
  await remove(tablet.home.app.publicKeyHex, [tablet.page.app.id]);
  const regs = await registers();
  assert.deepEqual([revoked(regs, tablet.page.app.id), revoked(regs, proposer)], [true, true]);
  const after = await asked();
  // Seen once to hold the old proposal as well: say which stayed, should it happen again
  assert.equal(after.length, 1, JSON.stringify({ before: before.proposalId, proposer, after: after.map(p => [p.proposalId, p.proposer, p.proposedAtMs]) }));
  assert.notEqual(after[0].proposalId, before.proposalId);
  assert.notEqual(present(directory().proposed)[logId].secret, kept);
  assert.equal((await partner.app.voice(after[0].proposalId, 'yes')).applied, true);
  for (const device of [laptop, tablet.home]) {
    const removal = ((await phone.methods['homeRemoval.state']()) as { removals: Array<{ device: string }> }).removals.find(r => r.device === device.app.id);
    if (removal) await phone.methods['homeRemoval.continue'](device.app.publicKeyHex);
  }
  assert.deepEqual(((await phone.methods['homeRemoval.state']()) as { removals: unknown[] }).removals, []);
  assert.equal(((await phone.methods['homePages.access'](page.id)) as { managedByHome: boolean }).managedByHome, true);
  assert.deepEqual(ownerDevices(await registers()), [mine.app.id]);
});

test('where several people approve, Home closed at any moment finishes with one proposal, and no key of its own left over', { timeout: 300_000 }, async t => {
  // How many requests on the page still arrive, until the whole removal does
  for (let last = 0; ; last += 3) {
    const { world, page, phone, laptop, mine, lost, partner, logId, oldKeyring, registers, asked } = await quorumPage([], { named: true });
    let seen = 0;
    world.state.before = (_sub, at) => { if (at === page.id && (seen += 1) > last) world.state.closed.add(PHONE); };
    await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop');
    const cut = world.state.closed.has(PHONE);
    await phone.app.close();
    world.state.before = null;
    world.state.closed.clear();
    const again = await openHome(world, PHONE, phone.store);
    if (((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length) await again.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
    const [proposal, ...more] = await asked();
    assert.deepEqual([proposal && agreedTo(proposal), more.length], [1, 0], `closed after ${last} requests`);
    assert.equal((await partner.app.voice(proposal.proposalId, 'yes')).applied, true);
    await again.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
    assert.deepEqual(((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals, [], `closed after ${last} requests`);
    const regs = await registers();
    assert.deepEqual([revoked(regs, lost[0].app.id), revoked(regs, oldKeyring), ownerDevices(regs)], [true, true, [mine.app.id]], `closed after ${last} requests`);
    assert.equal((again.app.topic('access') as { proposed?: object }).proposed?.[logId as never], undefined);
    assert.equal(((await again.methods['homePages.access'](page.id)) as { managedByHome: boolean }).managedByHome, true);
    if (!cut) { t.diagnostic(`the whole removal takes at most ${last} requests on the page`); break; }
    for (const session of opened.splice(0).reverse()) await session.close().catch(() => {});
  }
});

/** The page's Home keyrings by its log. */
const homeKeysOn = (regs: Awaited<ReturnType<LogService['authorityRegisters']>>): string[] =>
  [...regs.keyringScopes].flatMap(([key, scope]) => (scope === 'home' && !regs.revoked.has(key) ? [key] : []));

test('where the page lets each person replace their own key, Home’s goes in one step and waits for nobody', { timeout: 120_000 }, async () => {
  const { page, phone, laptop, mine, lost, logId, oldKeyring, directory, registers, asked, remove } = await quorumPage([], { renew: true });
  const first = await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  assert.deepEqual([first.done, first.home.state, states(first)], [true, 'done', { pagepagepage: 'done' }]);
  assert.deepEqual(await asked(), []);
  const regs = await registers(), seal = present(page.seal.seal);
  assert.deepEqual([revoked(regs, oldKeyring), homeKeysOn(regs)], [true, [principalOfSubject(deviceSubjectOf(seal.keyring))]]);
  // The devices and the old key are all that went: Home made no device to propose by
  assert.deepEqual([regs.revoked.size, ownerDevices(regs)], [lost.length + 1, [mine.app.id]]);
  assert.equal(directory().proposed?.[logId], undefined);
  assert.ok(((await phone.methods['homePages.invite'](page.id, { role: 'writer' })) as { fragment?: string }).fragment, 'and Home acts on the page as the new keyring');
});

test('where each replaces their own key, Home closed at any moment finishes with nobody asked and no key of its own left over', { timeout: 300_000 }, async t => {
  for (let last = 0; ; last += 3) {
    const { world, page, phone, laptop, mine, lost, logId, oldKeyring, registers, asked } = await quorumPage([], { named: true, renew: true });
    let seen = 0;
    world.state.before = (_sub, at) => { if (at === page.id && (seen += 1) > last) world.state.closed.add(PHONE); };
    await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Old laptop');
    const cut = world.state.closed.has(PHONE);
    await phone.app.close();
    world.state.before = null;
    world.state.closed.clear();
    const again = await openHome(world, PHONE, phone.store);
    if (((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length) await again.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
    assert.deepEqual(await asked(), [], `closed after ${last} requests`);
    assert.deepEqual(((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals, [], `closed after ${last} requests`);
    const regs = await registers();
    assert.deepEqual([revoked(regs, lost[0].app.id), revoked(regs, oldKeyring), homeKeysOn(regs).length, ownerDevices(regs)], [true, true, 1, [mine.app.id]], `closed after ${last} requests`);
    assert.equal((again.app.topic('access') as { proposed?: Record<string, unknown> }).proposed?.[logId], undefined);
    assert.equal(((await again.methods['homePages.access'](page.id)) as { managedByHome: boolean }).managedByHome, true);
    if (!cut) { t.diagnostic(`the whole removal takes at most ${last} requests on the page`); break; }
    for (const session of opened.splice(0).reverse()) await session.close().catch(() => {});
  }
});

test('a device of the page gives it a new Home key by itself only where the page says so', { timeout: 200_000 }, async () => {
  for (const renew of [true, false]) {
    const { world, page, phone, mine, oldKeyring, registers, asked } = await quorumPage([], { renew });
    // Home has a new inbox key
    const secret = 'ef'.repeat(32), { publicKey } = await inboxKeyPair(secret);
    await (await phone.app.write('access', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin: 'https://homehomehome.test', pageId: 'home-inbox', secret } })).materialized();
    world.state.inbox = publicKey;
    await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true }, mine.store);
    if (renew) await until(async () => revoked(await registers(), oldKeyring), 'the page device to replace the key');
    const regs = await registers(), seal = present(page.seal.seal);
    assert.deepEqual([revoked(regs, oldKeyring), seal.keyring === oldKeyring, homeKeysOn(regs)], [renew, !renew, [principalOfSubject(deviceSubjectOf(seal.keyring))]], `renew: ${renew}`);
    assert.deepEqual(await asked(), []);
    for (const session of opened.splice(0).reverse()) await session.close().catch(() => {});
  }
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
  const regs = await world.pages.get(HOME_ID)!.service.authorityRegisters(phone.app.logId);
  assert.equal([...regs.grants.values()].some(g => g.subject === accountSubject('acct:friend') && g.role === 'writer'), true);
});

test('closed at any moment of a removal, Home finishes it when it opens again, and until then counts no page that still has the device', { timeout: 300_000 }, async t => {
  // How many requests on the page still arrive: with none, the laptop is not out of Home yet either
  for (const last of [0, 1, 5, 9, 13, 16]) {
    const { world, id, homes, onPage } = await twoDevices(PHONE, { privateLog: true });
    let seen = 0;
    world.state.before = (_sub, page) => { if (page === id && (seen += 1) > last) world.state.closed.add(PHONE); };
    const cut = await homes[PHONE].methods['homeRemoval.start'](homes[LAPTOP].app.publicKeyHex, 'Old laptop') as { done: boolean; pages: PageRemovalView[] };
    assert.equal(world.state.closed.has(PHONE), true, `request ${last + 1} comes`);
    const claimed = cut.done || cut.pages.some(p => p.pageId === id && p.state === 'done');
    if (claimed) assert.equal(await onPage(LAPTOP), false, `after ${last} requests: nothing is said to be done that is not`);
    await homes[PHONE].app.close();
    world.state.before = null;
    world.state.closed.clear();
    const again = await openHome(world, PHONE, homes[PHONE].store);
    await until(async () => ((await again.methods['homeRemoval.state']()) as { removals: unknown[] }).removals.length === 0, `Home to finish after ${last} requests`);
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
  const onLaptop = await openOn(world.pages.get('privateaaaaa')!, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await until(async () => {
    await phone.app.sync();
    await tablet.app.sync();
    return tablet.app.topic('access') !== undefined && tablet.app.can('admit') && phone.app.members().some(m => m.principalHex === laptop.app.id);
  }, 'the devices to know each other');
  // The first to have made Home a new inbox key waits for the other's, so that their work overlaps
  const waiting: Array<() => void> = [];
  let together = 0;
  world.state.beforeInbox = () => new Promise<void>(go => {
    waiting.push(() => go());
    together = Math.max(together, waiting.length);
    if (waiting.length === 2) for (const next of waiting.splice(0)) next();
    else setTimeout(() => { for (const next of waiting.splice(0)) next(); }, 3_000);
  });
  const lost = laptop.app.publicKeyHex;
  const views = await Promise.all([phone, tablet].map(d => d.methods['homeRemoval.start'](lost, 'Laptop'))) as Array<{ done: boolean; pages: PageRemovalView[] }>;
  t.diagnostic(`${together} of them made a new key before hearing of the other's`);
  await until(async () => {
    await phone.app.sync();
    await tablet.app.sync();
    return [phone, tablet].every(d => Object.keys(removalsOf(d)).length === 0);
  }, async () => ((await phone.methods['homeRemoval.state']()) as { removals: unknown[] }).removals);
  assert.ok(views.some(v => v.done && states(v).privateaaaaa === 'done'));
  await onPhone.app.sync();
  assert.ok(!onPhone.app.members().some(m => m.principalHex === onLaptop.app.id));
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
  await openOn(world.pages.get('privateaaaaa')!, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await until(async () => { await phone.app.sync(); return phone.app.members().some(m => m.principalHex === laptop.app.id); }, 'the laptop on Home');
  // The page's keyring is known by its seal alone, and the key it is sealed to has been replaced since
  const inbox = () => (phone.app.topic('access') as { links: Record<string, { origin: string; pageId: string; secret: string; earlier?: string[] }> }).links[HOME_INBOX_ENTRY];
  const entry = inbox();
  const write = async (command: string, input: Record<string, unknown>) => (await phone.app.write('access', command, { command, arguments: input })).materialized();
  await write('unlink', { logId: world.pages.get('privateaaaaa')!.logId });
  await write('link', { logId: HOME_INBOX_ENTRY, origin: entry.origin, pageId: entry.pageId, secret: 'ab'.repeat(32) });
  assert.deepEqual(inbox().earlier, [entry.secret]);
  const view = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex, 'Laptop') as { done: boolean; pages: PageRemovalView[] };
  assert.deepEqual([view.done, states(view)], [true, { privateaaaaa: 'done' }]);
});

test('Home opens a page whose own device replaces its Home keyring in the same moment', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const page = await openOn(world.add('privateaaaaa'), { account: OWNER, browser: PHONE }, { privateLog: true });
  const seal = homeSealRoute(homePageRoutes(world.pages.get(HOME_ID)!.base, world.fromHome(PHONE)), 'privateaaaaa');
  await until(async () => await seal() !== null, 'the page to be linked');
  // Home has a new inbox key, so the page's own devices give the page a new Home keyring
  const secret = 'ef'.repeat(32), { publicKey: homeInbox } = await inboxKeyPair(secret);
  await (await phone.app.write('access', 'link', { command: 'link', arguments: { logId: HOME_INBOX_ENTRY, origin: 'https://homehomehome.test', pageId: 'home-inbox', secret } })).materialized();
  let replaced = 0;
  // Home knows which keyring to act as, and is about to open the page's log
  world.state.before = async (sub, id) => {
    if (id !== 'privateaaaaa' || sub === 'access' || sub === 'home-seal') return;
    world.state.before = null;
    replaced += 1;
    const before = (await seal())?.keyring;
    (await renewHomeKeyring(page.app, { homeInbox, seal }))?.fill(0);
    assert.notEqual((await seal())?.keyring, before);
    await page.app.revokeKeyring(before!);
  };
  assert.deepEqual(await phone.methods['homePages.asks']('privateaaaaa'), []);
  assert.equal(replaced, 1);
});

test('a Home keyring whose place another device just took neither renews nor retires: two would take back each other’s', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const page = world.add('privateaaaaa');
  await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  const seal = homeSealRoute(homePageRoutes(world.pages.get(HOME_ID)!.base, world.fromHome(PHONE)), page.id);
  await until(async () => await seal() !== null, 'the page to be linked');
  await phone.app.sync();
  const logId = present(page.logId);
  const links = (phone.app.topic('access') as { links: Record<string, { secret: string }> }).links;
  const first = await openHomeSeal({ logId, seal: present(page.seal.seal), inbox: await inboxKeyPair(links[HOME_INBOX_ENTRY].secret) });
  // Two of the person's devices act as the keyring the page has, each with a Home inbox key of its own time
  const [one, other] = [await asKeyring(page, first.slice()), await asKeyring(page, first.slice())];
  await one.sync();
  await other.sync();
  const inboxes = await Promise.all(['ab', 'cd'].map(async byte => (await inboxKeyPair(byte.repeat(32))).publicKey));
  const second = present(await renewHomeKeyring(one, { homeInbox: inboxes[0], seal }));
  await assert.rejects(renewHomeKeyring(other, { homeInbox: inboxes[1], seal }), /Another of your devices replaced/);
  const asSecond = await asKeyring(page, second.slice());
  await asSecond.sync();
  const third = present(await renewHomeKeyring(asSecond, { homeInbox: inboxes[1], seal }));
  await assert.rejects(retireHomeKeyrings(one, { homeInbox: inboxes[0], secret: first, seal }), /Another of your devices replaced/);

  // And two that act as the very same keyring: one takes the others back while the other's new one is not named yet
  const pair = async () => {
    const sessions = [await asKeyring(page, third.slice()), await asKeyring(page, third.slice())];
    for (const app of sessions) await app.sync();
    return sessions;
  };
  const names = async () => {
    const regs = await page.service.authorityRegisters(logId), stored = present(await seal());
    return !regs.revoked.has(principalOfSubject(deviceSubjectOf(stored.keyring))) ? stored.keyring : 'a keyring that is gone';
  };
  /** `seal`, with `first` running before what is asked for by `when`. */
  const before = (when: (body: unknown) => boolean, first: () => Promise<unknown>): typeof seal => {
    let done = false;
    return (async (body?: Parameters<typeof seal>[0]) => {
      if (!done && when(body)) { done = true; await first(); }
      return body === undefined ? seal() : seal(body);
    }) as typeof seal;
  };
  const inbox = inboxes[1];
  // It is taken back before the seal names it: who sealed it looks, and puts the seal back
  let [mine, theirs] = await pair();
  await assert.rejects(renewHomeKeyring(mine, {
    homeInbox: inboxes[0],
    seal: before(body => body !== undefined, async () => { await theirs.sync(); await retireHomeKeyrings(theirs, { homeInbox: inbox, secret: third, seal }); }),
  }), /Another of your devices replaced/);
  assert.equal(await names(), theirs.publicKeyHex);
  // The seal names it after the other looked, and before the other takes it back: the other looks again
  [mine, theirs] = await pair();
  await theirs.sync();
  const enrolled = Promise.withResolvers<void>(), looked = Promise.withResolvers<void>();
  const renewal = renewHomeKeyring(mine, {
    homeInbox: inboxes[0],
    seal: before(body => body !== undefined, () => { enrolled.resolve(); return looked.promise; }),
  });
  await enrolled.promise;
  await theirs.sync();
  let reads = 0;
  const seen = (async (body?: Parameters<typeof seal>[0]) => {
    if (body !== undefined) return seal(body);
    const value = await seal();
    if (++reads === 1) { looked.resolve(); await renewal; }
    return value;
  }) as typeof seal;
  await retireHomeKeyrings(theirs, { homeInbox: inbox, secret: third, seal: seen });
  present(await renewal).fill(0);
  assert.equal(await names(), theirs.publicKeyHex);
});

test('the device being removed has no say in its removal, and a finished one does not come back', { timeout: 120_000 }, async () => {
  const world = account();
  world.add(HOME_ID);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const laptop = await openHome(world, LAPTOP), device = laptop.app.id;
  await until(async () => { await phone.app.sync(); await laptop.app.sync(); return laptop.app.topic('access') !== undefined && phone.app.members().some(m => m.principalHex === device); }, 'the laptop on Home');
  await phone.app.confirmDevice(device);
  await laptop.app.sync();
  /** What Home's program answers: null, or why it refused. */
  const write = async (on: { app: LogApplicationSession }, command: string, input: Record<string, unknown>) =>
    (await (await on.app.write('access', command, { command, arguments: { device, ...input } })).materialized()).rejectionCode;
  const removals = () => removalsOf(phone) as Record<string, { browser?: string | null; visit?: string | null }>;
  assert.equal(await write(phone, 'removal', { label: 'Laptop' }), null);
  // While the device still reads Home, a secret made for the time after it would be none
  assert.equal(await write(phone, 'removal-step', { visit: 'cd'.repeat(32) }), 'device_reads_home');
  await laptop.app.sync();
  const refusedSteps: Array<[string, Record<string, unknown>]> = [['removal-step', { browser: TABLET }], ['removal-done', {}]];
  for (const [command, input] of refusedSteps) assert.equal(await write(laptop, command, input), 'invalid_removal');
  await phone.app.sync();
  assert.deepEqual([removals()[device]?.browser, removals()[device]?.visit], [null, null]);
  assert.equal(((await phone.methods['homeRemoval.continue'](device)) as { done: boolean }).done, true);
  assert.equal(await write(phone, 'removal-step', { open: [] }), null);
  assert.deepEqual(removals(), {});
});

test('after a removal, the person’s other device and a new one open Home and a private page with everybody else offline', { timeout: 200_000 }, async () => {
  const world = account({ central: true }), id = 'privateaaaaa';
  world.add(HOME_ID);
  const page = world.add(id);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const mine = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  const laptop = await openHome(world, LAPTOP);
  await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await phone.app.sync();
  await phone.app.sync();
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex) as { done: boolean; pages: PageRemovalView[] };
  assert.deepEqual([removed.done, states(removed)], [true, { [id]: 'done' }]);
  await mine.app.sync();
  await add(mine.app, 'after');
  // Everybody goes offline
  for (const app of opened.splice(0).reverse()) await app.close();

  const tablet = await openOn(page, { account: OWNER, browser: TABLET }, { privateLog: true });
  await page.handOut();
  await until(async () => { await tablet.app.sync(); return texts(tablet.app).includes('after'); }, 'the new device to read the page');
  await add(tablet.app, 'from the tablet');
  await tablet.app.close();
  const tabletHome = await openHome(world, TABLET);
  await world.pages.get(HOME_ID)!.handOut();
  await until(async () => { await tabletHome.app.sync(); return Object.keys((tabletHome.app.topic('access') as { links?: object } | null)?.links ?? {}).length > 0; }, 'the new device to read Home');
  // Home manages the page from there, with the keyring the removal made
  assert.ok(((await tabletHome.methods['homePages.invite'](id, { role: 'reader' })) as { fragment?: string }).fragment);
  await tabletHome.app.close();
  const back = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true }, mine.store);
  await until(async () => { await back.app.sync(); return texts(back.app).includes('from the tablet'); }, 'the phone to read the page alone');
});

test('a private page only the removed device had opened: the person’s other device gets every key through Home and writes', { timeout: 120_000 }, async () => {
  const world = account(), id = 'privateaaaaa';
  world.add(HOME_ID);
  const page = world.add(id);
  const phone = await openHome(world, PHONE);
  await phone.methods['homeInbox.ensure']();
  const laptop = await openHome(world, LAPTOP);
  const theirs = await openOn(page, { account: OWNER, browser: LAPTOP }, { privateLog: true });
  await add(theirs.app, 'before');
  await until(() => page.seal.seal, 'the page to be linked to Home');
  await phone.app.sync();
  await phone.app.sync();
  const removed = await phone.methods['homeRemoval.start'](laptop.app.publicKeyHex) as { home: { state: string }; pages: PageRemovalView[] };
  // Home removes the laptop from Home; `privateaaaaa` was created on the laptop so Home leaves it `made-here`
  assert.deepEqual([removed.home.state, states(removed)], ['done', { [id]: 'open: made-here' }]);
  for (const { app } of [laptop, theirs]) await app.close();

  const mine = await openOn(page, { account: OWNER, browser: PHONE }, { privateLog: true });
  await mine.app.sync();
  const { secret } = await phone.methods['homeLink.secret']({ logId: present(page.logId), origin: new URL(page.base).origin, pageId: id, seal: page.seal.seal }) as { secret: string };
  await mine.app.unlockWith(await homeKeyringIdentity(hexToBytes(secret), present(page.logId)));
  await mine.app.sync();
  const groups = present(registersOf(mine.app)).groups;
  for (const [group, { currentEpoch }] of groups) assert.equal(mine.app.session.getGroupKey(group, currentEpoch)?.epoch, currentEpoch, 'the newest key');
  assert.equal(mine.app.status.awaitingKeys, false);
  await add(mine.app, 'after');
  assert.deepEqual(texts(mine.app), ['before', 'after']);
});

test('where several people approve, two removals at one page at once put the new Home key to them once', { timeout: 120_000 }, async () => {
  const { world, phone, laptop, lost, others: [tablet], asked, remove } = await quorumPage([TABLET]);
  await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  // As the second removal puts the new key to them, the first goes on as well, as Home's own resume of it does
  let holding = false, other: Promise<unknown> | undefined;
  world.state.before = async (method, id) => {
    if (holding || id !== 'pagepagepage' || method !== 'submitEntries' || (await asked()).length > 0 || holding) return;
    holding = true;
    other = phone.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
    await new Promise(done => setTimeout(done, 1_500));
  };
  await remove(tablet.home.app.publicKeyHex, [tablet.page.app.id]);
  assert.ok(other, 'the second removal asked them');
  await other;
  assert.equal((await asked()).length, 1);
});

test('an invite made from Home while a removal goes on keeps its keys until it is done', { timeout: 120_000 }, async () => {
  const { world, page, phone, laptop, lost, remove } = await quorumPage();
  await remove(laptop.app.publicKeyHex, lost.map(d => d.app.id));
  // In the middle of the invite the removal goes on, as Home's own resume of it does, and lets go of the page
  let resumed = false;
  world.state.before = async (method, id) => {
    if (resumed || id !== 'pagepagepage' || method !== 'submitEntries') return;
    resumed = true;
    await phone.methods['homeRemoval.continue'](laptop.app.publicKeyHex);
  };
  assert.ok(((await phone.methods['homePages.invite'](page.id, { role: 'writer' })) as { fragment?: string }).fragment);
  assert.ok(resumed);
});
