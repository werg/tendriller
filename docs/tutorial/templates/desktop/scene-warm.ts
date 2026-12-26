// Warming the primary scene before its click. The scene's first Python start is cold: the
// interpreter's job program and its library come from the host into this browser's store, are
// verified, and the program is compiled, before Python runs a line (a fresh browser measured
// 10.9 s from the click to the first output). A warm runs the scene's own operation earlier, as a
// private simulation: the reducer path, with nothing written and no process left behind. The
// click then finds the content held and the program compiled.
//
// `warm` does it. It runs at most once per page: when the desktop is next idle (`whenIdle`), or at
// once when the pointer or focus reaches the scene's button (`now`), and only while `ready()`
// says the scene can run here. A page that saves data or is hidden does not warm. A failed warm is
// not retried: the click then starts cold, as it would without one. The click waits for a warm in
// flight (`settled`, at most `waitMs`) instead of starting a second cold run beside it; after the
// click no warm starts, since the click's own run warms what a warm would.
//
// A warm never competes with what the person asked for: anything else they open or start calls
// `yieldTo()`, which aborts a warm in flight (`warm` gets an AbortSignal) and keeps an idle warm
// from starting for `quietMs`. A yielded warm is not done: it runs again when the desktop is next
// idle after that, or at once on intent (the scene's own button, whose click still waits for it).
// Pure: no DOM.

const defaultIdle = (run: () => void) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 4_000 });
  else setTimeout(run, 1_000);
};

export interface SceneWarmOptions {
  warm: (signal: AbortSignal) => unknown;
  ready?: () => unknown;
  savesData?: () => unknown;
  isHidden?: () => unknown;
  idle?: (run: () => void) => void;
  waitMs?: number;
  quietMs?: number;
  clock?: () => number;
  later?: (run: () => void, ms: number) => unknown;
  onError?: (error: unknown) => unknown;
}

/**
 * A warmer for one scene: `{ whenIdle(), now(), settled(), state }`. `state` is `cold`,
 * `scheduled` (waiting for idle), `warming` or `done` (warmed, or failed and not retried).
 */
export function createSceneWarm({
  warm,
  ready = () => true,
  savesData = () => false,
  isHidden = () => false,
  idle = defaultIdle,
  waitMs = 15_000,
  quietMs = 10_000,
  clock = () => performance.now(),
  later = (run, ms) => setTimeout(run, ms),
  onError = error => console.warn('Warming the scene', error),
}: SceneWarmOptions) {
  let state = 'cold';
  let inFlight: Promise<unknown> | null = null;
  let controller: AbortController | null = null;
  let quietUntil = -Infinity;
  let clicked = false;
  function scheduleIdle() {
    state = 'scheduled';
    idle(() => { if (state === 'scheduled') start(); });
  }
  function start({ intent = false } = {}) {
    if (inFlight || state === 'done') return;
    if (clicked) { state = 'done'; return; }
    if (isHidden() || savesData() || !ready()) {
      if (state === 'scheduled') state = 'cold';
      return;
    }
    // Something the person started is still settling: an idle warm waits until it has
    const quiet = quietUntil - clock();
    if (!intent && quiet > 0) {
      state = 'scheduled';
      later(() => { if (state === 'scheduled') scheduleIdle(); }, quiet);
      return;
    }
    state = 'warming';
    const ownController = controller = new AbortController();
    inFlight = Promise.resolve().then(() => warm(ownController.signal)).then(() => { state = 'done'; }, error => {
      if (ownController.signal.aborted) { state = 'cold'; return; }
      onError(error);
      state = 'done';
    }).finally(() => {
      if (controller === ownController) controller = null;
      inFlight = null;
      // Yielded while it ran: warm again once the desktop is quiet
      if (state === 'cold' && ownController.signal.aborted) start();
    });
  }
  return {
    get state() { return state; },
    /** Warm when the desktop is next idle. */
    whenIdle() {
      if (state !== 'cold') return;
      scheduleIdle();
    },
    /** Warm now: someone is about to start the scene. */
    now: () => start({ intent: true }),
    /** The person opened or started something else: abort a warm in flight and keep quiet for `quietMs`. */
    yieldTo() {
      quietUntil = Math.max(quietUntil, clock() + quietMs);
      controller?.abort(Object.assign(new Error('The person started something else'), { name: 'AbortError' }));
    },
    /** The click: resolves once no warm is in flight, or after `waitMs`, and no warm starts after it; never rejects. */
    settled() {
      clicked = true;
      if (!inFlight) {
        state = 'done';
        return Promise.resolve();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([inFlight, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })])
        .finally(() => clearTimeout(timer));
    },
  };
}
