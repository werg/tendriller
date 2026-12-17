// A wakeup is a request to resume a specific continuation. The replicated
// proc-tree checks the same fence at settlement, including after takeover.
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
  const args = {
    pid: proc.pid,
    fence: { incarnation: c.incarnation, expectedCheckpointRoot: c.checkpointRoot, consumedStepId: c.stepId },
  };
  if (proc.status === 'waiting') {
    if (!proc.inbox?.length) {
      if (!Number.isSafeInteger(proc.nextDeadlineMs)) return null;
      if (proc.nextDeadlineMs > now) return { at: proc.nextDeadlineMs };
      args.deadlineMs = proc.nextDeadlineMs;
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
 */
export function wakeableHere(procs, { shown = new Set(), publicKeyHex = null, principal = null } = {}) {
  const all = procs ?? {};
  const seen = new Set();
  for (const queue = [...shown]; queue.length;) {
    const pid = queue.pop();
    if (seen.has(pid) || !Object.hasOwn(all, pid)) continue;
    seen.add(pid);
    if (Array.isArray(all[pid]?.children)) queue.push(...all[pid].children);
  }
  const out = {};
  for (const [pid, proc] of Object.entries(all)) {
    const own = (publicKeyHex !== null && proc?.ownerKey === publicKeyHex) || (principal !== null && proc?.owner === principal);
    if (own || seen.has(pid)) out[pid] = proc;
  }
  return out;
}

export function processScheduler({
  dispatch,
  onError,
  now = Date.now,
  delay = 0,
  set = setTimeout,
  clear = clearTimeout,
  // A wake that failed (refused, or lost on the way) is tried again on the next tick, this long
  // after: its process's state did not change, so no update would offer it again.
  retryMs = 1000,
}) {
  const lanes = new Map();
  let timer,
    retryTimer = null,
    closed = false,
    snapshot = {};
  function retry() {
    if (closed || retryTimer !== null) return;
    retryTimer = set(() => {
      retryTimer = null;
      update(snapshot);
    }, retryMs);
  }
  function update(procs) {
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
      lanes.get(key)?.update(wake?.key ?? null, (signal) => dispatch(wake.args, signal, proc.procTopic));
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
function dispatchLatest(onError, retry) {
  let active,
    last,
    closed = false;
  function cancel() {
    active?.abort();
    active = null;
  }
  return {
    update(key, dispatch) {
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
          onError(e);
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
