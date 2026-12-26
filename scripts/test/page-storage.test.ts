import test from 'node:test';
import assert from 'node:assert/strict';
import { createViewStore } from '@chronolog/peer-session';
import type { RuntimeApi } from '../../contract/index.ts';
import { guardStorage, localDataClosed, openPageStorage } from '../../docs/tutorial/shared/helpers/page-storage.ts';
import { liveViewStorage, persistedSnapshot } from '../../docs/tutorial/shared/helpers/persisted-view.ts';
import { registerLifecycleFlush } from '../../docs/tutorial/shared/helpers/diagnostics-panel.ts';
import { mountDevTelemetry } from '../../docs/tutorial/shared/helpers/dev-telemetry.ts';
import { pageElement, untilLocalOpen } from '../../docs/tutorial/shared/helpers/page-element.ts';
import { fake } from './helpers/fake.ts';

// The starter's local write paths stop for good once this page's local data closes
// (`tendril.local.closed`: a confirmed removal or "Sign out and remove"), and the removal
// wipe deletes every key the page stored. See docs/LOCAL_FIRST.md.

interface FakeWebStorage {
  map: Map<string, string>;
  writes: string[];
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function webStorage(entries: [string, string][] = []): FakeWebStorage {
  const map = new Map(entries);
  const writes: string[] = [];
  return {
    map,
    writes,
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem(key, value) { writes.push(key); map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

function runtime() {
  const wipes: (() => unknown)[] = [];
  const listeners: (() => unknown)[] = [];
  const local = {
    closed: false,
    registerWipe(wipe: () => unknown) { wipes.push(wipe); return () => {}; },
    onClose(listener: () => unknown) { if (local.closed) listener(); else listeners.push(listener); return () => {}; },
  };
  return {
    local,
    async remove() {
      local.closed = true;
      for (const listener of listeners) listener();
      for (const wipe of wipes) await wipe();
    },
  };
}

/** The same page as the whole runtime: deliberately partial, only `local` is read. */
const asRuntime = (page: object): RuntimeApi => page as RuntimeApi;

interface StorageGlobals {
  localStorage?: Storage;
  sessionStorage?: Storage;
  document?: Document;
  window?: EventTarget;
  tendril?: unknown;
}

const globals = globalThis as unknown as StorageGlobals;

const reference = { applicationId: 'a'.repeat(64), author: 'b'.repeat(3904), operationId: 'op-1', opId: 'c'.repeat(64) };

test('after the wipe starts, view store drafts and retained operations never touch storage, and the wipe removes every page key', async t => {
  const local = webStorage([['unrelated', 'kept']]);
  const tab = webStorage();
  globals.localStorage = fake<Storage>(local);
  globals.sessionStorage = fake<Storage>(tab);
  t.after(() => { delete globals.localStorage; delete globals.sessionStorage; });
  const page = runtime();
  const { storage, viewId, persistent } = openPageStorage({ profileId: 'profile-1', runtime: page });
  assert.equal(persistent, true);
  assert.equal(tab.getItem('tendril-page:profile-1:view'), viewId);
  const store = createViewStore({ storage, applicationId: reference.applicationId, profileId: 'profile-1', viewId });
  store.writeDraft({ text: 'before' }, 'editor');
  store.retainOperation(reference, { text: 'before' });
  storage.setItem('admission:seen', '[]');
  assert.deepEqual(store.readDraft('editor'), { text: 'before' });
  assert.ok([...local.map.keys()].filter(key => key !== 'unrelated').every(key => key.startsWith('tendril-page:profile-1:')), 'every page key is in the profile namespace');

  await page.remove();
  assert.equal(localDataClosed(page), true);
  const writes = local.writes.length;
  store.writeDraft({ text: 'after' }, 'editor');
  store.writeDraft({ text: 'after' }, 'drafts');
  store.retainOperation({ ...reference, operationId: 'op-2', opId: 'd'.repeat(64) }, { text: 'after' });
  storage.setItem('admission:seen', '["x"]');
  assert.equal(local.writes.length, writes, 'no write reaches localStorage after the close');
  assert.equal(store.readDraft('editor'), null);
  assert.deepEqual([...local.map.keys()], ['unrelated'], 'the wipe removed drafts, retained operations and page view state');
  assert.equal(tab.getItem('tendril-page:profile-1:view'), null, 'and this tab\'s view id');
});

test('a page opened after the close neither writes its view id nor fails without browser storage', t => {
  const page = runtime();
  page.local.closed = true;
  const tab = webStorage();
  globals.localStorage = fake<Storage>(webStorage());
  globals.sessionStorage = fake<Storage>(tab);
  t.after(() => { delete globals.localStorage; delete globals.sessionStorage; });
  openPageStorage({ profileId: 'profile-2', runtime: page });
  assert.deepEqual(tab.writes, []);
  delete globals.localStorage;
  delete globals.sessionStorage;
  const volatile = openPageStorage({ profileId: 'profile-3', runtime: runtime() });
  assert.equal(volatile.persistent, false);
  volatile.storage.setItem('k', 'v');
  assert.equal(volatile.storage.getItem('k'), 'v');
});

test('after the close, reads answer their fallback even when browser storage itself throws', async () => {
  const page = runtime();
  const broken: Storage = {
    get length() { return assert.fail('gone'); },
    key() { throw Error('gone'); },
    getItem() { throw Error('gone'); },
    setItem() { throw Error('gone'); },
    removeItem() { throw Error('gone'); },
    clear() { throw Error('gone'); },
  };
  const storage = guardStorage(broken, { runtime: page });
  assert.throws(() => storage.getItem('k'), /gone/, 'before the close, a storage failure is the page\'s to handle');
  await page.remove();
  assert.equal(storage.getItem('k'), null);
  assert.equal(storage.key(0), null);
  assert.equal(storage.length, 0);
  storage.setItem('k', 'v');
  storage.removeItem('k');
  const store = createViewStore({ storage, applicationId: reference.applicationId, profileId: 'profile-4', viewId: 'view-4' });
  assert.equal(store.readDraft('editor'), null);
});

test('pageElement finds nothing as null until the close, then a detached stand-in; untilLocalOpen holds a closed page', async t => {
  const page = runtime();
  const created: { tag: string; isConnected: boolean }[] = [];
  globals.document = fake<Document>({
    querySelector: (selector: string) => (selector === '#here' ? { id: 'here' } : null),
    createElement(tag: string) { const element = { tag, isConnected: false }; created.push(element); return element; },
  });
  t.after(() => { delete globals.document; });
  assert.deepEqual(pageElement('#here', { runtime: asRuntime(page) }), { id: 'here' });
  assert.equal(pageElement('#gone', { runtime: asRuntime(page) }), null);
  assert.equal(await Promise.race([untilLocalOpen({ runtime: asRuntime(page) }).then(() => 'open'), new Promise(resolve => setTimeout(resolve, 20, 'held'))]), 'open');
  await page.remove();
  const standIn = pageElement('#gone', { runtime: asRuntime(page) }) as HTMLElement & { tag: string; value: string };
  assert.equal(standIn.tag, 'input');
  standIn.value = 'late';
  standIn.textContent = 'late';
  assert.equal(created.length, 1);
  assert.equal(await Promise.race([untilLocalOpen({ runtime: asRuntime(page) }).then(() => 'open'), new Promise(resolve => setTimeout(resolve, 20, 'held'))]), 'held');
});

test('guardStorage passes writes through until the close, then drops them', () => {
  const page = runtime();
  const base = webStorage();
  const guarded = guardStorage(base, { runtime: page });
  guarded.setItem('a', '1');
  page.local.closed = true;
  guarded.setItem('b', '2');
  assert.deepEqual(base.writes, ['a']);
  assert.equal(guarded.getItem('a'), null);
  assert.equal(guarded.length, 0);
});

test('closed live-view snapshot storage neither reads nor writes IndexedDB', async t => {
  // No IndexedDB in Node: touching the database would reject.
  const previous = globals.tendril;
  globals.tendril = { local: { closed: true } };
  t.after(() => { globals.tendril = previous; });
  const snapshots = liveViewStorage('profile-closed');
  assert.equal(await snapshots.getItem('tendril-live:notes:p'), null);
  await snapshots.setItem('tendril-live:notes:p', '{}');
  assert.equal(await persistedSnapshot('tendril-live:notes:p', 'profile-closed'), null);
});

test('lifecycle flushes and dev telemetry stop once local data closes', async t => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  const window = new EventTarget();
  Object.assign(globalThis, { document, window });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'window'); });
  const page = runtime();
  let flushes = 0;
  registerLifecycleFlush(() => { flushes++; }, { runtime: asRuntime(page) });
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(flushes, 1);

  const sent: unknown[] = [];
  const session = {
    status: { connectedPeers: 1 },
    onStatus: () => () => {},
    signals: { async send(_topic: string, payload: unknown) { sent.push((payload as { kind: unknown }).kind); }, async *subscribe() {} },
  };
  const telemetry = mountDevTelemetry({ session, runtime: asRuntime({ ...page, errors: { on: () => () => {}, list: () => [] } }), captureConsoleError: false });
  await new Promise(resolve => setImmediate(resolve));
  const before = sent.length;
  assert.ok(before > 0);

  await page.remove();
  window.dispatchEvent(new Event('pagehide'));
  document.dispatchEvent(new Event('visibilitychange'));
  telemetry.sendSnapshot();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(flushes, 1, 'no flush after the close');
  assert.equal(sent.length, before, 'no telemetry after the close');
});
