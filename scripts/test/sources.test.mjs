// test-cache: never (timers and windows)
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveView } from '@chronolog/peer-session';
import { openSources } from '../../docs/tutorial/shared/helpers/sources.mjs';
import { pageSources } from '../../tools/cli/lib/page-config.mjs';
import { HOME, SERVICE, TRIPS, fakeBrowser, fakeNamlu, until } from './helpers/fake-namlu.mjs';

/** What a build writes into configuration.json for a page that works with three Spaces. */
const sources = pageSources({ trips: { space: 'trips', rights: 'write', why: 'Who has booked what' }, home: { space: HOME, why: 'Who is in' }, garden: { space: 'plants', why: 'What grows where' } }, SERVICE);
/** @param {import('node:test').TestContext} t */
function device(t, server = fakeNamlu(), browser = fakeBrowser(server)) {
  const tab = browser.tab();
  const { trips, home, garden } = openSources({ applicationId: 'app', namlu: SERVICE, sources }, { platform: tab.platform });
  t.after(() => { for (const one of [trips, home, garden]) one.close(); });
  return { server, browser, tab, trips, home, garden };
}
const kept = () => { const items = new Map(); return { getItem: async key => items.get(key) ?? null, setItem: async (key, value) => void items.set(key, value) }; };
function show(t, session, storage) {
  const seen = [];
  let live = false;
  void storage.getItem('rows').then(raw => {
    if (raw && !live) seen.push([JSON.parse(raw).value.length, true]);
  });
  const view = createLiveView(session, (/** @type {any} */ read) => read.sql`select * from trips.bookings`, { onError: () => {} });
  view.subscribe(({ value, stale }) => {
    live = true;
    seen.push([value.length, stale === true]);
    if (!stale) void storage.setItem('rows', JSON.stringify({ value }));
  });
  t.after(() => view.close());
  return seen;
}

test('a new device gets in alone: it signs in at Namlu, and every source it may use is there', async t => {
  const { server, trips, home, garden } = device(t);
  server.without = ['garden'];
  assert.deepEqual([trips, home, garden].map(one => one.isMember()), [false, false, false]);
  assert.equal(server.log.length, 0, 'nothing is asked before the person clicks');
  const seen = show(t, trips, kept());
  await trips.join();
  assert.deepEqual([trips, home, garden].map(one => one.isMember()), [true, true, false]);
  assert.deepEqual([trips.id, trips.rights, home.id, home.rights], [TRIPS, 'write', HOME, 'read']);
  await until(() => seen.length > 0);
  assert.deepEqual(seen[0], [1, false]);
  assert.equal(server.authorizeRequests.length, 1, 'one window for all');
});

test('what was saved shows first, and a source that hangs or is not allowed holds up no other', async t => {
  const first = device(t);
  first.server.without = ['garden'];
  await first.trips.join();
  const storage = kept();
  const before = show(t, first.trips, storage);
  await until(() => before.length > 0);
  await until(async () => await storage.getItem('rows') !== null);

  // The next visit: the Space `trips` does not answer
  let answer = () => {};
  first.server.rows[HOME] = [{ id: 7 }, { id: 8 }];
  const fetch = first.server.fetch;
  first.server.fetch = async (input, init) => {
    if (String(input).includes(`/spaces/${TRIPS}/query`)) await new Promise(resolve => { answer = () => resolve(undefined); });
    return fetch(input, init);
  };
  const { trips, home, garden } = device(t, first.server, first.browser);
  const slow = show(t, trips, storage), quick = show(t, home, kept()), never = show(t, garden, kept());
  await until(() => slow.length > 0 && quick.length > 0);
  assert.deepEqual(slow, [[1, true]], 'the saved rows, marked as old');
  assert.deepEqual(quick, [[2, false]]);
  assert.deepEqual(never, []);
  assert.equal(garden.status.extensions.history, 'awaiting-admission');
  answer();
  await until(() => slow.length > 1);
  assert.deepEqual(slow.at(-1), [1, false]);
});

test('a page with only its own log loads nothing of this', async () => {
  const kit = new URL('../../docs/tutorial/shared/', import.meta.url);
  // The kit's barrel, which pages import, and the Worker's helper
  for (const start of ['index.mjs', 'helpers/page-worker.mjs']) {
    const loaded = new Set(), queue = [new URL(start, kit).href];
    for (const href of queue) {
      if (loaded.has(href)) continue;
      loaded.add(href);
      const text = await readFile(new URL(href), 'utf8');
      for (const [, from] of text.matchAll(/^(?:import|export)\s[^;]*?from\s*'(\.[^']+)'/gmu)) queue.push(new URL(from, href).href);
      for (const [, from] of text.matchAll(/^import\s*'(\.[^']+)'/gmu)) queue.push(new URL(from, href).href);
    }
    assert.ok(loaded.size > 1);
    assert.deepEqual([...loaded].filter(href => /\/helpers\/(sources|namlu|namlu-space)\.mjs$/u.test(href)), [], start);
  }
  assert.deepEqual(openSources(/** @type {any} */ ({ applicationId: 'app' })), {});
});
