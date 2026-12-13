import { invalidated, operation, operationStatus } from './operation.mjs';

export const procBasis = proc => ({
  incarnation: proc?.incarnation ?? null,
  step: proc?.step ?? null,
  checkpointRoot: proc?.checkpointRoot ?? null,
  stateRoot: proc?.stateRoot ?? null,
});

export const sameProcBasis = (left, right) => Object.keys(left).every(key => left[key] === right[key]);
const success = result => result?.outcome === 'accepted';

export function processRefusal(reason) {
  return Object.assign(new Error(reason), { outcome: 'rejected' });
}

export function processNotSent(error) {
  return Object.assign(new Error(error?.message ?? 'Process input was not sent.', { cause: error }), { unsent: true });
}

export async function planProcOperation({
  id, scope, pid, topic = 'procs', expected, updates, authorTimeMs,
  ordered, read, simulate, dependsOn = [], effectFree = false,
}) {
  const { proc, reads = {} } = await read();
  const basis = procBasis(proc);
  if (!proc || (ordered && !sameProcBasis(expected, basis))) {
    throw processRefusal('proc:prompt_changed');
  }
  const submission = {
    updates, operationId: id, authorTimeMs,
    assumes: Object.entries(reads).map(([topic, lastOpId]) => ({ topic, lastOpId })),
  };
  if (effectFree && (!simulate || proc.httpRequest || proc.frame?.request)) throw processRefusal('proc:effect_boundary');
  let projection = null;
  if (simulate) {
    let preview = await simulate(submission);
    assertPreview(preview, updates.length);
    if(effectFree){
      const state=preview.states?.[topic], next=state?.procs?.[pid];
      if(!next?.checkpointRoot || next.incarnation!==proc.incarnation || next.httpRequest || next.frame?.request ||
          state.staged || state.driveOutput?.commands?.length) throw processRefusal('proc:effect_boundary');
    }
    if (preview.states?.[topic]?.driveOutput?.commands?.length) {
      const apply = { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } };
      submission.updates = [...updates, apply];
      preview = await simulate(submission);
      assertPreview(preview, submission.updates.length);
    }
    const next = preview.states?.[topic]?.procs?.[pid];
    if (next) projection = procBasis(next);
  }
  return operation({
    id, scope, basis, reads, dependsOn,
    writes: [...new Set(submission.updates.map(update => update.topic))],
    intent: { pid, ordered, projection, submission },
  });
}

function assertPreview(result, count) {
  if (result?.outcomes?.length !== count) throw Error('Process simulation did not return an exact result.');
  const rejected = result.outcomes.find(item => !success(item));
  if (rejected) throw processRefusal(rejected.reason ?? 'proc:preview_refused');
}

/**
 * The signed session is the receipt source. The browser journal keeps only
 * enough intent to resume an interrupted submit with the same operation ID.
 */
export function createProcOutbox({ storage, key, scope, pid, author, lookup, retry, submit, refresh = null, onSettled = () => {} }) {
  const load = () => {
    const raw = storage.getItem(key);
    const entries = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries) || entries.length > 64) throw Error('Invalid process journal.');
    const saved = new Map();
    for (const entry of entries) {
      const task = operation(entry.task);
      if (task.scope !== scope || task.intent.pid !== pid || saved.has(task.id) ||
          !['prepared', 'stored', 'blocked'].includes(entry.phase) ||
          (entry.phase !== 'stored' && !validSubmission(task))) {
        throw Error('Invalid process journal scope.');
      }
      saved.set(task.id, { task, phase: entry.phase });
    }
    return saved;
  };
  let records;
  let unreadable = false;
  try { records = load(); }
  catch {
    records = new Map();
    unreadable = true;
  }
  const persist = mutate => {
    const previous = new Map(records);
    try {
      const current = load();
      // Another mount can still be observing an earlier send. Change only
      // the entries touched here, preserving disjoint writes by that mount.
      mutate();
      for (const id of new Set([...previous.keys(), ...records.keys()])) {
        if (previous.get(id) === records.get(id)) continue;
        const entry = records.get(id);
        if (entry) current.set(id, entry);
        else current.delete(id);
      }
      if (current.size > 64) throw Error('The process journal has no free space.');
      storage.setItem(key, JSON.stringify([...current.values()].map(({ task, phase }) => ({ task, phase }))));
    } catch (error) {
      records = previous;
      throw new Error('Pending process input could not be saved on this browser.', { cause: error });
    }
  };
  const set = (id, value) => persist(() => {
    if (value) records.set(id, value);
    else records.delete(id);
  });
  const settle = (entry, status, inspection) => {
    const ids = [...records.values()].map(({ task }) => task);
    const affected = status === 'accepted' ? [] : [...invalidated(ids, [], [entry.task.id])];
    // Already signed dependents wait for their own receipts. A dependent
    // whose submission never reached the session cannot be sent again.
    persist(() => {
      for (const id of affected) {
        const dependent = records.get(id);
        if (id !== entry.task.id && dependent?.phase === 'prepared') {
          records.set(id, { ...dependent, phase: 'blocked' });
        }
      }
      records.delete(entry.task.id);
    });
    onSettled({ id: entry.task.id, status, affected, ordered: entry.task.intent.ordered,
      reason: inspection?.materialized?.rejectionCode ?? null });
  };
  // inspect() reads a local snapshot. On an otherwise quiet pushed log
  // only an explicit finality waiter schedules a pull past the watermark.
  // Follow one receipt per journal. The session coalesces its sync work.
  // Always re-inspect before changing the journal, including after a timeout.
  //
  // The session paces that waiter's pulls from the end of its last sync (up
  // to 5 s), not from the receipt, so finality can show 5 s after it became
  // possible. Each recovery pass that still sees unsettled input asks for one
  // more sync (`refresh`, one at a time), and a followed receipt that becomes
  // final is settled at once rather than at the next pass.
  let running, following, refreshing;
  function follow(ref) {
    if (typeof refresh === 'function' && !refreshing) {
      refreshing = Promise.resolve().then(() => refresh()).catch(() => {
        // A failed sync leaves the session's own pacing in place.
      }).finally(() => { refreshing = undefined; });
    }
    if (following || typeof ref.finalized !== 'function') return;
    following = Promise.resolve().then(() => ref.finalized()).then(() => true, () => {
      // The next recovery pass checks the original operation again.
      return false;
    }).then(final => {
      following = undefined;
      if (final) void settleFinal();
    });
  }
  // Re-inspect after the pass that is running, if any: it may have read the
  // operation before it became final.
  async function settleFinal() {
    try {
      while (running) await running.catch(() => {});
      await recover();
    } catch {
      // The next recovery pass reports an unreadable journal.
    }
  }
  const observe = async entry => {
    if (!entry) return null;
    const { task } = entry;
    const ref = await lookup(task.id);
    if (!ref) return null;
    const inspection = await ref.inspect();
    const status = operationStatus({ ...task, author, opId: ref.id }, inspection);
    if (status === 'unknown') throw Error('Process receipt scope mismatch.');
    if (['accepted', 'rejected', 'excluded', 'conflicted'].includes(status)) {
      settle(entry, status, inspection);
    } else {
      follow(ref);
      if (entry.phase !== 'stored')
        set(task.id, { phase: 'stored', task: operation({ ...task, intent: { pid, ordered: task.intent.ordered } }) });
    }
    return { status, inspection };
  };

  const transmit = async task => {
    try {
      const result = await submit(task.intent.submission);
      // The session has accepted custody of the intent. The browser only
      // needs its reference while it observes independent settlement.
      set(task.id, { phase: 'stored', task: operation({ ...task, intent: { pid, ordered: task.intent.ordered } }) });
      return result;
    } catch (error) {
      const result = await observe(records.get(task.id)).catch(() => null);
      if (['rejected', 'excluded', 'conflicted'].includes(result?.status)) {
        throw processRefusal(result.inspection.materialized?.rejectionCode ?? `proc:${result.status}`);
      }
      if (result?.status === 'accepted' || success(result?.inspection?.materialized)) return result.inspection.materialized;
      // The session holds the write and refused it against its own pending
      // order. Only settlement decides it, and the stored reference follows
      // that receipt. Planning it again now could run the input twice.
      if (error?.outcome === 'rejected' && result?.status === 'provisional') return result.inspection.materialized;
      // A local transport exception cannot establish rejection. The retained
      // descriptor and exact operation ID are used for recovery.
      throw Object.assign(new Error('Process receipt is pending. Retry delivery to check the original operation.', { cause: error }), { operationId: task.id });
    }
  };

  async function recover({ resend = false } = {}) {
    if (unreadable) throw Error('The saved process journal could not be read.');
    if (running) {
      await running;
      return resend ? recover({ resend: true }) : undefined;
    }
    running = (async () => {
      for (const id of [...records.keys()]) {
        const entry = records.get(id);
        if (!entry || entry.sending) continue;
        const remote = await observe(entry);
        if (remote) {
          if (resend && ['pending', 'provisional'].includes(remote.status)) await retry?.(id);
          continue;
        }
        if (entry.phase === 'blocked') settle(entry, 'rejected');
        else if (entry.phase === 'prepared' && resend) await transmit(entry.task);
      }
    })();
    try { return await running; }
    finally { running = undefined; }
  }

  return {
    recover,
    async send(task) {
      const entry = { task, phase: 'prepared' };
      try {
        if (unreadable || records.size >= 64) throw Error('The process journal has no capacity for another operation.');
        if (records.has(task.id)) throw Error('The process operation ID is already pending.');
        if (task.scope !== scope || task.intent.pid !== pid || !validSubmission(task)) throw Error('Process operation scope mismatch.');
        set(task.id, entry);
      } catch (error) {
        throw processNotSent(error);
      }
      entry.sending = true;
      try { return await transmit(task); }
      finally { entry.sending = false; }
    },
    dependencies() {
      const last = [...records.values()].at(-1)?.task;
      return last ? [last.id] : [];
    },
    status() {
      const entries = [...records.values()];
      return { unreadable, pending: entries.length, unknown: entries.some(entry => entry.phase === 'prepared' && !entry.sending) };
    },
  };
}

function validSubmission(task) {
  const { pid, submission } = task.intent;
  if (submission?.operationId !== task.id ||
      !Number.isSafeInteger(submission.authorTimeMs) || submission.authorTimeMs < 0 ||
      !Array.isArray(submission.updates) || submission.updates.length === 0 ||
      !Array.isArray(submission.assumes)) return false;
  return submission.assumes.every(guard => ['procs', 'vfs'].includes(guard.topic) &&
    (guard.lastOpId === null || typeof guard.lastOpId === 'string')) &&
    submission.updates.every(({ topic, command, input }, index) => {
      if (input?.command !== command) return false;
      if (topic === 'vfs') {
        return index === submission.updates.length - 1 && command === 'applyFrom' && input.arguments?.topic === 'procs';
      }
      return topic === 'procs' && input.arguments?.pid === pid && ['deliver', 'resize', 'signal'].includes(command);
    });
}

// Process permissions apply after the log admits a command. Its "writers"
// rule excludes guests even on a public writable topic. Only open interactive
// input and its compute step to the admitted audience of a shared window.
export function roomProcessPermissions(guests, rules = {
  compute:'writers', deliver:'writers', signal:'writers', fork:'writers',
}) {
  const permissions = {...rules};
  if (['anyone','signed-in'].includes(guests?.who) &&
      (guests.topics === null || Array.isArray(guests.topics) && guests.topics.includes('procs'))) {
    for (const action of ['compute','deliver'])
      if (permissions[action] === 'writers') permissions[action] = 'anyone';
  }
  return permissions;
}

// A process and its initial window have one fate. A domain mismatch cannot
// be repaired by publishing the process first and opening its window later.
export async function submitProcessWindow(session, proc, window, operationId) {
  const open = { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: window } };
  const ref = await session.submit({ domain: 'os', operationId, attest: true, updates: [proc, open] });
  const result = await ref.finalized();
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw processRefusal(result.rejectionCode ?? 'Shared app creation was refused.');
  }
  return result;
}
