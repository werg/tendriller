// Pure, serializable policy. No runtime, browser or transport dependencies.
// A device offers compute. Only the resource owner or an administrator can accept an offer.
// Epoch changes invalidate all in-flight work, including a previous offer.
export const executionPolicySource = `function executionPolicy(prefix = 'execution:') {
  const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
  const reject = code => ({ok:false,code:prefix+code});
  function change(e, build, head, input, actor, owner) {
    if (input.epoch !== e.epoch || input.build !== build) return reject('execution_changed');
    const mine = peer => peer && peer.author === actor && peer.client === input.client;
    if (!valid(input.client)) return reject('invalid_client');
    if (input.action === 'requestExecution') {
      if (!e.runner || e.pending) return reject('execution_busy');
      if (input.base !== head) return reject('execution_stale');
      if (!valid(input.request) || !Array.isArray(input.args) || input.args.length > 16 ||
        !input.args.every(n => Number.isInteger(n) && Math.abs(n)<=2147483647)) return reject('invalid_request');
      return {execution:{...e,pending:{id:input.request,args:input.args,author:actor,base:input.base}}};
    }
    const next = {...e,epoch:e.epoch+1};
    if (input.mode === 'offer' && !e.offer && !e.runner) next.offer={author:actor,client:input.client};
    else if (input.mode === 'accept' && owner && e.offer) {
      next.runner=e.offer;
      next.offer=null;
    } else if (input.mode === 'release' && (owner || mine(e.runner) || mine(e.offer))) {
      next.runner=null;
      next.offer=null;
      next.pending=null;
    } else if (input.mode === 'cancel' && e.pending && (owner || e.pending.author===actor || mine(e.runner))) {
      next.pending=null;
    } else return reject('execution_owner');
    return {execution:next};
  }
  function accepts(e, input, actor, command) {
    if (input.epoch !== e.epoch || !valid(input.client)) return false;
    if (!e.runner) return input.request == null;
    return e.runner.author === actor && e.runner.client === input.client && !!e.pending &&
      input.request === e.pending.id && input.base === e.pending.base &&
      JSON.stringify(command) === JSON.stringify(e.pending.args);
  }
  return {change,accepts};
}
`;

// Transport independent. A provider only acts on an accepted request for
// its exact device and client. A changed generation fences completed work
// both before submission and inside the replicated reducer.
export function executionDriver({ mine, dispatch, onError }) {
  const lane = dispatchLatest(onError);
  return {
    close: lane.close,
    update(snapshot, head, ready) {
      const { execution, build } = snapshot;
      const { pending, runner, epoch } = execution;
      const eligible = pending && ready && mine(runner) && pending.base === head;
      const key = eligible ? JSON.stringify([build, epoch, pending.id, pending.base]) : null;
      lane.update(key, (signal) => dispatch(snapshot, pending, signal));
    },
  };
}

export function dispatchLatest(onError) {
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
