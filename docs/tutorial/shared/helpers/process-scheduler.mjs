import { dispatchLatest } from './execution-provider.mjs';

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

// Sample one wake of each kind per build. The callback sees only the
// projection of an isolated simulation and a retained step. It has no submit
// capability. A refused, superseded or effectful wake produces no agreement.
export function wakeObserver({simulate, onResult, limit=64}) {
  const sampled=new Set();
  return function prepare(proc,submission,scope) {
    const {pid,fence,deadlineMs}=submission.updates[0].input.arguments;
    if(!proc?.descriptorRef || proc.pid!==pid || proc.httpRequest || proc.frame?.request ||
       proc.incarnation!==fence.incarnation || proc.checkpointRoot!==fence.expectedCheckpointRoot ||
       proc.pendingContinuation?.stepId!==fence.consumedStepId)return;
    const key=JSON.stringify([scope,proc.descriptorRef,deadlineMs!=null,proc.status]);
    if(sampled.has(key)||sampled.size>=limit)return;
    sampled.add(key);
    const prediction=(async()=>{
      const reply=await simulate(scope,submission);
      const state=reply.states?.procs, next=state?.procs?.[pid];
      if(reply.outcomes?.length!==1 || reply.outcomes[0].outcome!=='accepted' ||
        !next?.checkpointRoot || next.step!==proc.step+1 || next.incarnation!==proc.incarnation ||
        next.httpRequest || next.frame?.request || state.driveOutput?.commands?.length || state.staged)return;
      return next.stepHistory?.find(p=>p.step===next.step && p.checkpointRoot===next.checkpointRoot);
    })().catch(()=>null);
    return async current=>{
      const expected=await prediction;
      if(!expected || current?.incarnation!==proc.incarnation || current.descriptorRef!==proc.descriptorRef)return;
      const history=current.stepHistory??[];
      const i=history.findIndex(p=>p.step===proc.step && p.checkpointRoot===proc.checkpointRoot);
      const actual=history[i+1];
      if(i<0 || actual?.step!==expected.step || actual.timeMs!==expected.timeMs)return;
      const same=actual.checkpointRoot===expected.checkpointRoot && actual.ramRoot===expected.ramRoot &&
        actual.stdout===expected.stdout && JSON.stringify(actual.frame)===JSON.stringify(expected.frame);
      onResult({scope,pid,build:proc.descriptorRef,step:actual.step,point:actual.checkpointRoot,
        pair:[deadlineMs==null?27:22,27],outcome:same?'replayed':'different'});
    };
  };
}
