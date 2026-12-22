import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageOrigin, UNIFIED_EXECUTORS } from './unified.mjs';
import { paramsStillValid } from './actions.mjs';
import { EXERCISED } from './invariants.mjs';

test('pageOrigin resolves world.golden.pages[slug].page_url', () => {
  const world = { golden: { pages: { notes: { page_url: 'https://notes--p-1234567890ab.localhost:8790/t/k1/' } } } };
  assert.equal(pageOrigin(world, 'notes'), 'https://notes--p-1234567890ab.localhost:8790');
});

test('branch.encryptedSwitch works when runtime.profiles tabs store Playwright Page objects directly', async () => {
  let hash = '#/items';
  const listeners = new Map();
  const fakePage = {
    isClosed: () => false,
    on: (ev, fn) => listeners.set(ev, fn),
    off: ev => listeners.delete(ev),
    evaluate: async (fn, arg) => {
      const orig = globalThis.location;
      /** @type {any} */ (globalThis).location = { get hash() { return hash; }, set hash(v) { hash = v; } };
      try { return fn(arg); } finally { globalThis.location = orig; }
    },
    waitForTimeout: async () => {},
  };
  const runtime = {
    profiles: new Map([['p1', { tabs: new Map([['t1', fakePage]]) }]]),
    samples: new Map(),
  };
  const res = await UNIFIED_EXECUTORS['branch.encryptedSwitch']({}, runtime, { profile: 'p1', tab: 't1', slug: 'notes', seq: 3 });
  assert.equal(res.skipped, undefined);
  assert.equal(res.restoredHash, true);
  assert.deepEqual(res.violations, []);
  assert.equal(EXERCISED['branch.encryptedSwitch'](res), true);
  assert.equal(listeners.size, 0);
});

test('paramsStillValid validates branch.encryptedSwitch against live profile/tab state', () => {
  const model = {
    profiles: [{ id: 'p1', open: true, online: true, enrolled: ['notes'], tabs: [{ id: 't1', slug: 'notes' }] }],
  };
  assert.equal(paramsStillValid(model, { name: 'branch.encryptedSwitch', params: { profile: 'p1', tab: 't1', slug: 'notes', seq: 1 } }), true);
  assert.equal(paramsStillValid(model, { name: 'branch.encryptedSwitch', params: { profile: 'p1', tab: 'missing', slug: 'notes', seq: 1 } }), false);
});
