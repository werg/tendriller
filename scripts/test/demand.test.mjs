import test from 'node:test';
import assert from 'node:assert/strict';
import { demandExtensions } from '../../docs/tutorial/shared/helpers/demand-worker.mjs';
import { canPrefetch, costsSince, createDemand, parseVerifyPolicy, policyPicks, prefetchOnIntent, savesData, sessionDemand, setVerifyPolicy, verifyPolicy, whileShown } from '../../docs/tutorial/shared/helpers/demand.mjs';

const memoryStorage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const fakeDocument = () => {
  const listeners = new Set();
  return { visibilityState: 'visible', addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
    hide() { this.visibilityState = 'hidden'; for (const fn of listeners) fn(); }, show() { this.visibilityState = 'visible'; for (const fn of listeners) fn(); } };
};
/** A session with Chronolog's demand API, recording what the page asked of it. */
const nativeSession = () => {
  const log = [];
  return { log,
    demand: {
      observe: target => { log.push(['observe', target.topic]); return { act: () => log.push(['act', target.topic]), release: () => log.push(['release', target.topic]) }; },
      verify: async target => { log.push(['verify', target.topic]); return { verified: 3, overturned: 0 }; },
    },
    attestation: target => ({ claimed: 3, verified: 0, claimers: ['ada'], topic: target.topic }),
    costs: () => ({ fetches: 2, bytes: 100, instantiations: 0, executedSteps: 0, trustedSteps: 3 }),
  };
};

test('a view materializes only while shown on a shown page, and holds a lease on its target only then', () => {
  const document = fakeDocument();
  const session = nativeSession();
  const demand = createDemand({ session, document, policy: () => 'never' });
  const log = [];
  const view = demand.view('notes', { target: { topic: 'notes' }, pid: 'p1' });
  view.materialize(() => { log.push('open'); return () => log.push('close'); });
  assert.deepEqual(log, [], 'a view nobody shows loads nothing');
  assert.deepEqual(session.log, [], 'and asks the session for nothing');
  view.set({ visible: true });
  assert.deepEqual(log, ['open']);
  assert.deepEqual(session.log, [['observe', 'notes']]);
  assert.deepEqual([...demand.shown('pid')], ['p1']);
  view.set({ visible: true });
  assert.deepEqual(log, ['open'], 'showing a shown view again opens nothing more');
  view.set({ interacting: true });
  assert.deepEqual(session.log, [['observe', 'notes'], ['act', 'notes']], 'acting on the view acts on its lease');
  view.set({ interacting: false });
  document.hide();
  assert.deepEqual(log, ['open', 'close'], 'a background tab materializes nothing');
  assert.deepEqual(session.log.at(-1), ['release', 'notes'], 'and holds no lease');
  assert.deepEqual([...demand.shown('pid')], []);
  document.show();
  assert.deepEqual(log, ['open', 'close', 'open']);
  assert.deepEqual(session.log.at(-1), ['observe', 'notes']);
  view.close();
  assert.deepEqual(log, ['open', 'close', 'open', 'close']);
  assert.deepEqual(session.log.at(-1), ['release', 'notes']);
  assert.equal(demand.get('notes'), null);
});

test('this device runs others\' steps only when its user acts or the policy picks them; Verify reaches the session and the app', async () => {
  const storage = memoryStorage();
  const session = nativeSession();
  const demand = createDemand({ session, document: fakeDocument(), policy: () => verifyPolicy({ storage, root: null }) });
  const view = demand.view('chess', { target: { topic: 'wm' } });
  view.set({ visible: true });
  const points = Array.from({ length: 400 }, (_, i) => ({ id: `point-${i}` }));
  assert.equal(points.filter(p => view.executes(p)).length, 0, 'seeing a step does not run it');
  view.set({ interacting: true });
  assert.ok(points.every(p => view.executes(p)), 'the user acting on the view runs it here');
  view.set({ interacting: false });
  setVerifyPolicy('sample', { storage });
  assert.deepEqual(verifyPolicy({ storage, root: null }), { sample: 20 });
  const sampled = points.filter(p => view.executes(p)).map(p => p.id);
  assert.equal(sampled.length, 21, 'a sampled audit re-runs about 1 in 20 (21 of these 400)');
  assert.deepEqual(points.filter(p => policyPicks(p, { sample: 20 })).map(p => p.id), sampled, 'the pick is stable per step');
  assert.notDeepEqual(points.filter(p => policyPicks(p, { sample: 20, seed: 'bob' })).map(p => p.id), sampled, 'another seed audits other steps');
  setVerifyPolicy('always', { storage });
  assert.ok(points.every(p => view.executes(p)));
  assert.throws(() => setVerifyPolicy('sometimes', { storage }), TypeError);
  assert.equal(parseVerifyPolicy('sample:5').sample, 5);
  assert.equal(verifyPolicy({ storage: memoryStorage(), root: { dataset: { verify: 'always' } } }), 'always', 'the page may ask for every step');
  assert.equal(verifyPolicy({ storage: memoryStorage(), root: { dataset: { verify: 'bogus' } } }), 'never', 'nothing set: signed steps are shown, not run again');

  let replayed = 0;
  view.onVerify(async () => { replayed++; return 'matched'; });
  assert.deepEqual(await view.verify(), { session: { verified: 3, overturned: 0 }, apps: ['matched'] });
  assert.equal(replayed, 1);
  assert.deepEqual(session.log.filter(([kind]) => kind === 'verify'), [['verify', 'wm']]);
  assert.deepEqual(view.attestation().claimers, ['ada']);
  const costs = await demand.costs();
  assert.equal(costs.trustedSteps, 3);
  assert.equal(costs.foldedFacts, null, 'a counter the session does not report is null, not zero');
});

test('without the session API the stand-in keeps leases here and reads costs from the page Worker', async () => {
  const calls = [];
  // A page Worker whose Chronolog has no demand model
  const session = { extensions: { call: async (method, args) => {
    calls.push(method);
    if (method.startsWith('demand.')) throw Object.assign(new Error('DEMAND_UNAVAILABLE'), { code: 'DEMAND_UNAVAILABLE' });
    return { instantiations: 1, fetches: 4, bytes: 10, nodes: 2, checkpointBytes: 0, executedSteps: null, trustedSteps: null };
  } } };
  const backend = sessionDemand(session);
  assert.equal(backend.native, 'worker', 'it asks the Worker first');
  const demand = createDemand({ session, document: fakeDocument(), policy: () => 'never' });
  const view = demand.view('term', { target: { topic: 'procs' } });
  view.set({ visible: true, interacting: true });
  assert.deepEqual(await view.verify(), { session: { verified: 0, overturned: 0 }, apps: [] });
  assert.equal(await view.attestation(), null, 'unknown until the session tells');
  await new Promise(r => setTimeout(r, 0));
  const before = await demand.costs();
  assert.deepEqual(calls.filter(m => m === 'lazy.counters'), ['lazy.counters'], 'costs fall back to the Worker\'s lazy counters');
  assert.equal(before.fetches, 4);
  assert.equal(before.verifiedSteps, null);
  assert.deepEqual(costsSince({ fetches: 1, bytes: 4 }, { fetches: 4, bytes: 10 }).fetches, 3);
  assert.equal(costsSince({ fetches: 1 }, { fetches: 4 }).bytes, null);
  assert.equal((await sessionDemand(null).costs()).fetches, null, 'no session: nothing counted');
});

test('a prefetch needs intent, a known size within the bound, and no data saver', async () => {
  assert.equal(canPrefetch({ bytes: 180_000, visible: true, connection: {} }), true);
  assert.equal(canPrefetch({ bytes: 600 * 1024, visible: true, connection: {} }), false, 'more than 512 KiB waits for the open');
  assert.equal(canPrefetch({ bytes: undefined, visible: true, connection: {} }), false, 'an unknown size waits for the open');
  assert.equal(canPrefetch({ bytes: 1000, visible: false, connection: {} }), false, 'a hidden page prefetches nothing');
  assert.equal(canPrefetch({ bytes: 1000, visible: true, connection: { saveData: true } }), false);
  assert.equal(savesData({ effectiveType: '2g' }), true);
  const target = () => { const l = {}; return { addEventListener: (t, fn) => { l[t] = fn; }, removeEventListener: t => { delete l[t]; }, fire: t => l[t]?.() }; };
  const button = target();
  let loads = 0;
  prefetchOnIntent(button, () => { loads++; }, { bytes: 1000, delayMs: 5, connection: {} });
  button.fire('pointerenter');
  button.fire('pointerleave');
  await new Promise(r => setTimeout(r, 15));
  assert.equal(loads, 0, 'a pointer passing over is not intent');
  button.fire('focus');
  await Promise.resolve();
  assert.equal(loads, 1);
  button.fire('focus');
  await Promise.resolve();
  assert.equal(loads, 1, 'an intent prefetch runs once');
  const saver = target();
  prefetchOnIntent(saver, () => { loads++; }, { bytes: 1000, connection: { saveData: true } });
  saver.fire('focus');
  await Promise.resolve();
  assert.equal(loads, 1, 'data saver skips the prefetch');
});

test('a live view source paused in a background tab re-derives nothing there and catches up once when shown', () => {
  const doc = { hidden: false, listeners: new Set(), addEventListener(_, fn) { this.listeners.add(fn); }, removeEventListener(_, fn) { this.listeners.delete(fn); } };
  let emit;
  const session = { readView: async () => 'view', onStatus: () => () => {}, onChange: fn => { emit = fn; return () => { emit = null; }; } };
  const seen = [];
  const stop = whileShown(session, { document: doc }).onChange(change => seen.push(change.kind));
  emit({ kind: 'forward' });
  assert.deepEqual(seen, ['forward']);
  doc.hidden = true;
  emit({ kind: 'forward' }); emit({ kind: 'forward' }); emit({ kind: 'forward' });
  assert.deepEqual(seen, ['forward'], 'hidden: no re-derivation');
  doc.hidden = false;
  for (const fn of doc.listeners) fn();
  assert.deepEqual(seen, ['forward', 'resume'], 'shown: one catch-up for all of them');
  for (const fn of doc.listeners) fn();
  assert.equal(seen.length, 2, 'and only once');
  stop();
  assert.equal(emit, null);
  assert.equal(doc.listeners.size, 0);
});

test('a page reaches the leases, Verify and costs of the session in its Worker', async () => {
  const log = [];
  // Chronolog's app session, as the Worker holds it
  const app = {
    demand: {
      observe: target => { log.push(['observe', target.topic]); return { act: async () => { log.push(['act', target.topic]); }, observe: () => log.push(['calm', target.topic]), release: () => log.push(['release', target.topic]) }; },
      verify: async target => { log.push(['verify', target.topic]); return { verified: 2, overturned: 1 }; },
    },
    costs: () => Object.freeze({ fetches: 3, bytes: 900, verifiedSteps: 2, since() {} }),
    attestation: topic => ({ topic, claimed: 2, verified: 2, claimers: ['ada'] }),
  };
  const worker = demandExtensions(app);
  assert.ok(Object.values(worker.access).every(level => level === 'read'), 'no method writes to the log');
  const session = { extensions: { call: async (method, args) => worker.methods[method](...args) } };
  const demand = createDemand({ session, document: fakeDocument(), policy: () => 'never' });
  const view = demand.view('chess', { target: { topic: 'wm' } });
  view.set({ visible: true });
  view.set({ interacting: true });
  view.set({ interacting: true });
  view.set({ interacting: false });
  view.close();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(log, [['observe', 'wm'], ['act', 'wm'], ['calm', 'wm'], ['release', 'wm']], 'one lease: observed, acted on once, calmed, released');
  assert.deepEqual(await demand.view('again', { target: { topic: 'wm' } }).verify(), { session: { verified: 2, overturned: 1 }, apps: [] });
  assert.deepEqual((await demand.costs()).verifiedSteps, 2, 'costs come from the session');
  assert.equal((await demand.costs()).instantiations, null);
  assert.deepEqual((await demand.get('again').attestation()).claimers, ['ada']);
  await assert.rejects(() => worker.methods['demand.act']('lease-99'), /DEMAND_LEASE_UNKNOWN/);
});
