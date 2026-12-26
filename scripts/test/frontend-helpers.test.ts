import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { createLiveView } from '@chronolog/peer-session';
import { createOperationView } from '../../docs/tutorial/shared/helpers/operation-view.ts';
import { createReviewedInput } from '../../docs/tutorial/shared/helpers/reviewed-input.ts';
import { present, type Thrown } from './helpers/present.ts';

interface Revision {
  digest: string;
  evidence: string;
}

interface SessionStatus {
  canAuthor: boolean;
  phase: string;
  database: string;
  connectedPeers: number;
}

interface ChangeEvent {
  kind: string;
  revision: Revision;
  changedTopics: string[];
}

interface CapturedRead {
  applicationId?: string;
  revision: Revision;
  query: () => unknown;
  release: () => void;
}

interface OperationInspection {
  applicationId: string;
  author?: string;
  opId?: string;
  operationId: string;
  stored: boolean;
  pending?: null;
  materialized: { outcome: string; revision?: Revision; rejectionCode?: string };
  finalized?: boolean;
  excluded?: boolean;
}

interface TestOperation {
  inspect: () => Promise<OperationInspection>;
  materialized?: () => Promise<unknown>;
  finalized?: () => Promise<unknown>;
}

interface TestSession {
  applicationId: string;
  signal: AbortSignal;
  readonly status: SessionStatus;
  readView: () => Promise<CapturedRead>;
  operations: {
    get: (id: string) => Promise<TestOperation | null>;
    retry: (id: string) => Promise<TestOperation>;
    subscribe: (args: { operationId: string; signal: AbortSignal }) => AsyncGenerator<OperationInspection, void, unknown>;
  };
  onStatus: (fn: (status: SessionStatus) => void) => () => void;
  onChange: (fn: (change: ChangeEvent) => void) => () => void;
  close: () => void;
  changes: (args: { signal: AbortSignal }) => AsyncIterable<ChangeEvent>;
}

interface ControlSurfaceApi {
  observe(): string;
  describe(): { summary: string; command: unknown[] | null };
  save(): Uint8Array;
  perform(command: unknown): Promise<void>;
  restore(bytes: Uint8Array): Promise<void>;
}

type TestWindow = Window & {
  count: number;
  actions: unknown[];
  surface: ControlSurfaceApi;
};

const deferred = <T = unknown>(): PromiseWithResolvers<T> => Promise.withResolvers<T>();
/** Derives from the captured read as this file's fake answers it. */
const read = (captured: object): unknown => (captured as { query(): unknown }).query();
const revision = (digest: string, sequence = 0): Revision => ({ digest: `${digest}-${sequence}`, evidence: 'e'.repeat(32) });

function fixture() {
  const lifetime = new AbortController();
  const statuses = new Set<(status: SessionStatus) => void>();
  const changes = new Set<(change: ChangeEvent) => void>();
  const streams = new Set<{ push(value: ChangeEvent): void }>();
  let status: SessionStatus = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0 };
  let closedSessions = 0;

  const session: TestSession = {
    applicationId: 'app',
    signal: lifetime.signal,
    get status() { return status; },
    readView: async () => ({ applicationId: 'app', revision: revision('initial'), query: () => ['initial'], release() {} }),
    operations: {
      get: async () => null,
      retry: async () => { throw Error('OPERATION_UNKNOWN'); },
      async *subscribe({ operationId, signal }) {
        let dirty = true;
        let wake: (() => void) | undefined;
        const changed = (): void => { dirty = true; wake?.(); };
        const stopStatus = session.onStatus(changed);
        const stopChange = session.onChange(changed);
        signal.addEventListener('abort', changed);
        try {
          while (!signal.aborted) {
            if (!dirty) await new Promise<void>(resolve => { wake = resolve; });
            if (signal.aborted) break;
            dirty = false;
            const op = await session.operations.get(operationId);
            if (op) yield await op.inspect();
          }
        } finally {
          stopStatus();
          stopChange();
          signal.removeEventListener('abort', changed);
        }
      },
    },
    onStatus(fn) { statuses.add(fn); fn(status); return () => statuses.delete(fn); },
    onChange(fn) { changes.add(fn); return () => changes.delete(fn); },
    close() { closedSessions++; lifetime.abort(Error('Session closed')); },
    changes({ signal }) {
      return {
        [Symbol.asyncIterator]() {
          let done = false;
          let pending: ((result: IteratorResult<ChangeEvent>) => void) | undefined;
          const queue: ChangeEvent[] = [];
          const stream = {
            push(value: ChangeEvent): void {
              if (done) return;
              if (pending) { pending({ value, done: false }); pending = undefined; }
              else queue.push(value);
            },
          };
          streams.add(stream);
          const stop = (): void => {
            done = true;
            streams.delete(stream);
            signal.removeEventListener('abort', stop);
            pending?.({ value: undefined, done: true });
            pending = undefined;
            queue.length = 0;
          };
          signal.addEventListener('abort', stop, { once: true });
          if (signal.aborted) stop();
          return {
            next(): Promise<IteratorResult<ChangeEvent>> {
              if (done) return Promise.resolve({ value: undefined, done: true });
              if (queue.length) return Promise.resolve({ value: queue.shift() as ChangeEvent, done: false });
              return new Promise(resolve => { pending = resolve; });
            },
            async return(): Promise<IteratorResult<ChangeEvent>> {
              stop();
              return { value: undefined, done: true };
            },
          };
        },
      };
    },
  };
  return {
    session,
    change(): void {
      const change: ChangeEvent = { kind: 'materialized', revision: revision('revised'), changedTopics: [] };
      for (const listener of changes) listener(change);
      for (const stream of streams) stream.push(change);
    },
    status(value: Partial<SessionStatus>): void {
      status = { ...status, ...value };
      for (const fn of statuses) fn(status);
    },
    get observers(): number { return statuses.size + changes.size + streams.size; },
    get closedSessions(): number { return closedSessions; },
  };
}

const asLiveSession = (s: TestSession) => s as unknown as Parameters<typeof createLiveView>[0];
const asOpSession = (s: TestSession) => s as unknown as Parameters<typeof createOperationView>[0];

// Chronolog publishes a superseded derive (each captured read is a coherent revision) and then
// rederives once for all invalidations that arrived meanwhile.
test('live views coalesce late-operation invalidations and paint each coherent captured read in order', async () => {
  const f = fixture();
  const reads: Array<PromiseWithResolvers<CapturedRead>> = [];
  const painted: unknown[] = [];
  f.session.readView = () => { const next = deferred<CapturedRead>(); reads.push(next); return next.promise; };
  const view = createLiveView(asLiveSession(f.session), read);
  view.subscribe(value => painted.push(value));
  await tick();
  f.change();
  f.change();
  reads[0].resolve({ revision: revision('obsolete'), query: () => ['obsolete'], release() {} });
  await tick();
  assert.equal(reads.length, 2, 'two invalidations during one read coalesce into one rederivation');
  reads[1].resolve({ revision: revision('revised'), query: () => ['rederived'], release() {} });
  await tick();
  assert.deepEqual(painted, [{ revision: revision('obsolete'), value: ['obsolete'] }, { revision: revision('revised'), value: ['rederived'] }]);
  assert.deepEqual(view.snapshot, { revision: revision('revised'), value: ['rederived'] });
  view.close();
  await tick();
  assert.equal(f.observers, 0);
  assert.equal(f.closedSessions, 0);
});

test('schema/query failure retains the last successful domain snapshot and does not close the authoring session', async () => {
  const f = fixture();
  const failures: string[] = [];
  let missing = false;
  f.session.readView = async () => ({
    revision: revision(missing ? 'schema-dropped' : 'schema-present'),
    query() { if (missing) throw Error('no such table'); return ['row']; },
    release() {},
  });
  const view = createLiveView(asLiveSession(f.session), read, { onError: (error: unknown) => failures.push((error as Error).message) });
  await tick();
  const previous = view.snapshot;
  missing = true;
  f.change();
  await tick();
  assert.equal(view.snapshot, previous);
  assert.match((view.error as Error).message, /no such table/);
  assert.equal(f.session.status.canAuthor, true);
  assert.deepEqual(failures, ['no such table']);
  view.close();
});

test('operation facts revise materialization without conflating it with finality', async () => {
  const f = fixture();
  const retries: string[] = [];
  const folded = deferred<unknown>();
  let inspection: OperationInspection = {
    applicationId: 'app', author: 'signer', opId: 'proposal', operationId: 'original',
    stored: true, pending: null, materialized: { outcome: 'accepted', revision: revision('first') }, finalized: false, excluded: false,
  };
  const operation: TestOperation = {
    inspect: async () => inspection,
    materialized: () => folded.promise,
    finalized: async () => { throw Error('FINALITY_UNSUPPORTED'); },
  };
  f.session.operations.get = async () => operation;
  f.session.operations.retry = async id => { retries.push(id); return operation; };
  const view = createOperationView(asOpSession(f.session), { operationId: 'original' });
  await tick();
  assert.equal(present(view.snapshot.inspection).stored, true);
  assert.equal(view.snapshot.status, 'provisional');
  inspection = { ...inspection, materialized: { outcome: 'rejected', revision: revision('earlier-arrived'), rejectionCode: 'guard_changed' } };
  f.change();
  await tick();
  assert.equal(present(present(view.snapshot.inspection).materialized).outcome, 'rejected');
  assert.equal(present(view.snapshot.inspection).finalized, false);
  const waiting = view.waitFor('materialized');
  await tick();
  assert.equal(view.snapshot.waitingFor, 'materialized');
  folded.resolve(inspection.materialized);
  assert.deepEqual(await waiting, inspection.materialized);
  await assert.rejects(view.waitFor('retained' as Parameters<typeof view.waitFor>[0]), /Choose one independent operation fact/);
  assert.equal(present(present(view.snapshot.inspection).materialized).outcome, 'rejected');
  await assert.rejects(view.waitFor('finalized'), /FINALITY_UNSUPPORTED/);
  await view.retry();
  assert.deepEqual(retries, ['original']);
  view.close();
  await tick();
  assert.equal(f.observers, 0);
  assert.equal(f.closedSessions, 0);
});

test('pure authenticated finality notifications update an operation view without a new materialized revision or manual refresh', async () => {
  const f = fixture();
  let state: OperationInspection = {
    applicationId: 'app', operationId: 'facts-only', opId: 'p', stored: true,
    materialized: { outcome: 'accepted', revision: revision('same') }, finalized: false, excluded: false,
  };
  f.session.operations.get = async () => ({ inspect: async () => state });
  const painted: unknown[] = [];
  const view = createOperationView(asOpSession(f.session), { operationId: 'facts-only', onChange: value => painted.push(value) });
  await tick();
  state = { ...state, finalized: true };
  f.status({});
  await tick();
  assert.equal(present(view.snapshot.inspection).finalized, true);
  assert.equal(view.snapshot.status, 'accepted');
  assert.equal(present(present(view.snapshot.inspection).materialized).revision.digest, 'same-0');
  view.close();
  await tick();
  const count = painted.length;
  f.status({});
  await tick();
  assert.equal(painted.length, count);
  assert.equal(f.observers, 0);
});

test('an absent original operation cannot invent storage or finality', async () => {
  const f = fixture();
  const view = createOperationView(asOpSession(f.session), { operationId: 'uncertain' });
  await tick();
  assert.equal(view.snapshot.inspection, null);
  await assert.rejects(view.waitFor('finalized'), /not locally visible/);
  await assert.rejects(view.retry(), /OPERATION_UNKNOWN/);
  view.close();
});

test('retaking cancels analysis, rejects its stale result and preserves immutable evidence/context', async () => {
  const analysis = deferred<unknown>();
  const signals: AbortSignal[] = [];
  let commits = 0;
  const controller = createReviewedInput({
    analyze: ({ signal }) => { signals.push(signal); return analysis.promise; },
    commit: async () => { commits++; return {}; },
  });
  const context = { task: { id: 'repair', version: 1 }, revision: revision('first', 1) };
  const blob = new Blob(['frame one'], { type: 'image/png' });
  const first = await controller.capture({ blob, context });
  context.task.version = 99;
  assert.equal((first.context as typeof context).task.version, 1);
  assert.ok(Object.isFrozen((first.context as typeof context).task));
  assert.equal(first.sha256, createHash('sha256').update('frame one').digest('hex'));
  const analyzed = controller.analyze();
  const rejected = assert.rejects(analyzed, /superseded/);
  const second = await controller.capture({ blob: new Blob(['frame two']), context: { task: 'second' } });
  await rejected;
  assert.equal(signals[0].aborted, true);
  analysis.resolve({ caption: 'outdated' });
  await tick();
  assert.equal(present(controller.snapshot.candidate).id, second.id);
  assert.notEqual(second.id, first.id);
  assert.equal(controller.snapshot.analysis, null);
  assert.equal(commits, 0);
  controller.close();
});

test('analysis never supplies reviewed values or commits; explicit edits cancel pending suggestions', async () => {
  const pending = deferred<unknown>();
  let calls = 0;
  const controller = createReviewedInput({
    analyze: async () => ++calls === 1 ? { suggestion: 'model text' } : pending.promise,
    commit: async () => { throw Error('Must not commit'); },
  });
  await controller.capture({ blob: new Blob(['image']), context: { version: 1 } });
  await controller.analyze();
  assert.deepEqual(controller.snapshot.analysis, { suggestion: 'model text' });
  assert.equal(controller.snapshot.reviewed, null);
  await assert.rejects(controller.commit({ operationId: 'first' }), /Explicitly review/);
  const next = controller.analyze();
  const rejected = assert.rejects(next, /editing superseded/);
  const edited = { caption: 'person text' };
  controller.edit(edited);
  edited.caption = 'mutated';
  await rejected;
  pending.resolve({ suggestion: 'late text' });
  await tick();
  assert.deepEqual(controller.snapshot.reviewed, { caption: 'person text' });
  controller.cancel();
  assert.equal(controller.snapshot.phase, 'idle');
  assert.equal(controller.snapshot.candidate, null);
  controller.close();
});

test('commit sends the exact reviewed candidate and ID once, with actual result evidence', async () => {
  const calls: Array<{ candidate: unknown; reviewed: unknown; operationId: string }> = [];
  const receipt = { stored: true, operationId: 'reviewed-1' };
  const controller = createReviewedInput({
    analyze: async () => ({ suggestion: 'draft' }),
    commit: async request => { calls.push(request); return receipt; },
  });
  const candidate = await controller.capture({ blob: new Blob(['outgoing']), context: { revision: revision('first', 7) } });
  controller.edit({ caption: 'reviewed' });
  await assert.rejects(controller.commit({}), /stable caller-owned/);
  assert.equal(calls.length, 0);
  const result = await controller.commit({ operationId: 'reviewed-1' });
  receipt.stored = false;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].candidate, candidate);
  assert.deepEqual(calls[0].reviewed, { caption: 'reviewed' });
  assert.equal(calls[0].operationId, 'reviewed-1');
  assert.deepEqual(result, { stored: true, operationId: 'reviewed-1' });
  assert.equal(controller.snapshot.phase, 'submitted');
  await assert.rejects(controller.commit({ operationId: 'fresh-id' }), /commit was dispatched/);
  await assert.rejects(controller.capture({ blob: new Blob(['new']), context: {} }), /commit was dispatched/);
  assert.throws(() => controller.cancel(), /commit was dispatched/);
  controller.close();
});

test('cancelling a commit response preserves uncertainty and cannot authorize a new attempt', async () => {
  const response = deferred<unknown>();
  const abort = new AbortController();
  let calls = 0;
  const controller = createReviewedInput({ analyze: async () => ({}), commit: () => { calls++; return response.promise; } });
  await controller.capture({ blob: new Blob(['evidence']), context: {} });
  controller.edit({ accepted: true });
  const submitted = controller.commit({ operationId: 'same-id', signal: abort.signal });
  const rejected = assert.rejects(submitted, /Lost observation/);
  abort.abort(Error('Lost observation'));
  await rejected;
  assert.equal(controller.snapshot.phase, 'uncertain');
  assert.equal(controller.snapshot.operationId, 'same-id');
  response.resolve({ status: 'applied' });
  await tick();
  assert.equal(controller.snapshot.phase, 'uncertain');
  await assert.rejects(controller.commit({ operationId: 'another-id' }), /commit was dispatched/);
  assert.equal(calls, 1);
  controller.close();
});

test('capture enforces its byte budget and JSON boundaries before analysis or commit', async () => {
  const controller = createReviewedInput({ maxBytes: 3, analyze: async () => ({}), commit: async () => ({}) });
  await assert.rejects(controller.capture({ blob: new Blob(['four']), context: {} }), /3-byte/);
  await assert.rejects(controller.capture({ blob: new Blob(['ok']), context: { version: NaN } }), /plain JSON/);
  assert.equal(controller.snapshot.candidate, null);
  controller.close();
});

for (const reason of ['cancel', 'timeout', 'view-close']) {
  test(`bounded initial observation ${reason} does not own or close the signing session`, async () => {
    const f = fixture();
    const stop = new AbortController();
    f.session.readView = async () => new Promise<CapturedRead>(() => {});
    const view = createLiveView(asLiveSession(f.session), read);
    const waiting = view.ready({ signal: stop.signal, timeoutMs: reason === 'timeout' ? 20 : 1000 });
    const rejected = assert.rejects(
      waiting,
      (error: Thrown) => reason === 'timeout' ? error.message === 'LIVE_VIEW_TIMEOUT' : reason === 'view-close' ? /closed/i.test(error.message) : error === stop.signal.reason,
    );
    if (reason === 'cancel') stop.abort(Error('caller cancelled'));
    if (reason === 'view-close') view.close();
    await rejected;
    view.close();
    assert.equal(f.closedSessions, 0);
    assert.equal(f.observers, 0);
  });
}

test('a late invalidation still rederives after the first coherent captured read satisfies initial observation', async () => {
  const f = fixture();
  const reads: Array<PromiseWithResolvers<CapturedRead>> = [];
  f.session.readView = () => { const next = deferred<CapturedRead>(); reads.push(next); return next.promise; };
  const view = createLiveView(asLiveSession(f.session), read);
  const ready = view.ready({ timeoutMs: 1000 });
  await tick();
  f.change();
  reads[0].resolve({ revision: revision('obsolete'), query: () => ['old'], release() {} });
  assert.deepEqual(await ready, { revision: revision('obsolete'), value: ['old'] });
  await tick();
  assert.equal(reads.length, 2, 'the invalidation is not lost');
  reads[1].resolve({ revision: revision('current'), query: () => ['current'], release() {} });
  await tick();
  assert.deepEqual(view.snapshot, { revision: revision('current'), value: ['current'] });
  view.close();
});

for (const failure of [Error('query unavailable'), null, undefined, 0]) {
  test(`exact query failure ${String(failure)} stays a view error, not an authoring failure`, async () => {
    const f = fixture();
    const errors: unknown[] = [];
    f.session.readView = async () => ({ revision: revision('schema-changed'), query() { throw failure; }, release() {} });
    const view = createLiveView(asLiveSession(f.session), read, { onError: value => errors.push(value) });
    await assert.rejects(view.ready({ timeoutMs: 100 }), error => Object.is(error, failure));
    assert.equal(view.snapshot, null);
    assert.equal(f.session.status.canAuthor, true);
    assert.ok(errors.some(error => Object.is(error, failure)));
    view.close();
  });
}

test('many retained operation views bound Worker reads and keep unresolved intents observable', async () => {
  const f = fixture();
  let active = 0;
  let maximum = 0;
  f.session.operations.get = async id => {
    maximum = Math.max(maximum, ++active);
    await tick();
    active--;
    return { inspect: async () => ({ applicationId: 'app', operationId: id, stored: true, materialized: { outcome: 'rejected' } }) };
  };
  const views = Array.from({ length: 60 }, (_, i) => createOperationView(asOpSession(f.session), { operationId: String(i), observeSessionChanges: true }));
  try {
    await Promise.all(views.map(view => view.refresh()));
    f.change();
    f.status({});
    await Promise.all(views.map(view => view.refresh()));
    assert.ok(maximum <= 4, `at most four concurrent inspection reads, saw ${maximum}`);
    assert.equal(views.filter(view => view.snapshot.inspection?.materialized?.outcome === 'rejected').length, 60);
  } finally { views.forEach(view => view.close()); }
  await tick();
  assert.equal(f.observers, 0);
});

test('closing queued operation views cancels their observers without late error callbacks', async () => {
  const f = fixture();
  const gate = deferred<undefined>();
  const errors: unknown[] = [];
  f.session.operations.get = async () => { await gate.promise; return null; };
  const views = Array.from({ length: 20 }, (_, i) => createOperationView(asOpSession(f.session), {
    operationId: String(i), observeSessionChanges: true, onError: error => errors.push(error),
  }));
  await tick();
  views.forEach(view => view.close());
  gate.resolve(undefined);
  await tick();
  await tick();
  assert.deepEqual(errors, []);
  assert.equal(f.observers, 0);
});

test('control surfaces capture browser interactions and replay controlled inputs in a fresh renderer', async t => {
  const { existsSync } = await import('node:fs');
  const { chromium } = await import('@playwright/test');
  if (!existsSync(chromium.executablePath())) { t.skip('Playwright Chromium is not installed in headless check'); return; }
  const { createControlSurface } = await import('@chronolog/wasm-os/control-surface');
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const init = async () => {
    const page = await browser.newPage();
    await page.setContent(`<form>
      <label>Quantity <input id="quantity" value="one"></label>
      <label>Location <input id="location" value="north"></label>
      <label>Password <input id="password" type="password" value="hidden-sentinel"></label>
      <label>Email <input id="email" type="email" value="secret@example.test"></label>
      <input type="hidden" name="token" value="unread-sentinel">
      <label>Choice <select id="choice"><option>First</option><option>Second</option></select></label>
      <label>Enabled <input id="enabled" type="checkbox"></label>
      <button id="increase" type="button">Increase</button>
    </form><div id="qt"></div>`);
    await page.evaluate(source => {
      const w = window as unknown as TestWindow;
      const field = document.getElementById('quantity') as HTMLInputElement;
      const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!;
      let last = field.value;
      Object.defineProperty(field, 'value', {
        get: () => native.get!.call(field),
        set(value: string) { last = value; native.set!.call(field, value); },
      });
      const shadow = document.getElementById('qt')!.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<div id="slider" role="slider" aria-label="Qt zoom" aria-valuenow="0"></div><label>Name <input id="qt-field" value="initial"></label>';
      const slider = shadow.getElementById('slider')!;
      w.count = 0;
      field.addEventListener('input', () => {
        if (field.value === last) return;
        last = field.value;
        queueMicrotask(() => { slider.setAttribute('aria-valuenow', String(field.value.length)); });
      });
      document.getElementById('increase')!.onclick = () => { w.count++; };
      w.actions = [];
      w.surface = (0, eval)(`(${source})`)({ settleMs: 16, onAction: (action: unknown) => w.actions.push(action) });
    }, createControlSurface.toString());
    return page;
  };

  const a = await init();
  await a.getByLabel('Quantity').fill('four');
  await a.waitForFunction(() => (window as unknown as TestWindow).actions.length === 1);
  const text = await a.evaluate(() => (window as unknown as TestWindow).surface.describe());
  assert.equal(text.summary, 'Edit field');
  assert.match(JSON.stringify(text.command), /four/u);
  await a.getByLabel('Choice').selectOption({ label: 'Second' });
  await a.getByLabel('Enabled').check();
  await a.locator('#qt input').fill('shadow');
  await a.waitForFunction(() => {
    const w = window as unknown as TestWindow;
    return w.surface.observe().includes('shadow') && w.actions.length >= 2;
  });
  const observed = await a.evaluate(() => (window as unknown as TestWindow).surface.observe());
  assert.ok((JSON.parse(observed) as { controls: Array<{ kind: string; value: string }> }).controls.some(item => item.kind === 'aria:number' && item.value === '4'));
  for (const secret of ['hidden-sentinel', 'secret@example.test', 'unread-sentinel', 'Qt zoom']) {
    assert.ok(!observed.includes(secret));
  }
  const bytes = await a.evaluate(() => [...(window as unknown as TestWindow).surface.save()]);

  const b = await init();
  await b.evaluate(async command => (window as unknown as TestWindow).surface.perform(command), text.command);
  assert.equal(await b.getByLabel('Quantity').inputValue(), 'four');
  assert.equal(await b.locator('#qt [role=slider]').getAttribute('aria-valuenow'), '4');
  await b.evaluate(async saved => (window as unknown as TestWindow).surface.restore(Uint8Array.from(saved)), bytes);
  assert.equal(await b.evaluate(() => (window as unknown as TestWindow).surface.observe()), observed);
  assert.deepEqual(await b.evaluate(() => (window as unknown as TestWindow).actions), []);

  const c = await init();
  await c.evaluate(() => {
    const quantity = document.getElementById('quantity')!.parentElement!;
    const location = document.getElementById('location')!.parentElement!;
    quantity.before(location);
  });
  await assert.rejects(c.evaluate(async saved => (window as unknown as TestWindow).surface.restore(Uint8Array.from(saved)), bytes), /Invalid control checkpoint entry/u);
  assert.equal(await c.getByLabel('Quantity').inputValue(), 'one');
  await assert.rejects(c.evaluate(async command => (window as unknown as TestWindow).surface.perform(command), ['set', 'r.fake', 'input:text', 'changed']), /target is unavailable/u);
  assert.equal(await c.getByLabel('Location').inputValue(), 'north');
});

test('control surfaces preserve repeated activations and fall back for oversized action commands', async t => {
  const { existsSync } = await import('node:fs');
  const { chromium } = await import('@playwright/test');
  if (!existsSync(chromium.executablePath())) { t.skip('Playwright Chromium is not installed in headless check'); return; }
  const { createControlSurface } = await import('@chronolog/wasm-os/control-surface');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<button id="increment" type="button">Increment</button><input id="note">');
  await page.evaluate(source => {
    const w = window as unknown as TestWindow;
    w.count = 0;
    w.actions = [];
    document.getElementById('increment')!.onclick = () => { w.count++; };
    w.surface = (0, eval)(`(${source})`)({
      settleMs: 45, onAction: (action: unknown) => w.actions.push(action),
    });
  }, createControlSurface.toString());
  await page.getByRole('button').dblclick();
  await page.waitForFunction(() => (window as unknown as TestWindow).actions.length === 1);
  const activation = await page.evaluate(() => (window as unknown as TestWindow).surface.describe());
  assert.ok(activation.command);
  assert.equal(activation.command[0], 'sequence');
  assert.equal(JSON.parse(String(activation.command[1])).length, 2);
  await page.evaluate(command => (window as unknown as TestWindow).surface.perform(command), activation.command);
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).count), 4);
  await page.locator('#note').fill('x'.repeat(2500));
  await page.waitForFunction(() => (window as unknown as TestWindow).actions.length === 2);
  assert.equal(await page.evaluate(() => (window as unknown as TestWindow).surface.describe().command), null);
  assert.equal(await page.locator('#note').inputValue(), 'x'.repeat(2500));
});
