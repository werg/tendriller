// Progress of a long invocation (a page build, a publication) and the limit on its silence.
//
// A step that does real work reports it (`reportProgress`): the page build once per module the
// bundler resolves or loads. A build or publish invocation times out on silence, not on duration
// (`createInvocationWatchdog`): every report restarts the silence limit, so a slow builder that
// keeps working (the pinned esbuild-wasm, minutes on a large page) is never cut off, while one
// that stops reporting is, and the invocation as a whole stays bounded by `capMs`.

const listeners = new Set();

/** Listen to every progress report of this process; returns a function that stops listening. */
export function onProgress(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Report that a step is working: `{ step, ...counts }`. Listeners never fail the step. */
export function reportProgress(event) {
  for (const listener of listeners) {
    try { listener(event); } catch { /* a listener's failure is its own */ }
  }
}

/**
 * Give up after `silenceMs` without a `beat()`, or `capMs` after the start, whichever comes first:
 * `onExpire({ code: 'invocation_timeout', reason: 'silence' | 'cap', ... })` is called once.
 * `capMs` equal to `silenceMs` (or less) is a plain duration limit.
 */
export function createInvocationWatchdog({ silenceMs, capMs = silenceMs, onExpire }) {
  let fired = false, silence = null;
  const expire = reason => {
    if (fired) return;
    fired = true;
    clearTimeout(silence); clearTimeout(cap);
    const message = reason === 'silence'
      ? `Invocation timed out: no progress for ${Math.round(silenceMs / 1000)} s; inspect or retry the original operation`
      : `Invocation timed out after ${Math.round(capMs / 1000)} s; inspect or retry the original operation`;
    onExpire(Object.assign(new Error(message), { code: 'invocation_timeout', reason, silenceMs, capMs }));
  };
  const arm = () => { clearTimeout(silence); silence = setTimeout(() => expire('silence'), silenceMs); };
  const cap = setTimeout(() => expire('cap'), capMs);
  arm();
  return {
    beat() { if (!fired && capMs > silenceMs) arm(); },
    stop() { fired = true; clearTimeout(silence); clearTimeout(cap); },
    get expired() { return fired; },
  };
}

/**
 * A progress printer for a terminal or agent: one JSON line on `write` when the step changes, and
 * at most every `everyMs` while it continues (with its counts and the elapsed seconds).
 */
export function progressPrinter(write, { everyMs = 10_000, now = Date.now } = {}) {
  const started = now();
  let lastStep = null, lastAt = -Infinity;
  return event => {
    const at = now();
    if (event.step === lastStep && at - lastAt < everyMs) return;
    lastStep = event.step; lastAt = at;
    write(JSON.stringify({ progress: { ...event, elapsedS: Math.round((at - started) / 1000) } }) + '\n');
  };
}

/**
 * Bound an invocation by its silence: every progress report beats the watchdog and goes to
 * `onEvent`. Returns a function that stops both.
 * @param {{ silenceMs?: any, capMs?: any, onExpire?: any, onEvent?: (...args: any[]) => any }} options
 */
export function limitBySilence({ silenceMs, capMs, onExpire, onEvent = () => {} }) {
  const watchdog = createInvocationWatchdog({ silenceMs, capMs, onExpire });
  const stopListening = onProgress(event => { watchdog.beat(); onEvent(event); });
  return () => { watchdog.stop(); stopListening(); };
}
