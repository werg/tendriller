// Working offline on a page log (kit helpers/network-status.mjs): writes made while this device
// cannot reach the host wait here, appear for the others only after it reconnects, and both
// devices then hold the same state; the tally says how many changes the reconnect sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncTally, networkSummary, pauseHostSync } from '../../docs/tutorial/shared/helpers/network-status.mjs';
import { pageLogHost } from './page-log-fixture.mjs';

const PAGE = { imports: { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload] }; } };' }, topics: { notes: { module: 'app/notes', initialState: [] } } };
const texts = app => (app.topic('notes') ?? []).map(note => note?.text).sort();

test('writes made offline wait on the device, reach the other member after reconnecting, and both end with the same state', { timeout: 110_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  // A real cut: every call this device makes to the host fails as a fetch does offline
  const cut = { off: false, tried: 0 };
  const cuttable = fetch => async (input, init) => {
    if (cut.off) { cut.tried++; throw new TypeError('Failed to fetch'); }
    return fetch(input, init);
  };
  const a = await host.open({ ...PAGE, wrapFetch: cuttable });
  const b = await host.open({ ...PAGE, account: 'agent:b' });
  await host.syncAll();

  const tally = createSyncTally();
  cut.off = true;
  await pauseHostSync(a.app, true);
  for (const text of ['one', 'two', 'three']) await a.app.submit({ updates: [{ topic: 'notes', input: { text } }] });
  await (await b.app.submit({ updates: [{ topic: 'notes', input: { text: 'from b' } }] })).materialized();
  // A sees its own writes at once; they wait for the host
  assert.deepEqual(texts(a.app), ['one', 'three', 'two']);
  assert.equal(a.app.status.online, false);
  assert.equal(a.app.status.pendingOperations, 3);
  assert.equal(tally.update({ online: false, pending: a.app.status.pendingOperations }), null);
  const offline = networkSummary({ browserOnline: false, pending: a.app.status.pendingOperations });
  assert.equal(offline.label, 'Offline · 3 changes waiting');
  // The nearest refusal: nothing reached the host, so B does not have them
  await a.app.sync().catch(() => {});
  await b.app.sync();
  assert.deepEqual(texts(b.app), ['from b']);

  // Reconnect: the waiting writes go out, and A gets B's
  cut.off = false;
  await pauseHostSync(a.app, false);
  await host.syncAll();
  assert.equal(a.app.status.pendingOperations, 0);
  assert.deepEqual(tally.update({ online: true, pending: a.app.status.pendingOperations }), { synced: 3 });
  assert.equal(tally.update({ online: true, pending: 0 }), null, 'the tally reports a reconnect once');
  assert.deepEqual(texts(a.app), ['from b', 'one', 'three', 'two']);
  assert.deepEqual(a.app.topic('notes'), b.app.topic('notes'), 'both members fold the same state in the same order');
});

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
  const paused = networkSummary({ people, links: [{ peer: 'a' }], meshEnabled: true, hostOnline: false, pending: 1 });
  assert.equal(paused.label, 'Host paused · 1 change waiting');
  assert.match(paused.detail, /direct link stays open/u);
  assert.doesNotMatch(networkSummary({ people }).detail, /encrypted|public/u);
  assert.match(networkSummary({ hostCanRead: true }).detail, /anyone with the link can read/u);
  assert.match(networkSummary({ hostCanRead: false }).detail, /cannot read/u);
});
