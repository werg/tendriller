// Names on the page log (docs/MEMBERSHIP.md "Names", session/log-names.mjs): the name a join
// carries, a changed name put on the log when a device opens (once per change), and anonymity: a
// signed-in person joins or posts anonymously in one choice, and a visitor without an account is
// never blocked and publishes no name. The host's account names and per-page choices
// (server/src/page-names.ts) are kept in memory here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountSubject } from '../../session/log-grants.mjs';
import { LogService, MemoryBytesStore, createLogIdentity, createBuiltinRuntime, createLogServiceHandler } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { admissionExtensions, pageOwnerExtensions } from '../../session/log-admission.mjs';
import { guestDisplayName, joinDisplayName, nameExtensions, pageNameTarget } from '../../session/log-names.mjs';
import { FAST_SETTLEMENT } from './page-log-fixture.mjs';
import { fake } from './helpers/fake.mjs';

const BASE = 'https://page.test/';

const book = { 'app/book': `export default {
  reduce(state, tx) {
    const entries = Array.isArray(state) ? state : [];
    const by = tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone');
    const entry = { text: String(tx.payload.text), by };
    if (tx.guest && typeof tx.guest.displayName === 'string') entry.name = tx.guest.displayName;
    return { ok: true, state: [...entries, entry] };
  },
  query(state) { return state; },
};` };
const topics = { book: { module: 'app/book', initialState: [] } };

/** A page host with accounts' names: `names.set(account, { confirmed, suggested })`. */
function namesHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const accounts = new Map();
  const choices = new Map();
  // `GET`/`POST _tendril/log/name` as server/src/page-names.ts answers it
  const info = account => {
    const { confirmed = null, suggested = null } = accounts.get(account) ?? {};
    return { confirmed, suggested: confirmed ?? suggested, choice: choices.get(account) ?? null };
  };
  const nameRoute = account => async body => {
    if (body !== undefined) {
      const { choice, name } = body;
      if (choice === 'account') {
        const named = name ?? info(account).suggested;
        if (!named) throw Object.assign(Error('PAGE_NAME_MISSING'), { code: 'PAGE_NAME_MISSING' });
        accounts.set(account, { ...accounts.get(account), confirmed: named });
        choices.set(account, { choice: 'account' });
      } else if (choice === 'page') choices.set(account, { choice: 'page', name });
      else choices.set(account, { choice: 'anonymous' });
    }
    return info(account);
  };
  const fetch = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const res = await handler(request);
    if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  const builtins = createBuiltinRuntime();
  return {
    accounts, choices,
    // The name reaches the log in the open's background housekeeping: each open waits for it
    async open(account, { store = new MemoryBytesStore(), privateLog = false } = {}) {
      const opened = await openLogPage({
        base: BASE, store, imports: book, topics, privateLog, fetch, signals: false, syncIntervalMs: 0, settlement: FAST_SETTLEMENT,
        builtins,
        pageInfo: async () => ({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account,
          role: account === owner ? 'owner' : account ? 'guest' : null, ...(account ? { name: info(account) } : {}) }),
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        fetchName: account ? nameRoute(account) : async () => { throw Error('no account'); },
        homeSeal: async () => null, inviteEmail: async () => null, stateDefinition: async () => {},
      });
      await opened.background;
      return opened;
    },
  };
}

const nameOf = async (app, key) => (await app.members()).find(m => m.principalHex === key)?.displayName;

/** The entries of the `book` topic. @param {{ query(topic: string, query: null): Promise<unknown> }} app */
const bookEntries = async app => /** @type {{ by: string, text: string }[]} */ (await app.query('book', null));

test('the name a page shows: a confirmed or suggested name, a page-only name, or none', () => {
  assert.deepEqual(pageNameTarget(null), { name: null, chosen: false });
  assert.deepEqual(pageNameTarget({ confirmed: null, suggested: 'Ada', choice: null }), { name: 'Ada', chosen: false });
  assert.deepEqual(pageNameTarget({ confirmed: 'Ada Lovelace', suggested: 'Ada Lovelace', choice: null }), { name: 'Ada Lovelace', chosen: true });
  assert.deepEqual(pageNameTarget({ confirmed: 'Ada Lovelace', suggested: 'Ada Lovelace', choice: { choice: 'page', name: 'Countess' } }), { name: 'Countess', chosen: true });
  assert.deepEqual(pageNameTarget({ confirmed: 'Ada Lovelace', suggested: 'Ada Lovelace', choice: { choice: 'anonymous' } }), { name: null, chosen: true });
  // A join carries the pre-filled name (the first-connect line lets the person change it); a guest's
  // writes only one it kept
  assert.equal(joinDisplayName({ confirmed: null, suggested: 'Ada', choice: null }), 'Ada');
  assert.equal(joinDisplayName({ confirmed: 'Ada', suggested: 'Ada', choice: { choice: 'anonymous' } }), undefined);
  assert.equal(guestDisplayName({ confirmed: 'Ada', suggested: 'Ada', choice: null }), undefined);
  assert.equal(guestDisplayName({ confirmed: 'Ada', suggested: 'Ada', choice: { choice: 'account' } }), 'Ada');
});

test('a join carries the name its person confirmed; a changed name reaches the log when the device opens, once per change', { timeout: 120_000 }, async () => {
  const host = namesHost();
  host.accounts.set('acct:owner', { confirmed: 'Olive Owner' });
  host.accounts.set('acct:ada', { confirmed: 'Ada Lovelace' });
  const owner = await host.open('acct:owner');
  assert.equal(await nameOf(owner.app, owner.app.publicKeyHex), 'Olive Owner');
  const adaStore = new MemoryBytesStore();
  const ada = await host.open('acct:ada', { store: adaStore });
  assert.equal(ada.joined, true);
  // On the log from the join fact itself: no second fact names her
  assert.equal(await nameOf(ada.app, ada.app.publicKeyHex), 'Ada Lovelace');
  await owner.app.sync();
  assert.equal(await nameOf(owner.app, ada.app.publicKeyHex), 'Ada Lovelace');
  // A member device answers the line: the first-connect notice shows until then, never after
  const adaNames = nameExtensions(ada.names).methods;
  assert.deepEqual(await adaNames['name.state']().then(s => [s.mode, s.name, s.acknowledged]), ['member', 'Ada Lovelace', false]);
  await ada.app.close();

  // She renames herself elsewhere (Home, another page): this device puts it on the log when it opens
  host.accounts.set('acct:ada', { confirmed: 'Ada King' });
  const again = await host.open('acct:ada', { store: adaStore });
  assert.equal(await nameOf(again.app, again.app.publicKeyHex), 'Ada King');
  // A name set on the log another way (the CLI) stands until the choice changes again
  await again.app.setDisplayName('Countess');
  await again.app.close();
  const third = await host.open('acct:ada', { store: adaStore });
  assert.equal(await nameOf(third.app, third.app.publicKeyHex), 'Countess');
  // Editing in place, this page only: the account's name elsewhere stays
  const state = await nameExtensions(third.names).methods['name.choose']({ choice: 'page', name: 'Lady Ada' });
  assert.deepEqual([state.name, state.choice, state.acknowledged], ['Lady Ada', 'page', true]);
  assert.equal(await nameOf(third.app, third.app.publicKeyHex), 'Lady Ada');
  assert.equal(host.accounts.get('acct:ada').confirmed, 'Ada King');
  await owner.app.sync();
  assert.equal(await nameOf(owner.app, third.app.publicKeyHex), 'Lady Ada');
  await Promise.all([third.app.close(), owner.app.close()]);
});

test('a signed-in person joins anonymously in one choice, and can take a name later; the member list shows names or nothing', { timeout: 120_000 }, async () => {
  const host = namesHost();
  const owner = await host.open('acct:owner');
  host.accounts.set('acct:ada', { suggested: 'Ada Lovelace' });
  host.choices.set('acct:ada', { choice: 'anonymous' });
  const ada = await host.open('acct:ada');
  assert.equal(ada.joined, true);
  assert.equal(await nameOf(ada.app, ada.app.publicKeyHex), undefined);
  const names = nameExtensions(ada.names).methods;
  assert.deepEqual(await names['name.state']().then(s => [s.mode, s.name, s.choice, s.acknowledged, s.alias]),
    ['member', null, 'anonymous', true, ada.app.publicKeyHex.slice(0, 4)]);
  // The members list names nobody it was not told: the account never becomes the label
  await owner.app.sync();
  const listed = (await (admissionExtensions(owner.app).methods)['admission.state']()).members.find(m => m.publicKey === ada.app.publicKeyHex);
  assert.equal(listed.displayName ?? null, null);
  assert.equal(listed.label, `Anonymous · ${ada.app.publicKeyHex.slice(0, 4)}`);
  assert.doesNotMatch(listed.label, /acct:ada/u);
  // Later she shows her name everywhere: on the log at once
  await names['name.choose']({ choice: 'account', name: 'Ada Lovelace' });
  assert.equal(await nameOf(ada.app, ada.app.publicKeyHex), 'Ada Lovelace');
  assert.equal(host.accounts.get('acct:ada').confirmed, 'Ada Lovelace');
  // And anonymous again: the name leaves the log
  await names['name.choose']({ choice: 'anonymous' });
  assert.equal(await nameOf(ada.app, ada.app.publicKeyHex), undefined);
  await assert.rejects(names['name.choose']({ choice: /** @type {any} any: a deliberately unknown choice */ ('everyone') }), { code: 'PAGE_NAME_CHOICE' });
  await assert.rejects(names['name.choose']({ choice: 'page', name: ' ' }), { code: 'PAGE_NAME_INVALID' });
  await Promise.all([ada.app.close(), owner.app.close()]);
});

test('a signed-in guest posts anonymously unless it keeps its name', { timeout: 120_000 }, async () => {
  const host = namesHost();
  const owner = await host.open('acct:owner');
  await admissionExtensions(owner.app).methods['admission.access']('write');
  host.accounts.set('acct:guest', { suggested: 'Grace Hopper' });
  const guest = await host.open('acct:guest');
  assert.equal(guest.app.isMember(), false);
  const names = nameExtensions(guest.names).methods;
  assert.deepEqual(await names['name.state']().then(s => [s.mode, s.account, s.name, s.acknowledged, s.guestWrites]), ['guest', 'acct:guest', 'Grace Hopper', false, true]);
  // The line shows her name, but until she keeps it her notes carry none
  await (await guest.app.write('book', 'sign', { text: 'first' })).finalized();
  await names['name.choose']({ choice: 'account' });
  await (await guest.app.write('book', 'sign', { text: 'named' })).finalized();
  await names['name.choose']({ choice: 'anonymous' });
  await (await guest.app.write('book', 'sign', { text: 'anonymous again' })).finalized();
  await owner.app.sync();
  assert.deepEqual(await owner.app.query('book', null), [
    { text: 'first', by: 'acct:guest' },
    { text: 'named', by: 'acct:guest', name: 'Grace Hopper' },
    { text: 'anonymous again', by: 'acct:guest' },
  ]);
  // A guest never joins: no member record names it
  assert.equal((await owner.app.members()).some(m => m.principalHex === guest.app.publicKeyHex), false);
  await Promise.all([guest.app.close(), owner.app.close()]);
});

test('a guest whose account an administrator makes a writer joins while the page is open', { timeout: 120_000 }, async () => {
  const host = namesHost();
  const owner = await host.open('acct:owner');
  await admissionExtensions(owner.app).methods['admission.access']('write');
  const guest = await host.open('acct:guest');
  assert.equal(guest.app.isMember(), false);
  await (await guest.app.write('book', 'sign', { text: 'as a guest' })).finalized();
  const res = await owner.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:guest'), role: 'writer', target: 'page' }]);
  assert.equal(res.ok, true);
  const deadline = Date.now() + 30_000;
  while (!guest.app.isMember() && Date.now() < deadline) {
    await guest.app.sync().catch(() => {});
    await new Promise(r => setTimeout(r, 200));
  }
  assert.equal(guest.app.isMember(), true, 'joined without reopening');
  assert.ok(guest.app.isWriter());
  await (await guest.app.write('book', 'sign', { text: 'as a member' })).finalized();
  await owner.app.sync();
  assert.deepEqual((await bookEntries(owner.app)).map(e => e.by), ['acct:guest', 'member']);
  await Promise.all([guest.app.close(), owner.app.close()]);
});

test('a visitor without an account reads a read page and writes on a write-anonymous page: never blocked, no name published', { timeout: 120_000 }, async () => {
  const host = namesHost();
  host.accounts.set('acct:owner', { confirmed: 'Olive Owner' });
  const owner = await host.open('acct:owner');
  const access = admissionExtensions(owner.app).methods['admission.access'];
  await access('read');
  await (await owner.app.write('book', 'sign', { text: 'welcome' })).finalized();

  const reader = await host.open(null);
  await reader.app.sync();
  assert.deepEqual((await bookEntries(reader.app)).map(e => e.text), ['welcome']);
  const readerNames = nameExtensions(reader.names).methods;
  const seen = await readerNames['name.state']();
  assert.deepEqual([seen.mode, seen.signedIn, seen.name, seen.guestWrites], ['visitor', false, null, false]);
  await reader.app.close();

  await access('write-anonymous');
  const visitor = await host.open(null);
  const state = await nameExtensions(visitor.names).methods['name.state']();
  assert.deepEqual([state.mode, state.name, state.guestWrites], ['visitor', null, true]);
  await (await visitor.app.write('book', 'sign', { text: 'hi from nobody' })).finalized();
  await owner.app.sync();
  assert.deepEqual((await bookEntries(owner.app)).at(-1), { text: 'hi from nobody', by: 'anyone' });
  assert.equal((await owner.app.members()).some(m => m.principalHex === visitor.app.publicKeyHex), false);
  await Promise.all([visitor.app.close(), owner.app.close()]);
});

test('the page owner extensions answer the name line for every device, read access only', () => {
  const ext = nameExtensions(fake({ state: async () => (({})), choose: async () => (({})), refresh: async () => (({})) }));
  assert.deepEqual(Object.keys(ext.methods).sort(), ['name.choose', 'name.refresh', 'name.state']);
  assert.ok(Object.values(ext.access).every(level => level === 'read'));
  assert.equal(typeof pageOwnerExtensions, 'function');
});
