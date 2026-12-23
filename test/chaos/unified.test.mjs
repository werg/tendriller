import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
      Object.assign(globalThis, { location: { get hash() { return hash; }, set hash(v) { hash = v; } } });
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

test('log.reconcile asks again through injected faults, and still reports a host that keeps failing', async t => {
  let requests = 0, broken = false;
  const server = createServer((request, response) => {
    requests++;
    if (broken || requests % 3 === 1) { response.writeHead(503).end('chaos: injected failure'); return; }
    const body = JSON.stringify(request.url.endsWith('/info') ? { result: { anchorKeyHex: 'a'.repeat(3904), nowMs: 1 } } : { tier: 'worker', hosting: 'persistent', methods: [] });
    response.writeHead(200, { 'content-length': body.length });
    if (requests % 3 === 2) { response.write(body.slice(0, 5)); setTimeout(() => response.destroy(), 5); } else response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const world = { pages: { notes: { url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/` } } };
  const reconcile = () => UNIFIED_EXECUTORS['log.reconcile'](world, { samples: new Map() }, { slug: 'notes', seq: 0 });
  assert.deepEqual((await reconcile()).violations, []);
  broken = true;
  assert.deepEqual((await reconcile()).violations.map(v => v.invariant), ['log-proof-valid']);
});
