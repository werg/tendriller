// The Desktop's guided tour: a short, skippable sequence of steps, each one a real action on the
// real machine (it opens the real shared terminal, the real Game of Life, the real notebook) and
// each one finished by a real event (a command ran, a person joined), never by a timer or a
// simulated peer. Any part of the Desktop registers its own steps:
//
//   import { registerTourStep } from './tour.mjs';
//   const unregister = registerTourStep({
//     id: 'rewind',                 // unique; registering an id again replaces that step
//     order: 50,                    // position (lower first); built-in steps use 10..60
//     title: 'Rewind it',           // plain words, one line
//     body: 'Delete a file, then drag the history bar back to before you did.',
//     available: ctx => true,       // optional: offered only when this holds (app installed, can write)
//     run: async ctx => {},         // optional: the real action when the step starts (open the window)
//     act: { label: 'Do it for me', run: async ctx => {} },   // optional: a real action for the visitor
//     done: async (ctx, signal) => {},  // optional: resolves on the real event that completes the step
//   });
//
// `ctx` is what the page gives the tour (`startTour(ctx)`, built in together.mjs):
//   openScene(id)       a Welcome scene (desktop-scenes.mjs: 'terminal', 'life', 'rewind', ...)
//   openApp(id)         an app by launcher id ('notebook', 'chess', ...)
//   has(id)             whether that app is on this desktop
//   invite()            the invite dialog for this page (link and QR code)
//   runShared(cmd)      run a command in the shared terminal (opens one if needed), for real
//   state()             { windows, people, shellLast, canWrite, me }: shellLast changes whenever a
//                       command finishes in a shared terminal; people are the others online
//   waitFor(test, signal)  resolves when test(state()) holds, checked on every change
//   signal              aborts when the tour ends
// A step without `done` is finished with Next. Pure registry and DOM runner; no network of its own.

import { announce, button as osButton } from './desktop-design.mjs';

/** What `state()` answers. @typedef {{ windows: import('./desktop-store.mjs').DesktopWindow[], people: unknown[], shellLast?: unknown, canWrite?: unknown, me?: unknown }} TourState */
/**
 * What the page gives the tour's steps (built in together.mjs; see above).
 * @typedef {object} TourContext
 * @property {(id: string) => unknown} openScene
 * @property {(id: string) => unknown} openApp
 * @property {(id: string) => unknown} has
 * @property {() => unknown} invite
 * @property {(command: string) => unknown} runShared
 * @property {() => TourState} state
 * @property {(test: (state: TourState) => unknown, signal?: AbortSignal) => Promise<void>} waitFor
 * @property {AbortSignal} signal
 * @property {() => unknown} [onEnd]
 */
/** @typedef {{ id: string, title: string, body?: string, order?: number, available?: (ctx: TourContext) => unknown, run?: (ctx: TourContext) => unknown, act?: { label: string, run: (ctx: TourContext) => unknown }, done?: (ctx: TourContext, signal: AbortSignal) => unknown }} TourStep */
/** A registered step, with its defaults filled in. @typedef {TourStep & { body: string, order: number }} RegisteredStep */

/** @type {Map<string, Readonly<RegisteredStep>>} */
const steps = new Map();
/** @type {Set<() => unknown>} */
const listeners = new Set();
const ID = /^[a-z0-9][a-z0-9._-]{0,47}$/u;

/** Register step `step` (see above); returns its unregister. */
export function registerTourStep(/** @type {TourStep} */ step) {
  if (!step || typeof step !== 'object') throw new TypeError('A tour step is an object');
  const { id, title, body = '', order = 100, available, run, act, done } = step;
  if (typeof id !== 'string' || !ID.test(id)) throw new TypeError('A tour step needs an id like "rewind" or "ux1.restore"');
  if (typeof title !== 'string' || !title.trim() || title.length > 80) throw new TypeError('A tour step needs a short title');
  if (typeof body !== 'string' || body.length > 400) throw new TypeError('A tour step\'s body is at most 400 characters');
  if (!Number.isFinite(order)) throw new TypeError('A tour step\'s order is a number');
  for (const [name, fn] of [['available', available], ['run', run], ['done', done]]) {
    if (fn !== undefined && typeof fn !== 'function') throw new TypeError(`A tour step's ${name} is a function`);
  }
  if (act !== undefined && (typeof act?.label !== 'string' || !act.label || typeof act.run !== 'function')) {
    throw new TypeError('A tour step\'s act is { label, run }');
  }
  const entry = Object.freeze({ id, title, body, order, available, run, act, done });
  steps.set(id, entry);
  for (const fn of listeners) fn();
  return () => { if (steps.get(id) === entry) { steps.delete(id); for (const fn of listeners) fn(); } };
}

/** The steps offered now, in order (ties by id). A step whose `available` throws is left out. */
export function tourSteps(/** @type {TourContext} */ ctx) {
  return [...steps.values()]
    .filter(step => { try { return !step.available || Boolean(step.available(ctx)); } catch { return false; } })
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
}

/** Called whenever a step is registered or removed. */
export function onTourStepsChange(/** @type {() => unknown} */ listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// The Desktop's own steps. Other tracks replace or add to them by id.
registerTourStep({
  id: 'invite', order: 10, title: 'Bring a second screen',
  body: 'Open this page on your phone, or in another browser or a private window. Everything below happens on both screens at once.',
  act: { label: 'Show the QR code', run: ctx => ctx.invite() },
  done: (ctx, signal) => ctx.waitFor(state => state.people.length > 0, signal),
});
registerTourStep({
  id: 'shell', order: 20, title: 'Type in the shared terminal',
  body: 'Run a command in the shared terminal. Everyone on this page sees it and its output, on their own screen.',
  available: ctx => ctx.state().canWrite,
  run: ctx => ctx.openScene('terminal'),
  act: { label: 'Run "echo hello" for me', run: ctx => ctx.runShared(`echo "hello from ${String(ctx.state().me).replace(/["\\$`]/gu, '')}"`) },
  done: async (ctx, signal) => {
    const before = ctx.state().shellLast;
    await ctx.waitFor(state => state.shellLast !== before, signal);
  },
});
registerTourStep({
  id: 'life', order: 30, title: 'Draw in the Game of Life together',
  body: 'Click or drag on the board to add cells. Someone with the page open sees your cursor and your cells as you draw.',
  available: ctx => ctx.has('life'),
  run: ctx => ctx.openScene('life'),
});
registerTourStep({
  id: 'notebook', order: 40, title: 'Run a notebook cell',
  body: 'Each cell runs in Python in your browser. The output is saved for everyone; others see which cell you are in.',
  available: ctx => ctx.has('notebook'),
  run: ctx => ctx.openApp('notebook'),
});
registerTourStep({
  id: 'rewind', order: 50, title: 'Rewind',
  body: 'This puzzle opens with three moves already made. Pick an earlier move in its history, then Fork to play on from there.',
  available: ctx => ctx.has('fifteen'),
  run: ctx => ctx.openScene('rewind'),
});

/** @type {HTMLElement | null} */
let card = null;
/** @type {{ stop(): void } | null} */
let running = null;

const button = (/** @type {string} */ label, primary = false) => osButton(label, { variant: primary ? 'primary' : 'secondary', size: 'sm' });

/**
 * Start the tour with page context `ctx` (see above), at step index `from`. Returns
 * `{ stop() }`. Starting again stops the running tour first. Escape ends it.
 */
export function startTour(/** @type {TourContext} */ ctx, { from = 0 } = {}) {
  running?.stop();
  const stop = new AbortController();
  let index = from;
  /** @type {AbortController | null} */
  let stepAbort = null;
  card ??= (() => {
    const el = document.createElement('section');
    el.className = 'tour-card os-panel';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'false');
    el.setAttribute('aria-labelledby', 'tour-card-title');
    el.innerHTML = '<small class="tour-progress"></small><h3 id="tour-card-title"></h3><p class="tour-body"></p>' +
      '<p class="tour-status"></p><div class="tour-buttons"></div>';
    return el;
  })();
  const view = card;
  const part = (/** @type {string} */ selector) => /** @type {PageElement} in the card's markup */ (view.querySelector(selector));
  (document.fullscreenElement ?? document.body).append(view);
  view.hidden = false;
  const onKey = (/** @type {KeyboardEvent} */ event) => { if (event.key === 'Escape' && view.contains(document.activeElement)) controller.stop(); };
  document.addEventListener('keydown', onKey);

  function show() {
    stepAbort?.abort();
    const list = tourSteps(ctx);
    if (index >= list.length) { controller.stop(); return; }
    const step = list[index];
    const signal = (stepAbort = new AbortController()).signal;
    const status = part('.tour-status');
    view.dataset.step = step.id;
    part('.tour-progress').textContent = `Tour · step ${index + 1} of ${list.length}`;
    part('#tour-card-title').textContent = step.title;
    part('.tour-body').textContent = step.body;
    status.textContent = '';
    delete view.dataset.done;
    announce(`Tour step ${index + 1} of ${list.length}: ${step.title}`);
    const next = button(index + 1 < list.length ? (step.done ? 'Skip' : 'Next') : 'Finish', !step.done);
    next.dataset.tour = 'next';
    next.onclick = () => { index++; show(); };
    const end = button('End tour');
    end.dataset.tour = 'end';
    end.onclick = () => controller.stop();
    const buttons = [];
    const offered = step.act;
    if (offered) {
      const act = button(offered.label, true);
      act.dataset.tour = 'act';
      act.onclick = async () => {
        act.disabled = true;
        try { await offered.run(ctx); } catch (error) { status.textContent = /** @type {Error | undefined} */ (error)?.message ?? String(error); }
        finally { act.disabled = false; }
      };
      buttons.push(act);
    }
    part('.tour-buttons').replaceChildren(...buttons, next, end);
    const fail = (/** @type {unknown} */ error) => { if (!signal.aborted) { const text = /** @type {Error | undefined} */ (error)?.message ?? String(error); status.textContent = text; announce(text); } };
    void Promise.resolve().then(() => step.run?.(ctx)).catch(fail);
    const done = step.done;
    if (done) {
      void Promise.resolve().then(() => done(ctx, signal)).then(() => {
        if (signal.aborted) return;
        view.dataset.done = '1';
        status.textContent = 'Done.';
        next.textContent = index + 1 < tourSteps(ctx).length ? 'Next' : 'Finish';
        next.classList.add('primary');
        announce(`${step.title}: done.`);
        next.focus({ preventScroll: true });
      }, fail);
    }
  }

  const offSteps = onTourStepsChange(() => { if (!stop.signal.aborted) part('.tour-progress').textContent = `Tour · step ${index + 1} of ${tourSteps(ctx).length}`; });
  const controller = {
    stop() {
      if (stop.signal.aborted) return;
      stop.abort();
      stepAbort?.abort();
      offSteps();
      document.removeEventListener('keydown', onKey);
      view.hidden = true;
      ctx.onEnd?.();
      if (running === controller) running = null;
    },
    get step() { return stop.signal.aborted ? null : tourSteps(ctx)[index]?.id ?? null; },
    get active() { return !stop.signal.aborted; },
  };
  running = controller;
  show();
  view.querySelector('button')?.focus({ preventScroll: true });
  return controller;
}

/**
 * `waitFor` for a tour context: resolves when `test(read())` holds, checked now and after each
 * `subscribe(listener)` notification; rejects when `signal` aborts.
 * @template S
 * @param {() => S} read
 * @param {(listener: () => unknown) => () => unknown} subscribe
 * @param {(state: S) => unknown} test
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function waitForState(read, subscribe, test, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    /** @type {() => unknown} */
    let off = () => {};
    const check = () => {
      let ok = false;
      try { ok = Boolean(test(read())); } catch { ok = false; }
      if (ok) { off(); signal?.removeEventListener('abort', abort); resolve(); }
      return ok;
    };
    const abort = () => { off(); reject(signal?.reason); };
    if (check()) return;
    off = subscribe(check);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
