import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createActivityTracker,
  mountActivityHud,
  type ActivitySnapshot,
  type ContentProgressEvent,
} from '../../docs/tutorial/shared/helpers/activity-progress.ts';
import { present } from './helpers/present.ts';

interface TimeoutEntry {
  fn: () => void;
  at: number;
}

interface IntervalEntry {
  fn: () => void;
  step: number;
  at: number;
}

interface FakeClock {
  now(): number;
  setTimeoutFn(fn: () => void, ms?: number): unknown;
  clearTimeoutFn(id: unknown): void;
  setIntervalFn(fn: () => void, ms?: number): unknown;
  clearIntervalFn(id: unknown): void;
  advance(ms: number): void;
  pendingTimers(): number;
}

function makeFakeClock(start = 10_000): FakeClock {
  let time = start;
  let nextId = 1;
  const timeouts = new Map<number, TimeoutEntry>();
  const intervals = new Map<number, IntervalEntry>();
  return {
    now: () => time,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, at: time + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeoutFn(id) { timeouts.delete(id as number); },
    setIntervalFn(fn, ms) {
      const id = nextId++;
      const step = Math.max(1, Number(ms) || 1);
      intervals.set(id, { fn, step, at: time + step });
      return id;
    },
    clearIntervalFn(id) { intervals.delete(id as number); },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        let nextAt = Infinity;
        let kind: 'timeout' | 'interval' | null = null;
        let pickId: number | null = null;
        for (const [id, entry] of timeouts) {
          if (entry.at <= target && entry.at < nextAt) {
            nextAt = entry.at;
            kind = 'timeout';
            pickId = id;
          }
        }
        for (const [id, entry] of intervals) {
          if (entry.at <= target && entry.at < nextAt) {
            nextAt = entry.at;
            kind = 'interval';
            pickId = id;
          }
        }
        if (pickId === null) break;
        time = nextAt;
        if (kind === 'timeout') {
          const entry = timeouts.get(pickId);
          timeouts.delete(pickId);
          entry?.fn();
        } else {
          const entry = intervals.get(pickId);
          if (entry) {
            entry.at = time + entry.step;
            entry.fn();
          }
        }
      }
      time = target;
    },
    pendingTimers() { return timeouts.size + intervals.size; },
  };
}

interface FakeElement {
  tag: string;
  className: string;
  textContent: string;
  hidden: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeElement[];
  parentNode: FakeElement | null;
  setAttribute(k: string, v: unknown): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  append(...nodes: (string | Node | FakeElement)[]): void;
  remove(): void;
  findClass(cls: string): FakeElement | null;
}

interface FakeDom {
  body: FakeElement;
  fullscreenElement: FakeElement | null;
  createElement(tag: string): FakeElement;
  addEventListener(type: string, fn: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, fn: EventListenerOrEventListenerObject): void;
}

function makeFakeDom(): FakeDom {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const makeEl = (tag: string): FakeElement => {
    const attrs = new Map<string, string>();
    const el: FakeElement = {
      tag,
      className: '',
      textContent: '',
      hidden: false,
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...nodes) {
        for (const raw of nodes) {
          if (typeof raw === 'string' || !('parentNode' in raw) || !('findClass' in raw)) continue;
          const node = raw as FakeElement;
          if (node.parentNode) {
            node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
          }
          node.parentNode = el;
          el.children.push(node);
        }
      },
      remove() {
        if (!el.parentNode) return;
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
        el.parentNode = null;
      },
      findClass(cls) {
        if (el.className === cls) return el;
        for (const c of el.children) {
          const hit = c.findClass(cls);
          if (hit) return hit;
        }
        return null;
      },
    };
    return el;
  };
  const body = makeEl('body');
  return {
    body,
    fullscreenElement: null,
    createElement: makeEl,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
  };
}

test('fast operations (<1s) never reveal and emit zero notifications', () => {
  const clock = makeFakeClock();
  const seen: ActivitySnapshot[] = [];
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, onChange: (s) => seen.push(s) });

  const h = tracker.start('Terminal', { detail: 'Running ls…' });
  clock.advance(450);
  h.update('Almost done…');
  clock.advance(450);
  assert.equal(tracker.snapshot().visible.length, 0);
  h.done();
  clock.advance(500);

  assert.equal(seen.length, 0, 'sub-second task must not flicker or notify HUD');
  assert.equal(clock.pendingTimers(), 0, 'no leaked timers after completion');
  tracker.destroy();
});

test('operations crossing 1s reveal with stage updates, elapsed time, and clear on completion or failure', async () => {
  const clock = makeFakeClock();
  const seen: ActivitySnapshot[] = [];
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, tickMs: 500, onChange: (s) => seen.push(s) });

  const h = tracker.start('Python', { detail: 'Evaluating…' });
  clock.advance(999);
  assert.equal(seen.length, 0);

  clock.advance(1);
  assert.equal(seen.length, 1);
  const firstPrimary = present(seen[0].primary);
  assert.equal(firstPrimary.title, 'Python');
  assert.equal(firstPrimary.detail, 'Evaluating…');
  assert.equal(firstPrimary.elapsedSec, 1);
  assert.equal(firstPrimary.indeterminate, true);

  clock.advance(1000);
  h.update('Downloading 6.4 of 14.8 MB · 43%', { received: 6_400_000, total: 14_800_000, fraction: 6_400_000 / 14_800_000 });
  const snap = tracker.snapshot();
  const primary = present(snap.primary);
  assert.equal(primary.elapsedSec, 2);
  assert.equal(primary.indeterminate, false);
  assert.equal(Math.floor(present(primary.fraction) * 100), 43);

  h.done();
  assert.equal(tracker.snapshot().visible.length, 0);
  assert.equal(clock.pendingTimers(), 0);

  // Rejection via track() also clears immediately and rethrows
  let rejectRun: (error: Error) => void = () => assert.fail('the tracked run has not started');
  const p = tracker.track('Shared Room', () => new Promise((_, rej) => { rejectRun = rej; }), { detail: 'Creating…' });
  clock.advance(1200);
  assert.equal(present(tracker.snapshot().primary).title, 'Shared Room');
  rejectRun(new Error('network_down'));
  await assert.rejects(p, /network_down/u);
  assert.equal(tracker.snapshot().visible.length, 0);
  assert.equal(clock.pendingTimers(), 0);
  tracker.destroy();
});

test('attachContentProgress enriches active tasks and surfaces standalone >1s cold downloads', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, throttleMs: 0 });
  const progress: { emit: ((event: ContentProgressEvent) => void) | null } = { emit: null };
  const off = tracker.attachContentProgress((fn) => {
    progress.emit = fn;
    return () => { progress.emit = null; };
  });

  // 1. Untracked cold CAS download lasting >1s surfaces implicit activity with determinate %
  present(progress.emit)({ ref: 'sha256-aaa', received: 2_500_000, total: 10_000_000, done: false });
  clock.advance(1000);
  let snap = tracker.snapshot();
  let primary = present(snap.primary);
  assert.equal(primary.title, 'Loading workspace data');
  assert.equal(primary.implicit, true);
  assert.equal(primary.fraction, 0.25);
  assert.equal(primary.transferText, '2.5 MB / 10 MB · 25%');

  // 2. Starting an explicit user operation seamlessly takes over and inherits the live transfer bytes
  const explicit = tracker.start('Terminal', { detail: 'Running python3…', delayMs: 0 });
  snap = tracker.snapshot();
  primary = present(snap.primary);
  assert.equal(snap.visible.length, 1);
  assert.equal(primary.title, 'Terminal');
  assert.equal(primary.fraction, 0.25);

  // 3. Adding a second transfer with unknown total stays strictly honest (indeterminate, shows bytes)
  present(progress.emit)({ ref: 'sha256-bbb', received: 500_000, total: undefined, done: false });
  snap = tracker.snapshot();
  primary = present(snap.primary);
  assert.equal(primary.fraction, null);
  assert.equal(primary.indeterminate, true);
  assert.equal(primary.transferText, '3.0 MB');

  // 4. Unknown-total ref completes -> determinate % resumes for remaining ref
  present(progress.emit)({ ref: 'sha256-bbb', received: 500_000, done: true });
  present(progress.emit)({ ref: 'sha256-aaa', received: 7_500_000, total: 10_000_000, done: false });
  snap = tracker.snapshot();
  assert.equal(present(snap.primary).fraction, 0.75);

  // 5. All done -> clears cleanly
  present(progress.emit)({ ref: 'sha256-aaa', received: 10_000_000, total: 10_000_000, done: true });
  explicit.done();
  assert.equal(tracker.snapshot().visible.length, 0);

  off();
  assert.equal(progress.emit, null);
  tracker.destroy();
});

test('mountActivityHud renders determinate/indeterminate states, coalesces +N more, and avoids duplicate byte text', () => {
  const prevDoc = globalThis.document;
  const fakeDoc = makeFakeDom();
  globalThis.document = fakeDoc as unknown as Document;
  try {
    const clock = makeFakeClock();
    const tracker = createActivityTracker({ ...clock, delayMs: 1000 });
    const hud = mountActivityHud(tracker, { getRoot: () => fakeDoc.body as unknown as HTMLElement });
    // The HUD's element here is this test's fake, searched by class.
    const found = (cls: string): FakeElement => {
      const root = hud.element as unknown as FakeElement;
      return present(root.findClass(cls), `missing .${cls}`);
    };

    assert.equal(hud.element.hidden, true);
    assert.equal(fakeDoc.body.children.length, 0, 'HUD does not mount into body while hidden');

    const a = tracker.start('Freedoom', { detail: 'Downloading…' });
    clock.advance(1000);
    assert.equal(hud.element.hidden, false);
    assert.equal(found('os-progress-title').textContent, 'Freedoom');
    assert.equal(found('os-progress-track').dataset.indeterminate, 'true');
    assert.equal(found('os-progress-stats').textContent, '1s');

    // When detail already includes MB/%, stats only shows elapsed seconds (no redundant bytes)
    a.update('Downloading 6.4 of 14.8 MB · 43%', { received: 6_400_000, total: 14_800_000, fraction: 0.43 });
    assert.equal(found('os-progress-track').dataset.indeterminate, 'false');
    assert.equal(found('os-progress-track').getAttribute('aria-valuenow'), '43');
    assert.equal(found('os-progress-fill').style.width, '43%');
    assert.equal(found('os-progress-stats').textContent, '1s');

    // Second >1s task displays +1 more pill
    const b = tracker.start('Python', { detail: 'Evaluating…', delayMs: 0 });
    assert.equal(found('os-progress-more').hidden, false);
    assert.equal(found('os-progress-more').textContent, '+1 more');

    a.done();
    b.done();
    assert.equal(hud.element.hidden, true);

    hud.destroy();
    tracker.destroy();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('a live download survives a short foreground task and detaches on teardown', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker(clock);
  let progress: (event: ContentProgressEvent) => void = () => assert.fail('nothing subscribed to progress');
  let removed = 0;
  const off = tracker.attachContentProgress((fn) => {
    progress = fn;
    return () => { removed++; };
  });
  progress({ ref: 'a', received: 10, total: 40 });
  clock.advance(1100);
  const action = tracker.start('Save');
  assert.equal(tracker.snapshot().primary?.fraction, 0.25);
  action.done();
  assert.equal(tracker.snapshot().primary?.elapsedMs, 1100);
  const longer = tracker.start('Run', { delayMs: 0 });
  assert.equal(tracker.snapshot().visible.length, 1);
  assert.equal(present(tracker.snapshot().primary).title, 'Run');
  longer.done();
  assert.equal(tracker.snapshot().primary?.implicit, true);
  tracker.destroy();
  assert.equal(removed, 1);
  off();
  assert.equal(removed, 1);
});

test('independent readers of the same ref detach without erasing each other', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker(clock);
  const observe = (received: number) => tracker.attachContentProgress((fn) => {
    fn({ ref: 'a', received, total: 100 });
  });
  const first = observe(30);
  const second = observe(50);
  clock.advance(1000);
  assert.equal(present(tracker.snapshot().primary).fraction, 0.4);
  first();
  assert.equal(present(tracker.snapshot().primary).fraction, 0.5);
  second();
  assert.equal(tracker.snapshot().primary, null);
  tracker.destroy();
});
