// A wakeup is a request to resume a specific continuation. The replicated
// proc-tree checks the same fence at settlement, including after takeover.
import { overBudget, stepFence, stepRefusals } from '@chronolog/wasm-os/step-refusals';
import type { ProcFence, ProcRecord } from '@chronolog/wasm-os/shapes';

export type { ProcRecord };
/** A process as a scheduler holds it: its record, and the topic it is in when its caller says. */
export type ScheduledProc = Partial<ProcRecord> & { procTopic?: string; waitsFor?: readonly string[] };

export interface WakeArgs {
  pid: string | undefined;
  /** What the step has to find. None for a step that waits for this device's account. */
  fence?: ProcFence;
  deadlineMs?: number;
  quantumFuel?: number;
}

/** What one step may take on this device, its saving included. */
const SLICE_MS = 4000;
/** A job's usual slice, the least that time alone makes of one, and the most. */
const LEAST_FUEL = 1_000_000_000;
const MOST_FUEL = 16_000_000_000;
/** Below this a step that writes too much for one operation is not made smaller any more. */
const SMALLEST_FUEL = 4_000_000;

/**
 * How much each yielded job runs in one step here, as this device's clock says: saving a large program takes longer than
 * running it. This is Chronolog OS's `slice-fuel.ts`, by the scheduler's keys. The window's coprocessor has the OS's own
 * (`sized`); no export of the package that a browser can bundle gives it to other code.
 */
function sliceFuel() {
  const known = new Map<string, { incarnation: unknown; fuel: number; most: number }>();
  const of = (key: string, proc: ScheduledProc) => {
    const held = known.get(key);
    return held?.incarnation === proc.incarnation ? held : undefined;
  };
  return {
    next: (key: string, proc: ScheduledProc): number | undefined => of(key, proc)?.fuel,
    took(key: string, proc: ScheduledProc, after: ScheduledProc, ms: number) {
      const used = Number(after.fuelUsed) - Number(proc.fuelUsed), own = proc.halt?.quantumFuel;
      // A job with small slices of its own (a notebook, a daemon with a budget) keeps them
      if (after.status !== 'yielded' || after.incarnation !== proc.incarnation || !(used > 0) ||
          !((own !== undefined && own >= LEAST_FUEL) || of(key, proc) !== undefined)) return;
      const most = of(key, proc)?.most ?? MOST_FUEL;
      known.set(key, { incarnation: proc.incarnation, most, fuel: Math.min(most, Math.max(LEAST_FUEL, Math.round((used * SLICE_MS) / Math.max(1, ms)))) });
    },
    /** A step that wrote more than one operation may is tried again with less, and the job stays below that. */
    less(key: string, proc: ScheduledProc, error: unknown): boolean {
      const fuel = Math.floor((of(key, proc)?.fuel ?? proc.halt?.quantumFuel ?? 0) / 4);
      if (!overBudget(error) || fuel < SMALLEST_FUEL) return false;
      known.set(key, { incarnation: proc.incarnation, fuel, most: fuel });
      return true;
    },
    keep(keys: { has(key: string): boolean }) {
      for (const key of known.keys()) if (!keys.has(key)) known.delete(key);
    },
  };
}

/** A step this device is making: sized once its write is through and the page shows what came of it. */
interface Making {
  proc: ScheduledProc;
  at: number;
  through?: boolean;
  after?: ScheduledProc;
  ms?: number;
}

/** A wake to dispatch now (`args`, `key`), or the time to look again (`at`). */
export interface ProcessWake {
  args?: WakeArgs;
  key?: string;
  at?: number;
  /** The job waits for this device's account: another device of it may have sent this step first. */
  awaited?: boolean;
}

export interface ProcessSchedulerOptions {
  dispatch: (args: WakeArgs, signal: AbortSignal, procTopic: string | undefined) => unknown;
  onError: (error: Error) => void;
  now?: () => number;
  delay?: number;
  /** The account that what this device signs counts for: what waits for it is due at once. */
  account?: () => string | null | undefined;
  set?: (run: () => void, ms: number) => unknown;
  /** takes whatever `set` returned */
  clear?: (timer: unknown) => void;
  retryMs?: number;
}

interface RetryContext {
  refusals: ReturnType<typeof stepRefusals>;
  now: () => number;
  set: (run: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
  again: () => void;
}

/**
 * Whether processes of a job wait for a step that a device of `account` signs (`waitsFor`). A step's writes go out as
 * its signer's, so nobody else's step moves them.
 */
export const waitsForAccount = (proc: ScheduledProc | null | undefined, account: string | null | undefined): boolean =>
  typeof account === 'string' && proc?.status !== 'exited' && proc?.status !== 'killed' && proc?.waitsFor?.includes(account) === true;

/**
 * What to tell whoever looks at a job that waits, whole (`blocked`) or in part, for somebody else's device, else null.
 * `nameOf` names an account; an account's id is not for show.
 */
export function writerWait(
  proc: ScheduledProc | null | undefined,
  account: string | null | undefined,
  nameOf: (account: string) => string = () => 'another person',
  /** A private copy: their device cannot see it, so nothing of it goes on there. */
  { local = false }: { local?: boolean } = {},
): { blocked: boolean; text: string } | null {
  if (!proc?.waitsFor?.length || proc.status === 'exited' || proc.status === 'killed') return null;
  const blocked = proc.status === 'waiting' && String(proc.waitReason) === 'writer';
  // Waiting for this device's account too: its step is under way
  if (blocked && waitsForAccount(proc, account)) return null;
  const whose = [...new Set(proc.waitsFor.filter(other => other !== account).map(nameOf))].join(' and ');
  if (!whose) return null;
  const then = local ? 'Their device cannot see this private copy: start your own here.' : 'It goes on by itself when they have it open.';
  return { blocked, text: `${blocked ? 'Waiting' : 'Part of it waits'} for ${whose}'s device. ${then}` };
}

export function processWake(proc: ScheduledProc | null | undefined, now: number, account: string | null = null): ProcessWake | null {
  // At once and without a fence: no other device's step can move what waits, and one in between must not refuse this one
  if (proc && waitsForAccount(proc, account)) {
    return { args: { pid: proc.pid }, key: JSON.stringify([proc.pid, proc.incarnation, 'writer', proc.step, proc.checkpointRoot]), awaited: true };
  }
  const c = proc?.pendingContinuation;
  if (
    !c ||
    proc.httpRequest ||
    c.incarnation !== proc.incarnation ||
    c.checkpointRoot !== proc.checkpointRoot ||
    !c.stepId
  )
    return null;
  const args: WakeArgs = {
    pid: proc.pid,
    fence: stepFence(c),
  };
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

/** The `pids` that `procs` holds, and all their descendants. */
export function withDescendants(procs: Readonly<Record<string, Partial<ProcRecord>>>, pids: Iterable<string>): Set<string> {
  const seen = new Set<string>();
  for (const queue = [...pids]; queue.length;) {
    // the queue holds one
    const pid = queue.pop() as string;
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
 * (`ownerKey`, the signing key) or its account did (`owner`), or when it waits for `account`
 * (`waitsFor`). Every other device folds the steps whoever runs them signs, and runs nothing.
 *
 * `stepped` are the pids whose windows step them here (the coprocessor in process-views.mjs): two
 * steppers would each submit every step, and one of the two is refused.
 */
export function wakeableHere<P extends Partial<ProcRecord>>(
  procs: Readonly<Record<string, P>> | null | undefined,
  {
    shown = new Set<string>(),
    stepped = [],
    publicKeyHex = null,
    principal = null,
    account = null,
  }: {
    shown?: Iterable<string>;
    stepped?: readonly string[];
    publicKeyHex?: string | null;
    principal?: string | null;
    account?: string | null;
  } = {},
): Record<string, P> {
  const all = procs ?? ({} as Record<string, P>);
  const seen = withDescendants(all, shown);
  const out: Record<string, P> = {};
  for (const [pid, proc] of Object.entries(all)) {
    // The window's stepper runs a yielded or awaited process on; a deadline or a queued input is still woken here
    const awaited = waitsForAccount(proc, account);
    if ((proc?.status === 'yielded' || awaited) && stepped.includes(pid)) continue;
    const own = (publicKeyHex !== null && proc?.ownerKey === publicKeyHex) || (principal !== null && proc?.owner === principal);
    if (own || awaited || seen.has(pid)) out[pid] = proc;
  }
  return out;
}

export function processScheduler({
  dispatch,
  onError,
  now = Date.now,
  delay = 0,
  account,
  set = setTimeout,
  // takes what the default `set` returns
  clear = clearTimeout as (timer: unknown) => void,
  // A wake that was lost on the way is tried again this long after: its process's state did not
  // change, so no update would offer it again. A refused one waits by the OS's rule (step-refusals.mjs).
  retryMs = 1000,
}: ProcessSchedulerOptions) {
  const lanes = new Map<string, ReturnType<typeof dispatchLatest>>();
  let timer: unknown = undefined,
    closed = false,
    snapshot: Readonly<Record<string, ScheduledProc>> = {};
  const refusals = stepRefusals({ now, retryMs });
  const slices = sliceFuel();
  const making = new Map<string, Making>();
  function measure(key: string, step: Making) {
    if (step.through && step.after) slices.took(key, step.proc, step.after, step.ms as number); // `ms` comes with `after`
  }
  const retry: RetryContext = { refusals, now, set, clear, again: () => update(snapshot) };
  function update(procs: Readonly<Record<string, ScheduledProc>>) {
    if (closed) return;
    snapshot = procs;
    clear(timer);
    let at = Infinity;
    const time = now() - delay;
    for (const [pid, lane] of lanes)
      if (!Object.hasOwn(procs, pid)) {
        lane.close();
        lanes.delete(pid);
        making.delete(pid);
      }
    refusals.keep(lanes);
    slices.keep(lanes);
    for (const [key, proc] of Object.entries(procs)) {
      const wake = processWake(proc, time, account?.() ?? null);
      if (wake?.at !== undefined) at = Math.min(at, wake.at);
      if (wake?.args && !lanes.has(key)) lanes.set(key, dispatchLatest(key, onError, retry));
      const made = making.get(key);
      if (made && !made.after && proc.step !== made.proc.step) {
        made.after = proc;
        made.ms = now() - made.at;
        making.delete(key);
        measure(key, made);
      }
      // a lane with a key has its wake's arguments
      lanes.get(key)?.update(wake?.key ?? null, async (signal) => {
        const quantumFuel = slices.next(key, proc);
        const step: Making = { proc, at: now() };
        making.set(key, step);
        await dispatch({ ...(wake?.args as WakeArgs), ...(quantumFuel !== undefined && { quantumFuel }) }, signal, proc.procTopic);
        step.through = true;
        measure(key, step);
      }, (error) => slices.less(key, proc, error));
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
 * @param retry called alone: a browser's timers refuse any `this` of ours
 */
function dispatchLatest(name: string, onError: (error: Error) => void, { refusals, now, set, clear, again }: RetryContext) {
  let active: AbortController | null = null,
    last: string | null | undefined = undefined,
    waiting: unknown = null,
    closed = false;
  function cancel() {
    active?.abort();
    active = null;
    if (waiting !== null) clear(waiting);
    waiting = null;
  }
  function wait(until: number) {
    if (until === Infinity) return;
    waiting = set(() => {
      waiting = null;
      last = undefined;
      again();
    }, Math.max(1, until - now()));
  }
  return {
    /** `smaller`: whether a failed step is to be tried again at once, in a shorter slice. */
    update(key: string | null, dispatch: (signal: AbortSignal) => unknown, smaller: (error: unknown) => boolean) {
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
          const error = e as Error;
          const shorter = smaller(error);
          const until = shorter ? now() : refusals.note(name, key, error);
          if (!shorter) onError(error);
          if (closed || last !== key || active !== controller) return;
          active = null;
          if (shorter) last = undefined;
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
