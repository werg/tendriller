import test from 'node:test';
import assert from 'node:assert/strict';
import { pageSession } from '../../session/page-session.mjs';

/** A stand-in log session: a status that changes only when `emit` is called, as with pushed notices. */
function fakeLog() {
  const listeners = new Set(), peerListeners = new Set();
  let status = { phase: 'ready', online: true, pendingOperations: 0, lastSyncAtMs: 5, syncError: null, canAuthor: true };
  let links = [];
  return {
    applicationId: 'app', publicKeyHex: 'ab'.repeat(1952),
    get status() { return status; },
    isMember: () => true,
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
  const session = pageSession(log);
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

test('a session without a mesh, or whose list fails, reports no peers', () => {
  const log = fakeLog();
  delete log.peers;
  assert.equal(pageSession(log).status.connectedPeers, 0);
  const broken = fakeLog();
  broken.peers.list = () => { throw Error('closed'); };
  assert.equal(pageSession(broken).status.connectedPeers, 0);
});

test('a listener stopped before its first delivery hears nothing', async () => {
  const log = fakeLog();
  const heard = [];
  pageSession(log).onStatus(status => heard.push(status))();
  await Promise.resolve();
  assert.deepEqual(heard, []);
});
