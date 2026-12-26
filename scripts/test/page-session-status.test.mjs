import test from 'node:test';
import { fake } from './helpers/fake.mjs';
import assert from 'node:assert/strict';
import { pageSession } from '../../session/page-session.mjs';

/** A stand-in log session: a status that changes only when `emit` is called, as with pushed notices. */
function fakeLog() {
  const listeners = new Set(), peerListeners = new Set();
  let status = { phase: /** @type {'ready' | 'closed'} */ ('ready'), online: true, pendingOperations: 0, lastSyncAtMs: 5, syncError: null, canAuthor: true };
  let links = [];
  return {
    applicationId: 'app', publicKeyHex: 'ab'.repeat(1952),
    get status() { return status; },
    member: true,
    isMember() { return this.member; },
    onStatus(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(next) { status = { ...status, ...next }; for (const listener of listeners) listener(status); },
    // Chronolog's peer mesh: the session's direct links, one per linked session of a device
    peers: {
      enabled: true,
      list: () => links,
      onChange(listener) { peerListeners.add(listener); return () => peerListeners.delete(listener); },
    },
    link(next) { links = next; for (const listener of peerListeners) listener(links); },
    listeners, peerListeners,
  };
}

test('a page status listener hears the current status first, then each change, and nothing after it stops', async () => {
  const log = fakeLog();
  const session = pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(log));
  const heard = [];
  const stop = session.onStatus(status => heard.push(status));
  assert.equal(heard.length, 0, 'the current status arrives after the subscriber returns, never re-entrantly');
  await Promise.resolve();
  assert.equal(heard.length, 1, 'a ready session that never changes still tells a new listener where it stands');
  assert.equal(heard[0].canAuthor, true);
  assert.equal(heard[0].keyState, 'ready');
  assert.equal(heard[0].extensions.history, 'current');
  // Peers are the devices this one is linked to directly (the log service is not one of them)
  assert.equal(heard[0].connectedPeers, 0);
  assert.equal(heard[0].online, true, 'reaching the host is `online`');
  log.emit({ online: false });
  assert.equal(heard.length, 2);
  assert.deepEqual([heard[1].online, heard[1].connectedPeers], [false, 0]);
  // A link opening is a status change; two sessions (tabs) of one device count once
  const B = 'b'.repeat(64), C = 'c'.repeat(64);
  log.link([{ peer: B, session: 's1' }, { peer: B, session: 's2' }, { peer: C, session: 's1' }]);
  assert.equal(heard.length, 3);
  assert.equal(heard[2].connectedPeers, 2);
  assert.equal(session.status.connectedPeers, 2);
  stop();
  log.emit({ online: true });
  log.link([]);
  assert.equal(heard.length, 3);
  assert.equal(log.listeners.size, 0);
  assert.equal(log.peerListeners.size, 0);
});

test('before the first sync, a page opened offline says so and one opened online is catching up', t => {
  const log = fakeLog(), history = () => pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(log)).status.extensions.history;
  let onLine = false;
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { get onLine() { return onLine; } } });
  t.after(() => before ? Object.defineProperty(globalThis, 'navigator', before) : Reflect.deleteProperty(globalThis, 'navigator'));
  log.emit({ lastSyncAtMs: null, syncError: 'Failed to fetch' });
  assert.equal(history(), 'unknown');
  onLine = true;
  assert.equal(history(), 'catching-up');
  onLine = false;
  log.emit({ lastSyncAtMs: 7, syncError: null });
  assert.equal(history(), 'current', 'a host that answered was synced with, whatever the browser says');
});

test('somebody who visits a page that anyone may read waits for nobody, and somebody it is closed to does', () => {
  const log = fakeLog(), status = () => pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(log)).status;
  log.member = false;
  log.emit({ canAuthor: false, standing: null });
  assert.deepEqual([status().extensions.history, status().keyState], ['current', 'ready']);
  log.emit({ standing: { reads: false, waits: true } });
  assert.deepEqual([status().extensions.history, status().keyState], ['awaiting-admission', 'missing-keys']);
});

test('a session without a mesh, or whose list fails, reports no peers', () => {
  const log = fakeLog();
  delete log.peers;
  assert.equal(pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(log)).status.connectedPeers, 0);
  const broken = fakeLog();
  broken.peers.list = () => { throw Error('closed'); };
  assert.equal(pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(broken)).status.connectedPeers, 0);
});

test('a listener stopped before its first delivery hears nothing', async () => {
  const log = fakeLog();
  const heard = [];
  pageSession(/** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(log)).onStatus(status => heard.push(status))();
  await Promise.resolve();
  assert.deepEqual(heard, []);
});

test('asking a page session which members it has answers as reading them does', () => {
  const log = /** @type {typeof fake<Parameters<typeof pageSession>[0]>} */ (fake)(fakeLog());
  const has = (/** @type {object} */ session) => ['applicationId', 'signals', 'extensions', 'groups', 'isMember', 'nothing'].map(name => name in session);
  assert.deepEqual(has(pageSession(log)), [true, true, false, false, true, false]);
  // An owner's methods sit beside the log session, not on it: a private release asks for them this way
  assert.deepEqual(has(pageSession(log, { extensions: { call: async () => null } })), [true, true, true, true, true, false]);
});
