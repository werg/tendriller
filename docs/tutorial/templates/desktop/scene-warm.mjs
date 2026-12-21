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
// flight (`settled`, at most `waitMs`) instead of starting a second cold run beside it.
// Pure: no DOM.

const defaultIdle = run => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 4_000 });
  else setTimeout(run, 1_000);
};

/**
 * A warmer for one scene: `{ whenIdle(), now(), settled(), state }`. `state` is `cold`,
 * `scheduled` (waiting for idle), `warming` or `done` (warmed, or failed and not retried).
 */
export function createSceneWarm({ warm, ready = () => true, savesData = () => false, isHidden = () => false,
  idle = defaultIdle, waitMs = 15_000, onError = error => console.warn('Warming the scene', error) }) {
  let state = 'cold';
  let inFlight = null;
  function start() {
    if (inFlight || state === 'done') return;
    if (isHidden() || savesData() || !ready()) {
      if (state === 'scheduled') state = 'cold';
      return;
    }
    state = 'warming';
    inFlight = Promise.resolve().then(warm).catch(onError).finally(() => {
      state = 'done';
      inFlight = null;
    });
  }
  return {
    get state() { return state; },
    /** Warm when the desktop is next idle. */
    whenIdle() {
      if (state !== 'cold') return;
      state = 'scheduled';
      idle(() => { if (state === 'scheduled') start(); });
    },
    /** Warm now: someone is about to start the scene. */
    now: start,
    /** Resolves once no warm is in flight, or after `waitMs`; never rejects. */
    settled() {
      if (!inFlight) return Promise.resolve();
      let timer;
      return Promise.race([inFlight, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })])
        .finally(() => clearTimeout(timer));
    },
  };
}
