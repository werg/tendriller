// The network indicator and Go offline (kit helpers/network-status.mjs), pure: the tally of a
// reconnect, the indicator's words from what the session reports, and the pause through
// session.network (never a stand-in). offline-sync.test.mjs runs a real offline session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canPauseNetwork, createSyncTally, networkSummary, pauseNetwork } from '../../docs/tutorial/shared/helpers/network-status.mjs';

test('the tally waits for every waiting write, and a reconnect with nothing waiting reports nothing', () => {
  const tally = createSyncTally();
  assert.equal(tally.update({ online: true, pending: 2 }), null, 'online writes in flight are not a reconnect');
  assert.equal(tally.update({ online: true, pending: 0 }), null);
  assert.equal(tally.update({ online: false, pending: 0 }), null);
  assert.equal(tally.update({ online: true, pending: 0 }), null, 'nothing waited');
  tally.update({ online: false, pending: 1 });
  tally.update({ online: false, pending: 4 });
  assert.equal(tally.waiting, 4);
  assert.equal(tally.update({ online: true, pending: 2 }), null, 'two still on their way');
  assert.deepEqual(tally.update({ online: true, pending: 0 }), { synced: 4 });
});

test('the indicator says what the session reports, and claims nothing about reading it does not know', () => {
  const people = [{ device: 'a' }, { device: 'b' }];
  assert.equal(networkSummary({ people, links: [{ peer: 'a' }, { peer: 'b' }], meshEnabled: true }).label, 'Direct to 2 people');
  const mixed = networkSummary({ people, links: [{ peer: 'a' }], meshEnabled: true });
  assert.deepEqual([mixed.state, mixed.label, mixed.direct, mixed.relayed], ['mixed', 'Direct to 1 of 2', 1, 1], 'only people with a link count as direct');
  assert.match(mixed.detail, /host passes changes and live cursors on/u);
  assert.equal(networkSummary({ people, meshEnabled: false }).state, 'relay');
  assert.equal(networkSummary({}).label, 'Just you');
  // An older session without status.network: host sync off from status.online
  const hostOff = networkSummary({ people, links: [{ peer: 'a' }], meshEnabled: true, hostOnline: false, pending: 1 });
  assert.deepEqual([hostOff.state, hostOff.label], ['host-off', 'Host sync off · 1 change waiting']);
  assert.match(hostOff.detail, /direct link stays open/u);
  assert.doesNotMatch(networkSummary({ people }).detail, /encrypted|public/u);
  assert.match(networkSummary({ hostCanRead: true }).detail, /anyone with the link can read/u);
  assert.match(networkSummary({ hostCanRead: false }).detail, /keeps no key/u);
});

test('pausing takes the page off the network through session.network, and the indicator says what the status says', async () => {
  const calls = [];
  let network = 'online';
  const session = {
    network: { pause: async () => { calls.push('pause'); network = 'paused'; }, resume: async () => { calls.push('resume'); network = 'online'; } },
    setOnline: async online => { calls.push(['setOnline', online]); },
  };
  assert.equal(canPauseNetwork(session), true);
  await pauseNetwork(session, true);
  const people = [{ device: 'a' }, { device: 'b' }];
  const paused = networkSummary({ people, links: [], meshEnabled: true, network, hostOnline: false, signalStream: false, pending: 2 });
  assert.deepEqual([paused.state, paused.label], ['paused', 'Paused · 2 changes waiting'], 'paused takes the page off the network');
  assert.match(paused.detail, /off the network: no direct links, no host and no live cursors/u);
  assert.doesNotMatch(paused.detail, /reconnecting/u, 'a pause is not a reconnect');
  await pauseNetwork(session, false);
  assert.deepEqual(calls, ['pause', 'resume'], 'the session pauses itself; nothing stands in for it');
  // status.network wins over status.online, and setOnline(false) is host sync only
  assert.equal(networkSummary({ people, links: [{ peer: 'a' }], meshEnabled: true, network: 'offline', hostOnline: true, pending: 1 }).label, 'Host sync off · 1 change waiting');
  // The signal stream: live cursors from people no link reaches wait for it
  assert.match(networkSummary({ people, links: [{ peer: 'a' }], meshEnabled: true, network: 'online', signalStream: false }).detail, /Live cursors are reconnecting/u);
  assert.doesNotMatch(networkSummary({ people, links: [{ peer: 'a' }, { peer: 'b' }], meshEnabled: true, network: 'online', signalStream: false }).detail, /reconnecting/u, 'direct links carry the cursors');
});

test('a session without network.pause is refused, never faked with setOnline', async () => {
  const calls = [];
  const older = { network: null, setOnline: async online => { calls.push(online); }, sync: async () => {} };
  assert.equal(canPauseNetwork(older), false, 'an older session cannot pause');
  await assert.rejects(pauseNetwork(older, true), error => /** @type {Error & { code?: string }} */ (error).code === 'NETWORK_PAUSE_UNAVAILABLE', 'an older session cannot pause');
  assert.deepEqual(calls, [], 'no stand-in: host sync is left as it was');
});
