// A wakeup is a request to resume a specific continuation. The replicated
// proc-tree checks the same fence at settlement, including after takeover.
import { stepRefusals } from '@chronolog/wasm-os/step-refusals';

/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */
/** A process as a scheduler holds it: its record, and the topic it is in when its caller says. @typedef {Partial<ProcRecord> & { procTopic?: string }} ScheduledProc */
/** @typedef {{ pid: string | undefined, fence: { incarnation: number, expectedCheckpointRoot: string, consumedStepId: string }, deadlineMs?: number }} WakeArgs */
/** A wake to dispatch now (`args`, `key`), or the time to look again (`at`). @typedef {{ args?: WakeArgs, key?: string, at?: number }} ProcessWake */

/**
 * @param {ScheduledProc | null | undefined} proc
 * @param {number} now
 * @returns {ProcessWake | null}
 */
export function processWake(proc, now) {
  const c = proc?.pendingContinuation;
  if (
    !c ||
    proc.httpRequest ||
    c.incarnation !== proc.incarnation ||
    c.checkpointRoot !== proc.checkpointRoot ||
    !c.stepId
  )
    return null;
  const args = /** @type {WakeArgs} */ ({
    pid: proc.pid,
    fence: { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId },
  });
  if (proc.status === 'waiting') {
    if (!proc.inbox?.length) {
      const deadline = proc.nextDeadlineMs;
      if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline)) return null;
      if (deadline > now) return { at: deadline };
      args.deadlineMs = deadline;
    }
  } else if (proc.status !== 'yielded' && proc.status !== 'ready') return null;
  return { args, key: JSON.stringify([proc.pid, c.incarnation, c.stepId, args.deadlineMs ?? null]) };
}

/** The `pids` that `procs` holds, and all their descendants. @param {Readonly<Record<string, Partial<ProcRecord>>>} procs @param {Iterable<string>} pids */
export function withDescendants(procs, pids) {
  const seen = /** @type {Set<string>} */ (new Set());
  for (const queue = [...pids]; queue.length;) {
    const pid = /** @type {string} the queue holds one */ (queue.pop());
    if (seen.has(pid) || !Object.hasOwn(procs, pid)) continue;
    seen.add(pid);
    const children = procs[pid]?.children;
    if (Array.isArray(children)) queue.push(...children);
  }
  return seen;
}

/**
 * Lazy by default: the shared processes this device wakes. A device runs a process's next step only
 * while it shows the process's window or a window of one of its ancestors (`shown`, pids: a shell's
 * foreground job runs where the shell is shown), or when the process is its own: it started it
 * (`ownerKey`, the signing key) or its account did (`owner`). Every other device folds the steps
 * whoever runs them signs, and runs nothing.
 *
 * `stepped` are the pids whose windows step them here (the coprocessor in process-views.mjs): two
 * steppers would each submit every step, and one of the two is refused.
 *
 * @template {Partial<ProcRecord>} P
 * @param {Readonly<Record<string, P>> | null | undefined} procs
 * @param {{ shown?: Iterable<string>, stepped?: readonly string[], publicKeyHex?: string | null, principal?: string | null }} [options]
 * @returns {Record<string, P>}
 */
export function wakeableHere(procs, { shown = new Set(), stepped = [], publicKeyHex = null, principal = null } = {}) {
  const all = procs ?? /** @type {Record<string, P>} */ ({});
  const seen = withDescendants(all, shown);
  const out = /** @type {Record<string, P>} */ ({});
  for (const [pid, proc] of Object.entries(all)) {
    // The window's stepper runs a yielded process on; a deadline or a queued input is still woken here
    if (proc?.status === 'yielded' && stepped.includes(pid)) continue;
    const own = (publicKeyHex !== null && proc?.ownerKey === publicKeyHex) || (principal !== null && proc?.owner === principal);
    if (own || seen.has(pid)) out[pid] = proc;
  }
  return out;
}

/**
 * @param {object} options
 * @param {(args: WakeArgs, signal: AbortSignal, procTopic: string | undefined) => unknown} options.dispatch
 * @param {(error: Error) => void} options.onError
 * @param {() => number} [options.now]
 * @param {number} [options.delay]
 * @param {(run: () => void, ms: number) => unknown} [options.set]
 * @param {(timer: unknown) => void} [options.clear] takes whatever `set` returned
 * @param {number} [options.retryMs]
 */
export function processScheduler({
  dispatch,
  onError,
  now = Date.now,
  delay = 0,
  set = setTimeout,
  clear = /** @type {(timer: unknown) => void} takes what the default `set` returns */ (clearTimeout),
  // A wake that was lost on the way is tried again this long after: its process's state did not
  // change, so no update would offer it again. A refused one waits by the OS's rule (step-refusals.mjs).
  retryMs = 1000,
}) {
  const lanes = /** @type {Map<string, ReturnType<typeof dispatchLatest>>} */ (new Map());
  let timer = /** @type {unknown} */ (undefined),
    closed = false,
    snapshot = /** @type {Readonly<Record<string, ScheduledProc>>} */ ({});
  const refusals = stepRefusals({ now, retryMs });
  const retry = { refusals, now, set, clear, again: () => update(snapshot) };
  function update(/** @type {Readonly<Record<string, ScheduledProc>>} by a key of the caller's */ procs) {
    if (closed) return;
    snapshot = procs;
    clear(timer);
    let at = Infinity;
    const time = now() - delay;
    for (const [pid, lane] of lanes)
      if (!Object.hasOwn(procs, pid)) {
        lane.close();
        lanes.delete(pid);
      }
    refusals.keep(lanes);
    for (const [key, proc] of Object.entries(procs)) {
      const wake = processWake(proc, time);
      if (wake?.at !== undefined) at = Math.min(at, wake.at);
      if (wake?.args && !lanes.has(key)) lanes.set(key, dispatchLatest(key, onError, retry));
      lanes.get(key)?.update(wake?.key ?? null, (signal) => dispatch(/** @type {WakeArgs} a lane with a key has its wake's arguments */ (wake?.args), signal, proc.procTopic));
    }
    if (at !== Infinity) timer = set(() => update(snapshot), Math.min(2147483647, Math.max(1, at - time)));
  }
  return {
    update,
    close() {
      closed = true;
      clear(timer);
      for (const lane of lanes.values()) lane.close();
      lanes.clear();
    },
  };
}

/**
 * Run only the latest keyed dispatch of a lane (`name`). A new key aborts the previous one. A failed
 * key runs again after a wait and not before, however often the page updates meanwhile: a refused
 * step is itself a write that updates the page. A key whose program always fails does not run again.
 * @param {string} name
 * @param {(error: Error) => void} onError
 * @param {{ refusals: ReturnType<typeof stepRefusals>, now: () => number, set: (run: () => void, ms: number) => unknown, clear: (timer: unknown) => void, again: () => void }} retry called alone: a browser's timers refuse any `this` of ours
 */
function dispatchLatest(name, onError, { refusals, now, set, clear, again }) {
  let active = /** @type {AbortController | null} */ (null),
    last = /** @type {string | null | undefined} */ (undefined),
    waiting = /** @type {unknown} */ (null),
    closed = false;
  function cancel() {
    active?.abort();
    active = null;
    if (waiting !== null) clear(waiting);
    waiting = null;
  }
  function wait(/** @type {number} */ until) {
    if (until === Infinity) return;
    waiting = set(() => {
      waiting = null;
      last = undefined;
      again();
    }, Math.max(1, until - now()));
  }
  return {
    update(/** @type {string | null} */ key, /** @type {(signal: AbortSignal) => unknown} */ dispatch) {
      if (closed) return;
      if (key === last) return;
      cancel();
      last = key;
      if (key === null) return;
      const refused = refusals.waits(name, key);
      if (refused !== null) return wait(refused);
      const controller = (active = new AbortController());
      const { signal } = controller;
      void (async () => {
        try {
          await Promise.resolve();
          signal.throwIfAborted();
          await dispatch(signal);
        } catch (e) {
          if (signal.aborted) return;
          const error = /** @type {Error} */ (e);
          const until = refusals.note(name, key, error);
          onError(error);
          if (closed || last !== key || active !== controller) return;
          active = null;
          wait(until);
        }
      })();
    },
    close() {
      closed = true;
      cancel();
    },
  };
}
