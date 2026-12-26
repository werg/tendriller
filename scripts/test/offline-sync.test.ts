// Working offline on a page log (kit helpers/network-status.ts): writes made while this device
// cannot reach the host wait here, appear for the others only after it reconnects, and both
// devices then hold the same state; the tally says how many changes the reconnect sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncTally, networkSummary } from '../../docs/tutorial/shared/helpers/network-status.ts';
import { pageLogHost } from './page-log-fixture.ts';
import type { TestPage } from './helpers/log-page-host.ts';

const PAGE = {
  imports: { 'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload] }; } };' },
  topics: { notes: { module: 'app/notes', initialState: [] } },
};
const texts = (app: TestPage['app']): (string | undefined)[] => ((app.topic('notes') ?? []) as { text?: string }[]).map(note => note?.text).sort();

test('writes made offline wait on the device, reach the other member after reconnecting, and both end with the same state', { timeout: 110_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  // A real cut: every call this device makes to the host fails as a fetch does offline
  const cut = { off: false, tried: 0 };
  const cuttable = (fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (cut.off) { cut.tried++; throw new TypeError('Failed to fetch'); }
      return fetchFn(input, init);
    };
  const a = await host.open({ ...PAGE, wrapFetch: cuttable });
  const b = await host.open({ ...PAGE, account: 'agent:b' });
  await host.syncAll();

  const tally = createSyncTally();
  cut.off = true;
  await a.app.setOnline(false);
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
  await a.app.setOnline(true);
  await a.app.sync();
  await host.syncAll();
  assert.equal(a.app.status.pendingOperations, 0);
  assert.deepEqual(tally.update({ online: true, pending: a.app.status.pendingOperations }), { synced: 3 });
  assert.equal(tally.update({ online: true, pending: 0 }), null, 'the tally reports a reconnect once');
  assert.deepEqual(texts(a.app), ['from b', 'one', 'three', 'two']);
  assert.deepEqual(a.app.topic('notes'), b.app.topic('notes'), 'both members fold the same state in the same order');
});
