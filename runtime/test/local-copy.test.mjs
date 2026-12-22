import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.mjs';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.mjs';

// The runtime's local-copy controller (runtime/src/device.ts) against browser-like globals:
// removal wipe trigger, sign-out choices and on-demand durable storage.
const compiled = await build({ entryPoints: [new URL('../src/device.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Local', platform: 'browser', write: false });

function element(tag) {
  return { tag, children: [], style: {}, textContent: '', append(...nodes) { this.children.push(...nodes); }, focus() {} };
}

function environment(/** @type {{ installed?: boolean, persisted?: boolean, online?: boolean, globals?: Record<string, unknown>, store?: Map<string, string>, href?: string, base?: string }} */ { installed = false, persisted = false, online = true, globals = {}, store: shared, href = 'https://page.example/s/key/notes.html#n=1', base = '/s/key/' } = {}) {
  const calls = { persist: 0, persisted: 0, fetches: [], swMessages: [], unregistered: 0 };
  const store = shared ?? new Map([['tendril:utility-corner:https://page.example/s/key/', 'top-left'], ['unrelated', 'kept']]);
  const localStorage = {
    get length() { return store.size; }, key: i => [...store.keys()][i] ?? null,
    getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key),
  };
  const worker = { postMessage(data, [port]) { calls.swMessages.push(data); port.postMessage({ t: 'forget', status: 'done' }); } };
  const navigator = {
    onLine: online,
    storage: {
      async persisted() { calls.persisted++; return persisted; },
      async persist() { calls.persist++; persisted = true; return true; },
    },
    serviceWorker: { async getRegistration() { return { active: worker, async unregister() { calls.unregistered++; return true; } }; } },
  };
  const documentElement = { replaced: null, replaceChildren(...nodes) { this.replaced = nodes; } };
  const window = new EventTarget();
  const context = ({ window, navigator, localStorage, URL, MessageChannel, console, setTimeout, clearTimeout,
    location: new URL(href),
    document: { documentElement, createElement: element },
    fetch: async (url, init) => { calls.fetches.push({ url: String(url), method: init?.method }); return new Response(null, { status: 200 }); }, ...globals });
  runInNewContext(compiled.outputFiles[0].text, context);
  // The bundle sets `Local`; `Storage` and `IDBFactory` are there when a test passes them as globals.
  const loaded = /** @type {typeof context & { Local: typeof import('../src/device.ts'), Storage: new () => Storage, IDBFactory: new () => IDBFactory }} */ (context);
  const events = [];
  const bus = { on() { return () => {}; }, emit(type, payload) { events.push({ type, payload }); } };
  const installListeners = new Set();
  const installation = { status: () => ({ state: /** @type {'installed' | 'manual'} */ (installed ? 'installed' : 'manual'), platform: /** @type {const} */ ('android') }),
    on(listener) { installListeners.add(listener); return () => installListeners.delete(listener); } };
  const controller = loaded.Local.createDevice(fake({ base }), fake({ bus, installation }));
  return { context: loaded, controller, calls, events, store, documentElement, window,
    install() { installed = true; for (const listener of installListeners) listener({ state: 'installed', platform: 'android' }); } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));

function owner() {
  const listeners = new Set();
  return {
    listeners,
    extensions: {
      async call(name) { return name === 'delivery.pending' ? { pending: 0 } : null; },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    push(topic, state) { for (const listener of listeners) listener({ topic, state }); },
  };
}

test('only a confirmed on-log removal of this device qualifies for a wipe', () => {
  const { context } = environment();
  const { confirmedRemoval } = context.Local;
  assert.equal(confirmedRemoval({ phase: 'removed', selfRemoved: true }), true);
  for (const ambiguous of [
    null, undefined, {}, { phase: 'removed' }, { phase: 'removed', selfRemoved: 'true' }, { phase: 'removed', selfRemoved: false },
    { phase: 'waiting-admission', selfRemoved: true }, { phase: 'closed', selfRemoved: true }, { phase: 'admitted' },
  ]) assert.equal(confirmedRemoval(ambiguous), false, JSON.stringify(ambiguous));
});

test('an ambiguous removal never wipes; a confirmed one wipes keys, saved releases and runtime keys, then shows the removal page', async () => {
  const env = environment(), source = owner();
  const wiped = [];
  env.controller.api.registerWipe(async () => { wiped.push('profile'); });
  env.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: false });
  source.push('admission', { phase: 'waiting-admission' });
  await settle();
  assert.deepEqual(wiped, []);
  assert.deepEqual(plain(env.calls.swMessages), []);
  assert.equal(env.documentElement.replaced, null);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await settle(); await settle();
  assert.deepEqual(wiped, ['profile'], 'one wipe, however many confirmations arrive');
  assert.deepEqual(plain(env.calls.swMessages), [{ t: 'forget' }]);
  assert.equal(env.calls.unregistered, 1);
  assert.equal(env.store.has('tendril:utility-corner:https://page.example/s/key/'), false);
  assert.equal(env.store.get('unrelated'), 'kept');
  const [, body] = env.documentElement.replaced;
  assert.equal(body.children[0].children[0].textContent, 'This device was removed');
});

test('sign out keeps the copy and shows "Sign in to sync"; the other choice also removes this page’s data', async () => {
  const keep = environment();
  const wiped = [];
  keep.controller.api.registerWipe(async () => { wiped.push('keep'); });
  await keep.controller.api.signOut();
  assert.deepEqual(plain(keep.calls.fetches), [{ url: '/s/key/_tendril/auth/logout', method: 'POST' }]);
  assert.equal(keep.controller.api.session, 'expired');
  assert.deepEqual(keep.events.filter(e => e.type === 'session').map(e => e.payload), ['expired']);
  assert.deepEqual(wiped, []);
  assert.equal(keep.documentElement.replaced, null);
  assert.match(keep.controller.api.signInUrl, /^https:\/\/page\.example\/s\/key\/notes\.html\?_tendril_signin=1$/);

  const remove = environment();
  remove.controller.api.registerWipe(async () => { wiped.push('remove'); });
  await remove.controller.api.signOut({ removeData: true });
  assert.deepEqual(wiped, ['remove']);
  assert.deepEqual(plain(remove.calls.swMessages), [{ t: 'forget' }]);
  const [, body] = remove.documentElement.replaced;
  assert.equal(body.children[0].children[0].textContent, 'Signed out');
});

test('local data closes when the removal starts: listeners run before any wipe, every registered wipe still runs, and Web Storage and IndexedDB stop writing at the close', async () => {
  class Storage { constructor() { this.map = new Map(); } setItem(key, value) { this.map.set(key, String(value)); } getItem(key) { return this.map.get(key) ?? null; } removeItem(key) { this.map.delete(key); } }
  class IDBFactory { open(name) { return { name }; } deleteDatabase(name) { return { name }; } }
  const env = (environment({ globals: { Storage, IDBFactory, DOMException } }));
  const api = env.controller.api, order = [];
  const tab = new env.context.Storage(), idb = new env.context.IDBFactory();
  assert.equal(api.closed, false);
  // A page owner that detaches (unregistering its wipe) from its close listener is still wiped.
  const unregister = api.registerWipe(async () => {
    order.push(['wipe', api.closed]); tab.setItem('late', 'x');
    assert.throws(() => idb.open('during'), (/** @type {Error & { code?: string, status?: number }} */ error) => error.name === 'InvalidStateError', 'no database opens once local data closed');
    assert.deepEqual(idb.deleteDatabase('chronolog-device:p'), { name: 'chronolog-device:p' }, 'deleting still works');
    order.push(['wiped']);
  });
  api.onClose(() => { order.push(['close', api.closed]); unregister(); });
  tab.setItem('before', '1');
  const forgotten = api.forget({ reason: 'removed' });
  assert.equal(api.closed, true, 'closed synchronously, before any wipe or await');
  await forgotten;
  assert.deepEqual(order, [['close', true], ['wipe', true], ['wiped']]);
  assert.equal(tab.getItem('before'), '1');
  assert.equal(tab.getItem('late'), null, 'setItem is a no-op once closed');
  tab.removeItem('before');
  assert.equal(tab.getItem('before'), null, 'removal still works');
  assert.throws(() => idb.open('chronolog-views:p'), (/** @type {Error & { code?: string, status?: number }} */ error) => error.name === 'InvalidStateError', 'no database is recreated after the wipes');
  let late = 0;
  api.onClose(() => { late++; });
  assert.equal(late, 1, 'a listener added after the close runs at once');
});

test('"Sign out and remove" closes local data before the logout round trip', async () => {
  const env = environment();
  let closedAtFetch;
  env.context.fetch = async () => { closedAtFetch = env.controller.api.closed; return new Response(null, { status: 200 }); };
  const wiped = [];
  const unregister = env.controller.api.registerWipe(async () => { wiped.push('owner'); });
  env.controller.api.onClose(unregister);
  await env.controller.api.signOut({ removeData: true });
  assert.equal(closedAtFetch, true);
  assert.deepEqual(wiped, ['owner'], 'a wipe unregistered by a close listener still runs');
  const keep = environment();
  await keep.controller.api.signOut();
  assert.equal(keep.controller.api.closed, false, 'a plain sign-out keeps local data open');
});

test('persistence is never requested at boot; installing requests it without a prompt from the page', async () => {
  const env = environment();
  await settle();
  assert.equal(env.calls.persist, 0, 'no request at boot');
  env.install();
  await settle();
  assert.equal(env.calls.persist, 1);
  const launched = environment({ installed: true });
  await settle();
  assert.equal(launched.calls.persist, 1, 'an installed app keeps asking only for itself');
});

test('the storage notice appears only once this device holds writes it could not deliver', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = (environment()), source = owner();
  env.controller.attach(source);
  // An ordinary write is pushed within the grace period: no notice.
  source.push('delivery', { pending: 1 });
  t.mock.timers.tick(2_000);
  source.push('delivery', { pending: 0 });
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(env.controller.api.storage.notice, false);
  // Still undelivered after the grace period: the page chrome explains, and only a click asks.
  source.push('delivery', { pending: 2 });
  t.mock.timers.tick(env.context.Local.UNDELIVERED_GRACE_MS);
  await settle();
  assert.equal(env.controller.api.storage.notice, true);
  assert.equal(env.calls.persist, 0, 'the notice itself never asks');
  assert.equal(await env.controller.api.storage.request(), true);
  assert.equal(env.controller.api.storage.notice, false);

  const offline = environment({ online: false }), offlineSource = owner();
  offline.controller.attach(offlineSource);
  offlineSource.push('delivery', { pending: 1 });
  await settle();
  assert.equal(offline.controller.api.storage.notice, true, 'offline: immediately');
  offline.controller.api.storage.dismissNotice();
  assert.equal(offline.controller.api.storage.notice, false);
  offlineSource.push('delivery', { pending: 0 }); offlineSource.push('delivery', { pending: 3 });
  await settle();
  assert.equal(offline.controller.api.storage.notice, false, 'a dismissed notice is not offered again');

  const kept = environment({ online: false, persisted: true }), keptSource = owner();
  kept.controller.attach(keptSource);
  keptSource.push('delivery', { pending: 1 });
  await settle();
  assert.equal(kept.controller.api.storage.notice, false, 'already persistent: nothing to ask');
});

/** One origin's tabs: a shared `localStorage` map, IndexedDB database list and BroadcastChannel hub (with `storage` events). */
function origin() {
  const store = new Map([['tendril:utility-corner:https://page.example/s/key/', 'top-left'], ['tendril:utility-corner:https://page.example/', 'top-right']]);
  const databases = new Set(['chronolog-device:p', 'chronolog-views:p']);
  const log = [], channels = new Set(), windows = new Set();
  class BroadcastChannel {
    constructor(name) { this.name = name; this.onmessage = null; channels.add(this); }
    postMessage(data) { for (const other of channels) if (other !== this && other.name === this.name) setTimeout(() => other.onmessage?.({ data: structuredClone(data) }), 1); }
    close() { channels.delete(this); }
  }
  // Each tab's Storage writes go to the shared map; other tabs get a `storage` event.
  function tab(label, { href = 'https://page.example/s/key/notes.html', base = '/s/key/' } = {}) {
    class Storage {
      get length() { return store.size; }
      key(i) { return [...store.keys()][i] ?? null; }
      getItem(key) { return store.get(key) ?? null; }
      removeItem(key) { store.delete(key); }
      setItem(key, value) {
        store.set(key, String(value));
        for (const w of windows) if (w.label !== label) w.target.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: String(value) }));
      }
    }
    class IDBFactory {
      open(name) { log.push([label, 'open', name]); databases.add(name); return { name }; }
      deleteDatabase(name) { log.push([label, 'delete', name]); databases.delete(name); const request = {}; setTimeout(() => request.onsuccess?.(), 1); return request; }
      async databases() { return [...databases].map(name => ({ name })); }
    }
    const localStorage = new Storage(), indexedDB = new IDBFactory();
    const env = environment(({ store, href, base, globals: { Storage, IDBFactory, DOMException, BroadcastChannel, localStorage, indexedDB } }));
    windows.add({ label, target: env.window });
    env.controller.api.onClose(() => log.push([label, 'closed']));
    env.controller.api.registerWipe(async () => { log.push([label, 'wipe']); indexedDB.deleteDatabase('chronolog-device:p'); indexedDB.deleteDatabase('chronolog-views:p'); });
    return Object.assign(env, { localStorage, indexedDB });
  }
  return { store, databases, log, tab, channels, windows };
}
const heading = env => env.documentElement.replaced?.[1]?.children[0]?.children[0]?.textContent ?? null;
const until = async (predicate, label) => { for (let i = 0; i < 400 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(predicate(), label); };

test('a sibling tab entered through another base closes on the confirming tab\'s close, before any database is deleted, and both end wiped', async () => {
  const page = origin();
  const confirming = (page.tab('a', { href: 'https://page.example/s/key/notes.html', base: '/s/key/' }));
  // The other tab entered through the bare page URL: a different base, the same origin.
  const sibling = page.tab('b', { href: 'https://page.example/', base: '/' });
  const source = owner();
  confirming.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  assert.equal(confirming.controller.api.closed, true);
  await until(() => sibling.controller.api.closed, 'the sibling closed without its own confirmation');
  await until(() => heading(confirming) && heading(sibling), 'both tabs show the removal page');
  assert.equal(heading(sibling), 'This device was removed');
  const firstDelete = page.log.findIndex(entry => entry[1] === 'delete');
  assert.ok(page.log.findIndex(entry => entry[0] === 'b' && entry[1] === 'closed') < firstDelete, `every tab closed before the first delete: ${JSON.stringify(page.log)}`);
  assert.deepEqual([...page.databases], []);
  // A late write in the sibling recreates nothing.
  assert.throws(() => sibling.indexedDB.open('chronolog-views:p'), (/** @type {Error & { code?: string, status?: number }} */ error) => error.name === 'InvalidStateError');
  sibling.localStorage.setItem('tendril-page:p:view', 'late');
  assert.equal(page.store.has('tendril-page:p:view'), false);
  // The runtime keys of both bases are gone; only the removal marker remains.
  assert.deepEqual([...page.store.keys()], [confirming.context.Local.REMOVED_MARKER]);
  assert.equal(JSON.parse(page.store.get(confirming.context.Local.REMOVED_MARKER)).reason, 'removed');
});

/** Milliseconds from this tab's close to its own first registered wipe (its first delete). */
function closeToWipe(env) {
  const times = {};
  env.controller.api.onClose(() => { times.closed ??= performance.now(); });
  env.controller.api.registerWipe(async () => { times.wiped ??= performance.now(); });
  return () => times.wiped - times.closed;
}

test('a tab alone deletes within about 100 ms of its close: no live sibling to wait for', async () => {
  const page = origin();
  const only = (page.tab('a')), elapsed = closeToWipe(only), source = owner();
  only.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await until(() => heading(only), 'wiped');
  assert.ok(elapsed() < 100, `deleted ${elapsed()} ms after the close`);
  assert.ok(elapsed() >= only.context.Local.CLOSE_QUIET_MS - 5, 'the quiet window still catches a message already in flight');
  assert.deepEqual([...page.databases], []);
});

test('with a live sibling, the closing tab waits for its acknowledgement before deleting anything', async () => {
  const page = origin();
  const confirming = (page.tab('a')), sibling = page.tab('b'), elapsed = closeToWipe(confirming);
  await new Promise(resolve => setTimeout(resolve, 20)); // Both tabs have announced themselves.
  // The sibling is slow to acknowledge (a busy main thread).
  const channel = [...page.channels][1], send = channel.postMessage.bind(channel);
  let ackedAt;
  channel.postMessage = data => data.t === 'closed' ? setTimeout(() => { ackedAt = performance.now(); send(data); }, 300) : send(data);
  const source = owner();
  confirming.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await until(() => heading(confirming) && heading(sibling), 'both tabs wiped');
  assert.ok(elapsed() >= 300, `the closer waited for the ack: deleted ${elapsed()} ms after the close`);
  assert.ok(elapsed() < confirming.context.Local.CLOSE_ACK_MAX_MS, 'and deleted once it arrived, before the cap');
  assert.ok(ackedAt !== undefined);
  assert.deepEqual([...page.databases], []);
});

test('a sibling that left (back/forward cache, frozen, closed) is not waited for; it honours the marker when it returns', async () => {
  const page = origin();
  const confirming = page.tab('a'), sibling = page.tab('b'), elapsed = closeToWipe(confirming);
  await new Promise(resolve => setTimeout(resolve, 20));
  // The sibling enters the back/forward cache: it says goodbye and receives nothing while hidden.
  sibling.window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  await new Promise(resolve => setTimeout(resolve, 10));
  const hidden = [...page.channels][1], receive = hidden.onmessage;
  const hiddenWindow = [...page.windows].find(entry => entry.label === 'b');
  hidden.onmessage = null;
  page.windows.delete(hiddenWindow);
  const source = owner();
  confirming.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await until(() => heading(confirming), 'wiped');
  assert.ok(elapsed() < 100, `deleted ${elapsed()} ms after the close`);
  assert.equal(sibling.controller.api.closed, false, 'a cached page runs nothing while hidden');
  hidden.onmessage = receive;
  page.windows.add(hiddenWindow);
  sibling.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  await until(() => sibling.controller.api.closed && heading(sibling), 'the returning sibling closed on the marker');
});

test('a sibling that missed the channel message closes on the removal marker\'s storage event', async () => {
  const page = origin();
  const confirming = page.tab('a');
  const sibling = page.tab('b');
  // The message never reaches the sibling (for example, it was frozen at the time).
  for (const channel of page.channels) if (channel !== [...page.channels][0]) channel.onmessage = null;
  const source = owner();
  confirming.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await until(() => sibling.controller.api.closed && heading(sibling), 'the marker closed and wiped the sibling');
  assert.deepEqual([...page.databases], []);
});

test('a tab opened or reloaded after the wipe boots to the removal page and creates nothing; a sign-in navigation clears the marker', async () => {
  const page = origin();
  const removed = page.tab('a'), source = owner();
  removed.controller.attach(source);
  source.push('admission', { phase: 'removed', selfRemoved: true });
  await until(() => heading(removed), 'wiped');
  // The reload (any base): closed at boot, before the page could open its session.
  page.databases.add('chronolog-views:p');
  const reloaded = (page.tab('a2', { href: 'https://page.example/', base: '/' }));
  assert.equal(reloaded.controller.api.closed, true, 'closed synchronously at boot');
  assert.throws(() => reloaded.indexedDB.open('chronolog-device:p'), (/** @type {Error & { code?: string, status?: number }} */ error) => error.name === 'InvalidStateError');
  await until(() => heading(reloaded), 'the reload shows the removal page');
  assert.equal(heading(reloaded), 'This device was removed');
  assert.deepEqual([...page.databases], [], 'a leftover database is swept');
  // "Open this page again": the sign-in navigation clears the marker, and the next boot opens the app.
  reloaded.context.Local.clearRemovedMarker();
  const reopened = page.tab('a3');
  await settle();
  assert.equal(reopened.controller.api.closed, false);
  assert.equal(heading(reopened), null);
});
