// A manual clock for a session's sync scheduler (`schedulerOf(session, { now, setTimer, clearTimer })`):
// its timers fire only on `advance`, so tests of scheduled host rounds do not depend on wall time.
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

export function manualClock(start = 0) {
  let t = start, seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + Math.max(0, ms), fn }); return id; },
    clearTimer: id => { timers.delete(id); },
    get pending() { return timers.size; },
    flush,
    /** Run every timer due within `ms`, in time order, letting promises settle between them. */
    async advance(ms) {
      const end = t + ms;
      await flush();
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]); t = Math.max(t, next[1].at); next[1].fn(); await flush();
      }
      t = end; await flush();
    },
  };
}

/**
 * Real time plus a skew the test jumps forward (`jump(ms)`): the scheduler's timers fire at their
 * real delay as usual, and a jump fires at once every timer it made due. For tests that need
 * real I/O and short real timeouts but must cross a long scheduled delay (a 30 s retry) at once.
 */
export function skewClock() {
  let offset = 0, seq = 0;
  const timers = new Map();
  const now = () => Date.now() + offset;
  const fire = () => {
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > now()) continue;
      timers.delete(id); clearTimeout(timer.real); timer.fn();
    }
  };
  return {
    now,
    setTimer: (fn, ms) => {
      const id = ++seq, at = now() + Math.max(0, ms);
      const real = setTimeout(fire, Math.max(0, ms)); real.unref?.();
      timers.set(id, { at, fn, real });
      return id;
    },
    clearTimer: id => { const timer = timers.get(id); if (timer) { clearTimeout(timer.real); timers.delete(id); } },
    /** Move the clock `ms` forward and run every timer that became due. */
    async jump(ms) { offset += ms; fire(); await flush(); },
    flush,
  };
}
