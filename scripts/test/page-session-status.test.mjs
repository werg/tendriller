import test from 'node:test';
import assert from 'node:assert/strict';
import { pageSession } from '../../session/page-session.mjs';

/** A stand-in log session: a status that changes only when `emit` is called, as with pushed notices. */
function fakeLog() {
  const listeners = new Set();
  let status = { phase: 'ready', online: true, pendingOperations: 0, lastSyncAtMs: 5, syncError: null, canAuthor: true };
  return {
    applicationId: 'app', publicKeyHex: 'ab'.repeat(1952),
    get status() { return status; },
    isMember: () => true,
    onStatus(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(next) { status = { ...status, ...next }; for (const listener of listeners) listener(status); },
    listeners,
  };
}

test('a page status listener hears the current status first, then each change, and nothing after it stops', async () => {
  const log = fakeLog();
  const session = pageSession(log);
  const heard = [];
  const stop = session.onStatus(status => heard.push(status));
  assert.equal(heard.length, 0, 'the current status arrives after the subscriber returns, never re-entrantly');
  await Promise.resolve();
  assert.equal(heard.length, 1, 'a ready session that never changes still tells a new listener where it stands');
  assert.equal(heard[0].canAuthor, true);
  assert.equal(heard[0].keyState, 'ready');
  assert.equal(heard[0].extensions.history, 'current');
  // The page's log service is the session's one peer: 1 while it is reached, 0 offline
  assert.equal(heard[0].connectedPeers, 1);
  log.emit({ online: false });
  assert.equal(heard.length, 2);
  assert.equal(heard[1].connectedPeers, 0);
  stop();
  log.emit({ online: true });
  assert.equal(heard.length, 2);
  assert.equal(log.listeners.size, 0);
});

test('a listener stopped before its first delivery hears nothing', async () => {
  const log = fakeLog();
  const heard = [];
  pageSession(log).onStatus(status => heard.push(status))();
  await Promise.resolve();
  assert.deepEqual(heard, []);
});
