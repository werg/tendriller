// A wakeup is a request to resume a specific continuation. The replicated
// proc-tree checks the same fence at settlement, including after takeover.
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

/**
 * Lazy by default: the shared processes this device wakes. A device runs a process's next step only
 * while it shows the process's window or a window of one of its ancestors (`shown`, pids: a shell's
 * foreground job runs where the shell is shown), or when the process is its own: it started it
 * (`ownerKey`, the signing key) or its account did (`owner`). Every other device folds the steps
 * whoever runs them signs, and runs nothing.
 *
 * @template {Partial<ProcRecord>} P
 * @param {Readonly<Record<string, P>> | null | undefined} procs
 * @param {{ shown?: Iterable<string>, publicKeyHex?: string | null, principal?: string | null }} [options]
 * @returns {Record<string, P>}
 */
export function wakeableHere(procs, { shown = new Set(), publicKeyHex = null, principal = null } = {}) {
  const all = procs ?? /** @type {Record<string, P>} */ ({});
  const seen = /** @type {Set<string>} */ (new Set());
  for (const queue = [...shown]; queue.length;) {
    const pid = /** @type {string} the queue holds one */ (queue.pop());
    if (seen.has(pid) || !Object.hasOwn(all, pid)) continue;
    seen.add(pid);
    const children = all[pid]?.children;
    if (Array.isArray(children)) queue.push(...children);
  }
  const out = /** @type {Record<string, P>} */ ({});
  for (const [pid, proc] of Object.entries(all)) {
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
  // A wake that failed (refused, or lost on the way) is tried again on the next tick, this long
  // after: its process's state did not change, so no update would offer it again.
  retryMs = 1000,
}) {
  const lanes = /** @type {Map<string, ReturnType<typeof dispatchLatest>>} */ (new Map());
  let timer = /** @type {unknown} */ (undefined),
    retryTimer = /** @type {unknown} */ (null),
    closed = false,
    snapshot = /** @type {Readonly<Record<string, ScheduledProc>>} */ ({});
  function retry() {
    if (closed || retryTimer !== null) return;
    retryTimer = set(() => {
      retryTimer = null;
      update(snapshot);
    }, retryMs);
  }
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
    for (const [key, proc] of Object.entries(procs)) {
      const wake = processWake(proc, time);
      if (wake?.at !== undefined) at = Math.min(at, wake.at);
      if (wake?.args && !lanes.has(key)) lanes.set(key, dispatchLatest(onError, retry));
      lanes.get(key)?.update(wake?.key ?? null, (signal) => dispatch(/** @type {WakeArgs} a lane with a key has its wake's arguments */ (wake?.args), signal, proc.procTopic));
    }
    if (at !== Infinity) timer = set(() => update(snapshot), Math.min(2147483647, Math.max(1, at - time)));
  }
  return {
    update,
    close() {
      closed = true;
      clear(timer);
      if (retryTimer !== null) clear(retryTimer);
      for (const lane of lanes.values()) lane.close();
      lanes.clear();
    },
  };
}

// Run only the latest keyed dispatch. A new key aborts the previous one; a failed one is forgotten,
// so the same key runs again when `retry` offers it.
function dispatchLatest(/** @type {(error: Error) => void} */ onError, /** @type {() => void} */ retry) {
  let active = /** @type {AbortController | null} */ (null),
    last = /** @type {string | null | undefined} */ (undefined),
    closed = false;
  function cancel() {
    active?.abort();
    active = null;
  }
  return {
    update(/** @type {string | null} */ key, /** @type {(signal: AbortSignal) => unknown} */ dispatch) {
      if (closed) return;
      if (key === last) return;
      cancel();
      last = key;
      if (key === null) return;
      const controller = (active = new AbortController());
      const { signal } = controller;
      void (async () => {
        try {
          await Promise.resolve();
          signal.throwIfAborted();
          await dispatch(signal);
        } catch (e) {
          if (signal.aborted) return;
          onError(/** @type {Error} */ (e));
          if (last === key && active === controller) {
            active = null;
            last = undefined;
            retry();
          }
        }
      })();
    },
    close() {
      closed = true;
      cancel();
    },
  };
}
