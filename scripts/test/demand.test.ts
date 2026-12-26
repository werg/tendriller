import test from 'node:test';
import assert from 'node:assert/strict';
import { demandExtensions, type WorkerApp } from '../../docs/tutorial/shared/helpers/demand-worker.ts';
import { trustBadge } from '../../docs/tutorial/shared/helpers/trust.ts';
import { createLiveView } from '@chronolog/peer-session/browser';
import {
  canPrefetch, createDemand, factCounts, parseVerifyPolicy, policyPicks, prefetchOnIntent, savesData, sessionDemand, setVerifyPolicy, verifyPolicy,
  type DemandTarget,
} from '../../docs/tutorial/shared/helpers/demand.ts';
import { fake } from './helpers/fake.ts';

interface FakeDocument extends Document {
  hide(): void;
  show(): void;
}

interface AttestationLike {
  kind?: string;
  claimers?: string[];
  from?: string;
  proofRef?: string;
  claimed?: number;
  executed?: number;
  proven?: number;
}

// deliberately partial storage and document fakes, read by the helpers only
const memoryStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); } };
};

// a deliberately partial document
const fakeDocument = (): FakeDocument => {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: 'visible',
    addEventListener: (_event: string, fn: () => void) => { listeners.add(fn); },
    removeEventListener: (_event: string, fn: () => void) => { listeners.delete(fn); },
    hide() { doc.visibilityState = 'hidden'; for (const fn of listeners) fn(); },
    show() { doc.visibilityState = 'visible'; for (const fn of listeners) fn(); },
  };
  return doc as unknown as FakeDocument;
};

/** A partial Worker `app`, as far as these calls reach. */
const workerApp = (standIn: unknown): WorkerApp => standIn as WorkerApp;

/** An attestation or evidence row, as these tests read it. */
const claim = (answer: unknown): AttestationLike => answer as AttestationLike;

/** A session with Chronolog's demand API, recording what the page asked of it. */
const nativeSession = () => {
  const log: [string, string | undefined][] = [];
  return {
    log,
    demand: {
      observe: (target: DemandTarget) => {
        log.push(['observe', target.topic]);
        return { act: () => log.push(['act', target.topic]), release: () => log.push(['release', target.topic]) };
      },
      verify: async (target?: DemandTarget | null) => {
        log.push(['verify', target?.topic]);
        return { verified: 3, overturned: 0 };
      },
      checkProof: undefined as undefined | ((target?: DemandTarget | null) => Promise<{ checked: number; failed: number }>),
    },
    attestation: (target: DemandTarget) => ({ claimed: 3, verified: 0, claimers: ['ada'], topic: target.topic }),
    costs: () => ({ fetches: 2, bytes: 100, instantiations: 0, executedSteps: 0, trustedSteps: 3 }),
  };
};

test('a view materializes only while shown on a shown page, and holds a lease on its target only then', () => {
  const document = fakeDocument();
  const session = nativeSession();
  const demand = createDemand({ session, document, policy: () => 'never' });
  const log: string[] = [];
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
  assert.equal((parseVerifyPolicy('sample:5') as { sample: number }).sample, 5);
  assert.equal(verifyPolicy({ storage: memoryStorage(), root: fake<HTMLElement>({ dataset: { verify: 'always' } }) }), 'always', 'the page may ask for every step');
  assert.equal(verifyPolicy({ storage: memoryStorage(), root: fake<HTMLElement>({ dataset: { verify: 'bogus' } }) }), 'never', 'nothing set: signed steps are shown, not run again');

  let replayed = 0;
  view.onVerify(async () => { replayed++; return 'matched'; });
  assert.deepEqual(await view.verify(), { session: { verified: 3, overturned: 0 }, apps: ['matched'] });
  assert.equal(replayed, 1);
  assert.deepEqual(session.log.filter(([kind]) => kind === 'verify'), [['verify', 'wm']]);
  assert.deepEqual(claim(await view.attestation()).claimers, ['ada']);
  const costs = await demand.costs();
  assert.equal(costs.trustedSteps, 3);
  assert.equal(costs.foldedFacts, null, 'a counter the session does not report is null, not zero');
});

test('a Verify or proof check ending tells onChecked, found or failed, from a view or without one; the answer is passed on', async () => {
  const session = nativeSession();
  session.demand.checkProof = async () => ({ checked: 2, failed: 0 });
  const demand = createDemand({ session, document: fakeDocument() });
  let ended = 0;
  const stop = demand.onChecked(() => { ended++; });
  const view = demand.view('chess', { target: { topic: 'wm' } });

  assert.deepEqual(await demand.verify({ factId: 'f'.repeat(64) }), { verified: 3, overturned: 0 }, "Verify's answer is passed on");
  assert.equal(ended, 1, 'a Verify without a view ended');
  assert.deepEqual((await view.verify()).session, { verified: 3, overturned: 0 });
  assert.equal(ended, 2, "a view's Verify ended");
  assert.deepEqual(await demand.checkProof({ topic: 'wm' }), { checked: 2, failed: 0 }, "checkProof's answer is passed on");
  assert.equal(ended, 3, 'a proof check ended');

  session.demand.verify = async () => { throw Error('offline'); };
  await assert.rejects(demand.verify({ topic: 'wm' }), /offline/u, 'a failed Verify still fails');
  assert.equal(ended, 4, 'a Verify that failed ended too');
  const noTarget = demand.view('bare');
  await noTarget.verify();
  assert.equal(ended, 4, 'a view with nothing to check checked nothing');

  stop();
  await demand.verify({ topic: 'wm' }).catch(() => {});
  assert.equal(ended, 4, 'a stopped watcher hears nothing');
});

test("a page answers with its Worker's attestation, Verify, costs and evidence", async () => {
  const asked: unknown[][] = [];
  const answers: Record<string, unknown> = {
    'demand.attestation': { executed: 0, claimed: 2, proven: 0, verified: 0, overturned: 0, claimers: ['ada'] },
    'demand.verify': { verified: 2, overturned: 1 },
    'demand.costs': { fetches: 3, bytes: 2048, executedSteps: 2, trustedSteps: 5, verifiedSteps: 2, overturnedSteps: 1 },
    'demand.evidence': [{ kind: 'overturn', topic: 'procs', claimedOutputRoot: 'cas:sha256-' + 'a'.repeat(64), executedOutputRoot: 'cas:sha256-' + 'b'.repeat(64), claimers: ['ada'] }],
  };
  const session = { extensions: { call: async (method: string, args: readonly unknown[] = []) => { asked.push([method, ...args]); return answers[method]; } } };
  const demand = createDemand({ session, document: fakeDocument(), policy: () => 'never' });
  const view = demand.view('term', { target: { topic: 'procs' } });
  assert.deepEqual(await view.attestation(), answers['demand.attestation']);
  assert.deepEqual((await view.verify()).session, { verified: 2, overturned: 1 });
  assert.equal((await demand.costs()).trustedSteps, 5);
  assert.equal(claim((await demand.evidence())[0]).kind, 'overturn');
  assert.deepEqual(asked.slice(0, 2), [['demand.attestation', { topic: 'procs' }], ['demand.verify', { topic: 'procs' }]], 'each call names the view target');
});

test('a prefetch needs intent, a known size within the bound, and no data saver', async () => {
  assert.equal(canPrefetch({ bytes: 180_000, visible: true, connection: {} }), true);
  assert.equal(canPrefetch({ bytes: 600 * 1024, visible: true, connection: {} }), false, 'more than 512 KiB waits for the open');
  assert.equal(canPrefetch({ bytes: undefined, visible: true, connection: {} }), false, 'an unknown size waits for the open');
  assert.equal(canPrefetch({ bytes: 1000, visible: false, connection: {} }), false, 'a hidden page prefetches nothing');
  assert.equal(canPrefetch({ bytes: 1000, visible: true, connection: { saveData: true } }), false);
  assert.equal(savesData({ effectiveType: '2g' }), true);
  const target = () => {
    const l: Record<string, () => unknown> = {};
    return fake<EventTarget & { fire(type: string): unknown }>({
      addEventListener: (t: string, fn: EventListenerOrEventListenerObject | null) => {
        if (typeof fn === 'function') l[t] = () => fn(new Event(t));
      },
      removeEventListener: (t: string) => { delete l[t]; },
      fire: (t: string) => l[t]?.(),
    });
  };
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

test('a live view with pauseWhenHidden re-derives nothing in a background tab and catches up once when shown', async () => {
  const doc = {
    hidden: false,
    listeners: new Set<() => void>(),
    addEventListener(_event: string, fn: () => void) { this.listeners.add(fn); },
    removeEventListener(_event: string, fn: () => void) { this.listeners.delete(fn); },
  };
  const emitRef: { fn: ((event: { kind: string }) => void) | null } = { fn: null };
  let derives = 0;
  const session = {
    readView: async () => ({ revision: { digest: 'r' + derives }, release() {} }),
    onStatus: () => () => {},
    onChange: (fn: (event: { kind: string }) => void) => { emitRef.fn = fn; return () => { emitRef.fn = null; }; },
  };
  const live = createLiveView(
    fake<Parameters<typeof createLiveView>[0]>(session as unknown as Parameters<typeof fake<Parameters<typeof createLiveView>[0]>>[0]),
    async () => ++derives,
    { pauseWhenHidden: true, visibilityDocument: doc },
  );
  await live.ready();
  assert.equal(derives, 1);
  doc.hidden = true;
  for (const fn of doc.listeners) fn();
  emitRef.fn?.({ kind: 'forward' }); emitRef.fn?.({ kind: 'forward' }); emitRef.fn?.({ kind: 'forward' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(derives, 1, 'hidden: no re-derivation');
  doc.hidden = false;
  for (const fn of doc.listeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(derives, 2, 'shown: one catch-up for all of them');
  for (const fn of doc.listeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(derives, 2, 'and only once');
  live.close();
  assert.equal(emitRef.fn, null);
  assert.equal(doc.listeners.size, 0);
});

test('a page reaches the leases, Verify and costs of the session in its Worker', async () => {
  const log: [string, string | undefined][] = [];
  // Chronolog's app session, as the Worker holds it
  const app = {
    demand: {
      observe: (target: DemandTarget) => {
        log.push(['observe', target.topic]);
        return {
          act: async () => { log.push(['act', target.topic]); },
          observe: () => log.push(['calm', target.topic]),
          release: () => log.push(['release', target.topic]),
        };
      },
      verify: async (target: DemandTarget) => { log.push(['verify', target.topic]); return { verified: 2, overturned: 1 }; },
    },
    costs: () => Object.freeze({ fetches: 3, bytes: 900, verifiedSteps: 2, since() {} }),
    attestation: (topic: string) => ({ topic, claimed: 2, verified: 2, claimers: ['ada'] }),
  };
  const worker = demandExtensions(workerApp(app));
  const methods = worker.methods as Record<string, (...args: unknown[]) => unknown>;
  assert.deepEqual(Object.entries(worker.access).filter(([, level]) => level !== 'read'), [['builds.built', 'admin']], 'only claiming a build writes, and only from the page\'s own documents');
  const session = { extensions: { call: async (method: string, args: readonly unknown[] = []) => methods[method](...args) } };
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
  assert.deepEqual(claim(await demand.get('again')?.attestation()).claimers, ['ada']);
  await assert.rejects(() => worker.methods['demand.act']('lease-99'), /DEMAND_LEASE_UNKNOWN/);
  await assert.rejects(async () => worker.methods['demand.attestation']({ topic: 7 }), /DEMAND_TARGET/, 'a malformed target is refused');
  await assert.rejects(async () => worker.methods['demand.verify']({ topic: 'x'.repeat(201) }), /DEMAND_TARGET/);
  assert.throws(() => worker.methods['demand.observe']({}), /DEMAND_TARGET/, 'a lease names its target');
  assert.deepEqual(log.filter(([kind]) => kind === 'verify'), [['verify', 'wm']], 'Verify runs only when asked');
});

test("the Worker prefers its session's attestation and evidence, keeps the newest 64, and answers null where the session has none", async () => {
  const seen: unknown[] = [];
  const app = {
    attestation: () => assert.fail('the session, which takes a target, answers first'),
    costs: () => ({ fetches: 2, bytes: 9, label: 'x', since: () => ({}) }),
    session: {
      attestation: (target: DemandTarget) => { seen.push(target); return { claimed: 1, claimers: ['ada'] }; },
      derivationEvidence: Object.freeze(Array.from({ length: 70 }, (_, i) => ({ kind: 'overturn', i }))),
      verify: async (target: DemandTarget) => { seen.push(['verify', target]); return { verified: 1, overturned: 0 }; },
    },
  };
  const { methods } = demandExtensions(workerApp(app));
  assert.deepEqual(await methods['demand.attestation']({ domain: 'os' }), { claimed: 1, claimers: ['ada'] });
  assert.deepEqual(await methods['demand.verify'](), { verified: 1, overturned: 0 }, 'no target: the whole log');
  assert.deepEqual(seen, [{ domain: 'os' }, ['verify', {}]]);
  assert.deepEqual(methods['demand.costs'](), { fetches: 2, bytes: 9 }, 'only numbers cross the port');
  const evidence = methods['demand.evidence']() as { i: number }[];
  assert.equal(evidence.length, 64);
  assert.equal(evidence.at(-1)?.i, 69, 'newest last');
  const bare = demandExtensions(workerApp({ session: {} })).methods as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ['demand.observe', 'demand.verify', 'demand.attestation', 'demand.costs', 'demand.evidence', 'previews.read']) {
    assert.equal(await bare[method]({ topic: 'procs' }), null, `${method} without the session call is null`);
  }
  assert.deepEqual(bare['previews.list']('wm'), []);
});

// Chronolog's page client (lazy-replicas 0285adc0): every call a round trip, leases held by the owner
function pageClient({ lacks = [] }: { lacks?: string[] } = {}) {
  const log: unknown[][] = [];
  const refuse = (name: string): void => {
    if (lacks.includes(name)) throw Object.assign(new Error(`${name} is not available here`), { code: 'LOG_OWNER_METHOD_REFUSED' });
  };
  const facts: Record<string, Record<string, unknown>> = {
    'fact-claimed': { factId: 'fact-claimed', domain: 'wm', basis: 'claimed', claimers: ['ada'], steps: [{ drvHash: 'd1', basis: 'claimed', claimers: ['ada'] }, { drvHash: 'd2', basis: 'executed', claimers: [] }] },
    'fact-overturned': { factId: 'fact-overturned', domain: 'wm', basis: 'overturned', claimers: ['ada'], steps: [{ drvHash: 'd3', basis: 'overturned', claimers: ['ada'] }] },
    'fact-proved': { factId: 'fact-proved', domain: 'wm', basis: 'proven', claimers: [], proofRef: 'cas:sha256-' + 'c'.repeat(64), steps: [{ drvHash: 'd4', basis: 'proven', claimers: [], proofRef: 'cas:sha256-' + 'c'.repeat(64) }] },
    'fact-behind': { factId: 'fact-behind', domain: 'wm', basis: 'pending', claimers: [], steps: [] },
  };
  return {
    log,
    demand: {
      observe: async (target: DemandTarget) => {
        refuse('demand.observe');
        log.push(['observe', target.topic]);
        return {
          act: async () => { log.push(['lease.act', target.topic]); },
          observe: async () => { log.push(['lease.observe', target.topic]); },
          release: async () => { log.push(['lease.release', target.topic]); },
        };
      },
      verify: async (target?: DemandTarget | null) => { refuse('demand.verify'); log.push(['verify', target]); return { verified: 1, overturned: 0, fuel: 4200 }; },
      checkProof: async (target?: DemandTarget | null) => { log.push(['checkProof', target]); return { checked: 1, failed: 0 }; },
    },
    attestation: async (target?: DemandTarget) => {
      refuse('attestation');
      return target?.factId ? facts[target.factId] ?? null : { executed: 0, claimed: 2, proven: 0, verified: 0, overturned: 0, pending: 0, claimers: ['ada'] };
    },
    costs: async () => ({ fetches: 1, bytes: 10, fuel: 4200, since() {} }),
    derivationEvidence: async () => [{ kind: 'overturn', topic: 'wm' }],
    extensions: {
      call: async (method: string) => {
        log.push(['ext', method]);
        if (method === 'demand.observe') return 'lease-1';
        if (method === 'demand.verify') return { verified: 0, overturned: 0, fuel: 0, from: 'worker' };
        if (method === 'lazy.counters') return { fetches: 9 };
        return null;
      },
    },
  };
}

test("a page uses its client's demand, attestation, Verify with fuel, checkProof, costs and evidence, each a round trip", async () => {
  const session = pageClient();
  assert.equal(sessionDemand(session).native, true);
  const demand = createDemand({ session, document: fakeDocument(), policy: () => 'never' });
  const view = demand.view('chess', { target: { topic: 'wm' } });
  view.set({ visible: true });
  view.set({ interacting: true });
  view.set({ interacting: false });
  view.close();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(session.log, [['observe', 'wm'], ['lease.act', 'wm'], ['lease.observe', 'wm'], ['lease.release', 'wm']], 'the lease the owner holds gets each change, in order, once it arrives');
  assert.deepEqual(await demand.verify({ factId: 'fact-claimed' }), { verified: 1, overturned: 0, fuel: 4200 }, 'Verify says the fuel it used');
  assert.deepEqual(await demand.checkProof({ topic: 'wm' }), { checked: 1, failed: 0 });
  assert.equal((await demand.costs()).fuel, 4200);
  assert.equal(claim((await demand.evidence())[0]).kind, 'overturn');
  assert.deepEqual(claim(await demand.attestation({ topic: 'wm' })).claimers, ['ada']);
  assert.ok(!session.log.some(([kind]) => kind === 'ext'), 'the Worker facade is not asked');
});

test('each result gets its own badge from its fact: signed, overturned, proved, pending, or none under the checkpoint', async () => {
  const demand = createDemand({ session: pageClient(), document: fakeDocument(), policy: () => 'never' });
  const badge = async (factId: string) => trustBadge({ signer: 'Ada', attestation: await demand.factAttestation(factId) }).state;
  assert.equal(await badge('fact-claimed'), 'signed', 'a claimed step keeps the result signed, not checked');
  assert.equal(await badge('fact-overturned'), 'overturned');
  assert.equal(await badge('fact-proved'), 'proved');
  assert.equal(await badge('fact-behind'), 'pending', 'behind the step its fold stops at: pending with no step of its own');
  assert.equal(await demand.factAttestation('fact-under-checkpoint'), null, 'not folded here: the checkpoint stands for it');
  const counts = await demand.factAttestation('fact-proved');
  assert.ok(counts);
  assert.equal(counts.proofRef, 'cas:sha256-' + 'c'.repeat(64));
  assert.deepEqual([counts.claimed, counts.executed, counts.proven], [0, 0, 1]);
  assert.equal(factCounts({ factId: 'x', basis: 'executed', claimers: [], steps: [] })?.executed, 0, 'a plain fact with no steps did not run anything here');
  assert.equal(factCounts({ claimed: 2 }), null, "a topic's counts are no fact's badge");
  const behind = factCounts({ factId: 'b', basis: 'pending', claimers: [], steps: [{ drvHash: 'd', basis: 'executed', claimers: [] }] });
  assert.ok(behind);
  assert.deepEqual([behind.pending, behind.executed], [1, 1], 'a fact behind the fold stop is pending beside the step that ran');
});

test('the Worker fallback answers one fact\'s badge and checks proofs again', async () => {
  const fact = { factId: 'f1', domain: 'wm', basis: 'claimed', claimers: ['ada'], steps: [{ drvHash: 'd', basis: 'claimed', claimers: ['ada'] }] };
  const app = {
    demand: { checkProof: async (target: DemandTarget) => ({ checked: 2, failed: 1, target }) },
    session: { factAttestation: (id: string) => (id === 'f1' ? fact : null), attestation: () => assert.fail('a fact is not a topic') },
  };
  const { methods } = demandExtensions(workerApp(app));
  assert.deepEqual(await methods['demand.attestation']({ factId: 'f1' }), fact);
  assert.equal(await methods['demand.attestation']({ factId: 'f2' }), null);
  assert.deepEqual(await methods['demand.checkProof']({ topic: 'wm' }), { checked: 2, failed: 1, target: { topic: 'wm' } });
  assert.equal(await demandExtensions(workerApp({ session: {} })).methods['demand.checkProof'](), null);
});

test('demand view updates leases when its target changes dynamically (e.g. terminal launching a shared job)', () => {
  const events: string[] = [];
  const session = {
    demand: {
      observe(target: DemandTarget) {
        events.push(`observe:${target.topic}`);
        let acting = false;
        return {
          get acting() { return acting; },
          act() { acting = true; events.push(`act:${target.topic}`); },
          observe() { acting = false; events.push(`unact:${target.topic}`); },
          release() { events.push(`release:${target.topic}`); },
        };
      },
    },
  };
  const demand = createDemand({ session, document: fakeDocument(), policy: () => 'never' });
  const v = demand.view('term-1', { target: null, pid: null });
  v.set({ visible: true, interacting: true });
  assert.deepEqual(events, []);

  // Launching a Python job attaches proc-tree/python-1 to the visible terminal view.
  v.update({ pid: 'python-1', target: { topic: 'proc-tree/python-1' } });
  assert.deepEqual(v.target, { topic: 'proc-tree/python-1' });
  assert.deepEqual(events, ['observe:proc-tree/python-1', 'act:proc-tree/python-1']);

  // Switching to a second job releases the first lease and observes the second.
  demand.view('term-1', { pid: 'nano-2', target: { topic: 'proc-tree/nano-2' } });
  assert.deepEqual(events, [
    'observe:proc-tree/python-1', 'act:proc-tree/python-1',
    'release:proc-tree/python-1',
    'observe:proc-tree/nano-2', 'act:proc-tree/nano-2',
  ]);

  // Exiting back to the shell releases the lease.
  v.update({ pid: null, target: null });
  assert.equal(v.target, null);
  assert.deepEqual(events.at(-1), 'release:proc-tree/nano-2');
});
