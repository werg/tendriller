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

export function processScheduler({
  dispatch,
  onError,
  now = Date.now,
  delay = 0,
  set = setTimeout,
  clear = clearTimeout,
}) {
  const lanes = new Map();
  let timer,
    closed = false,
    snapshot = {};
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
    for (const proc of Object.values(procs)) {
      const wake = processWake(proc, time);
      if (wake?.at !== undefined) at = Math.min(at, wake.at);
      if (wake?.args && !lanes.has(proc.pid)) lanes.set(proc.pid, dispatchLatest(onError));
      lanes.get(proc.pid)?.update(wake?.key ?? null, (signal) => dispatch(wake.args, signal));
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

// Run only the latest keyed dispatch. A new key aborts the previous one.
function dispatchLatest(onError) {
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
          if (!signal.aborted) onError(e);
        }
      })();
    },
    close() {
      closed = true;
      cancel();
    },
  };
}
