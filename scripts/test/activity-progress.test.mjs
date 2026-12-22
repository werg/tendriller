import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createActivityTracker,
  formatActivityBytes,
  mountActivityHud,
} from '../../docs/tutorial/shared/helpers/activity-progress.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeFakeClock(start = 10_000) {
  let time = start;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    now: () => time,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, at: time + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeoutFn(id) { timeouts.delete(id); },
    setIntervalFn(fn, ms) {
      const id = nextId++;
      const step = Math.max(1, Number(ms) || 1);
      intervals.set(id, { fn, step, at: time + step });
      return id;
    },
    clearIntervalFn(id) { intervals.delete(id); },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        let nextAt = Infinity;
        let kind = null;
        let pickId = null;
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

/** @returns {any} */
function makeFakeDom() {
  const listeners = new Map();
  const makeEl = tag => {
    const attrs = new Map();
    const el = {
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
        for (const node of nodes) {
          if (node.parentNode) {
            node.parentNode.children = node.parentNode.children.filter(c => c !== node);
          }
          node.parentNode = el;
          el.children.push(node);
        }
      },
      remove() {
        if (!el.parentNode) return;
        el.parentNode.children = el.parentNode.children.filter(c => c !== el);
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
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
  };
}

test('formatActivityBytes formats KB and MB cleanly', () => {
  assert.equal(formatActivityBytes(0), '');
  assert.equal(formatActivityBytes(-5), '');
  assert.equal(formatActivityBytes(400), '1 KB');
  assert.equal(formatActivityBytes(48_400), '48 KB');
  assert.equal(formatActivityBytes(6_420_000), '6.4 MB');
  assert.equal(formatActivityBytes(14_800_000), '15 MB');
});

test('fast operations (<1s) never reveal and emit zero notifications', () => {
  const clock = makeFakeClock();
  const seen = [];
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, onChange: s => seen.push(s) });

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
  const seen = [];
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, tickMs: 500, onChange: s => seen.push(s) });

  const h = tracker.start('Python', { detail: 'Evaluating…' });
  clock.advance(999);
  assert.equal(seen.length, 0);

  clock.advance(1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].primary.title, 'Python');
  assert.equal(seen[0].primary.detail, 'Evaluating…');
  assert.equal(seen[0].primary.elapsedSec, 1);
  assert.equal(seen[0].primary.indeterminate, true);

  clock.advance(1000);
  h.update('Downloading 6.4 of 14.8 MB · 43%', { received: 6_400_000, total: 14_800_000, fraction: 6_400_000 / 14_800_000 });
  const snap = tracker.snapshot();
  assert.equal(snap.primary.elapsedSec, 2);
  assert.equal(snap.primary.indeterminate, false);
  assert.equal(Math.floor(snap.primary.fraction * 100), 43);

  h.done();
  assert.equal(tracker.snapshot().visible.length, 0);
  assert.equal(clock.pendingTimers(), 0);

  // Rejection via track() also clears immediately and rethrows
  let rejectRun;
  const p = tracker.track('Shared Room', () => new Promise((_, rej) => { rejectRun = rej; }), { detail: 'Creating…' });
  clock.advance(1200);
  assert.equal(tracker.snapshot().primary.title, 'Shared Room');
  rejectRun(new Error('network_down'));
  await assert.rejects(p, /network_down/u);
  assert.equal(tracker.snapshot().visible.length, 0);
  assert.equal(clock.pendingTimers(), 0);
  tracker.destroy();
});

test('attachContentProgress enriches active tasks and surfaces standalone >1s cold downloads', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker({ ...clock, delayMs: 1000, throttleMs: 0 });
  let emitProgress = null;
  const off = tracker.attachContentProgress(fn => {
    emitProgress = fn;
    return () => { emitProgress = null; };
  });

  // 1. Untracked cold CAS download lasting >1s surfaces implicit activity with determinate %
  emitProgress({ ref: 'sha256-aaa', received: 2_500_000, total: 10_000_000, done: false });
  clock.advance(1000);
  let snap = tracker.snapshot();
  assert.equal(snap.primary.title, 'Loading workspace data');
  assert.equal(snap.primary.implicit, true);
  assert.equal(snap.primary.fraction, 0.25);
  assert.equal(snap.primary.transferText, '2.5 MB / 10 MB · 25%');

  // 2. Starting an explicit user operation seamlessly takes over and inherits the live transfer bytes
  const explicit = tracker.start('Terminal', { detail: 'Running python3…', delayMs: 0 });
  snap = tracker.snapshot();
  assert.equal(snap.visible.length, 1);
  assert.equal(snap.primary.title, 'Terminal');
  assert.equal(snap.primary.fraction, 0.25);

  // 3. Adding a second transfer with unknown total stays strictly honest (indeterminate, shows bytes)
  emitProgress({ ref: 'sha256-bbb', received: 500_000, total: undefined, done: false });
  snap = tracker.snapshot();
  assert.equal(snap.primary.fraction, null);
  assert.equal(snap.primary.indeterminate, true);
  assert.equal(snap.primary.transferText, '3.0 MB');

  // 4. Unknown-total ref completes -> determinate % resumes for remaining ref
  emitProgress({ ref: 'sha256-bbb', received: 500_000, done: true });
  emitProgress({ ref: 'sha256-aaa', received: 7_500_000, total: 10_000_000, done: false });
  snap = tracker.snapshot();
  assert.equal(snap.primary.fraction, 0.75);

  // 5. All done -> clears cleanly
  emitProgress({ ref: 'sha256-aaa', received: 10_000_000, total: 10_000_000, done: true });
  explicit.done();
  assert.equal(tracker.snapshot().visible.length, 0);

  off();
  assert.equal(emitProgress, null);
  tracker.destroy();
});

test('concurrent >1s tasks coalesce cleanly with +N more and stay visible until last finishes', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker({ ...clock, delayMs: 1000 });

  const first = tracker.start('Excalidraw', { detail: 'Saving…' });
  const second = tracker.start('File Explorer', { detail: 'Uploading notes.md…' });
  clock.advance(1100);

  let snap = tracker.snapshot();
  assert.equal(snap.visible.length, 2);
  assert.equal(snap.primary.title, 'Excalidraw');
  assert.equal(snap.extraCount, 1);

  first.done();
  snap = tracker.snapshot();
  assert.equal(snap.visible.length, 1);
  assert.equal(snap.primary.title, 'File Explorer');
  assert.equal(snap.extraCount, 0);

  second.done();
  assert.equal(tracker.snapshot().visible.length, 0);
  tracker.destroy();
});

test('mountActivityHud renders determinate/indeterminate states, coalesces +N more, and avoids duplicate byte text', () => {
  const prevDoc = globalThis.document;
  const fakeDoc = makeFakeDom();
  globalThis.document = fakeDoc;
  try {
    const clock = makeFakeClock();
    const tracker = createActivityTracker({ ...clock, delayMs: 1000 });
    const hud = /** @type {any} */ (mountActivityHud(tracker, { getRoot: () => fakeDoc.body }));

    assert.equal(hud.element.hidden, true);
    assert.equal(fakeDoc.body.children.length, 0, 'HUD does not mount into body while hidden');

    const a = tracker.start('Freedoom', { detail: 'Downloading…' });
    clock.advance(1000);
    assert.equal(hud.element.hidden, false);
    assert.equal(hud.element.findClass('os-progress-title').textContent, 'Freedoom');
    assert.equal(hud.element.findClass('os-progress-track').dataset.indeterminate, 'true');
    assert.equal(hud.element.findClass('os-progress-stats').textContent, '1s');

    // When detail already includes MB/%, stats only shows elapsed seconds (no redundant bytes)
    a.update('Downloading 6.4 of 14.8 MB · 43%', { received: 6_400_000, total: 14_800_000, fraction: 0.43 });
    assert.equal(hud.element.findClass('os-progress-track').dataset.indeterminate, 'false');
    assert.equal(hud.element.findClass('os-progress-track').getAttribute('aria-valuenow'), '43');
    assert.equal(hud.element.findClass('os-progress-fill').style.width, '43%');
    assert.equal(hud.element.findClass('os-progress-stats').textContent, '1s');

    // Second >1s task displays +1 more pill
    const b = tracker.start('Python', { detail: 'Evaluating…', delayMs: 0 });
    assert.equal(hud.element.findClass('os-progress-more').hidden, false);
    assert.equal(hud.element.findClass('os-progress-more').textContent, '+1 more');

    a.done();
    b.done();
    assert.equal(hud.element.hidden, true);

    hud.destroy();
    tracker.destroy();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Desktop OS templates wire the unified >1s progress HUD across subsystems', () => {
  const read = rel => readFileSync(join(ROOT, rel), 'utf8');
  const html = read('docs/tutorial/templates/desktop/index.html');
  const page = read('docs/tutorial/templates/desktop/page.mjs');
  const procViews = read('docs/tutorial/templates/desktop/process-views.mjs');
  const sharedGui = read('docs/tutorial/templates/desktop/shared-gui.mjs');
  const workspaceApps = read('docs/tutorial/templates/desktop/workspace-apps.mjs');
  const sharedRooms = read('docs/tutorial/templates/desktop/shared-rooms.mjs');

  assert.match(html, /\.os-progress-hud\b/u);
  assert.match(html, /\.sr-create-progress\b/u);
  assert.match(page, /@tendriller\/kit\/helpers\/activity-progress/u);
  assert.match(page, /createActivityTracker\(\{\s*delayMs:\s*1000\s*\}\)/u);
  assert.match(page, /attachContentProgress\(/u);
  assert.match(procViews, /commitActivity = activity\.start\(/u);
  assert.match(sharedGui, /saveActivity = \(!stage && activity\)/u);
  assert.match(workspaceApps, /saveHandle = activity\?\.start\(/u);
  assert.match(sharedRooms, /sr-create-progress/u);
});

test('a live download survives a short foreground task and detaches on teardown', () => {
  const clock = makeFakeClock();
  const tracker = createActivityTracker(clock);
  let progress, removed = 0;
  const off = tracker.attachContentProgress(fn => { progress = fn; return () => { removed++; }; });
  progress({ ref: 'a', received: 10, total: 40 });
  clock.advance(1100);
  const action = tracker.start('Save');
  assert.equal(tracker.snapshot().primary?.fraction, 0.25);
  action.done();
  assert.equal(tracker.snapshot().primary?.elapsedMs, 1100);
  const longer = tracker.start('Run', { delayMs: 0 });
  assert.equal(tracker.snapshot().visible.length, 1);
  assert.equal(tracker.snapshot().primary.title, 'Run');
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
  const observe = received => tracker.attachContentProgress(fn => {
    fn({ ref: 'a', received, total: 100 });
  });
  const first = observe(30);
  const second = observe(50);
  clock.advance(1000);
  assert.equal(tracker.snapshot().primary.fraction, 0.4);
  first();
  assert.equal(tracker.snapshot().primary.fraction, 0.5);
  second();
  assert.equal(tracker.snapshot().primary, null);
  tracker.destroy();
});
