import { invalidated, operation, operationStatus } from './operation.mjs';

export const procBasis = proc => ({
  incarnation: proc?.incarnation ?? null,
  step: proc?.step ?? null,
  checkpointRoot: proc?.checkpointRoot ?? null,
  stateRoot: proc?.stateRoot ?? null,
  lastInput: proc?.lastInput ?? null,
});

// Only a draft anchored to the displayed process needs this condition.
// Ordinary stream input stays appendable across other process activity.
export const expectedProcess = ({stateRoot,incarnation}) => ({stateRoot,incarnation});

export const sameProcBasis = (left, right) => Object.keys(left).every(key => left[key] === right[key]);
const success = result => result?.outcome === 'accepted';

export function processRefusal(reason) {
  return Object.assign(new Error(reason), { outcome: 'rejected' });
}

export function processNotSent(error) {
  return Object.assign(new Error(error?.message ?? 'Process input was not sent.', { cause: error }), { unsent: true });
}

const canonical = path => typeof path === 'string' && path.startsWith('/') && !/[\\\0]/.test(path) &&
  path.slice(1).split('/').every(part => part && part !== '.' && part !== '..' && part.length <= 255);
const guardedCommands = new Set(['writeFile', 'writeRange', 'truncate', 'append', 'mkdir', 'symlink', 'chmod', 'delete']);

function fileGuard(entry) {
  if (entry == null) return null;
  const { version, opId, pageRoot } = entry;
  if (!Number.isSafeInteger(version) || version < 1) throw processRefusal('vfs:stale_read');
  return { version, ...(opId != null && { opId }), ...(pageRoot != null && { pageRoot }) };
}

// applyFrom consumes the process's actual writes and ignores its own basedOnReads.
// Guard those paths (including missing files) in the same atomic operation.
function guardSave(submission, commands, expected, { reads, vfsLastOpId }, supportsAssertReads) {
  if (!expected || !reads) throw processRefusal('vfs:stale_read');
  const basedOnReads = {};
  let directory;
  for (const { command, arguments: args } of commands) {
    const paths = command === 'move' ? [args.from, args.to] : guardedCommands.has(command) ? [args.path] : [];
    if (!paths.length) throw processRefusal('vfs:unsupported_draft_write');
    for (let path of paths) {
      if (!canonical(path) || (['delete', 'move'].includes(command) && expected[path]?.kind === 'dir')) {
        throw processRefusal('vfs:unsupported_draft_write');
      }
      for (; path; path = path.slice(0, path.lastIndexOf('/'))) {
        const entry = expected[path];
        const guard = fileGuard(entry);
        if (entry?.kind !== reads[path]?.kind || JSON.stringify(guard) !== JSON.stringify(fileGuard(reads[path]))) {
          throw processRefusal('vfs:stale_read');
        }
        basedOnReads[path] = guard;
        if (entry?.kind === 'dir') directory ??= path;
      }
    }
  }
  // Existing bindings return the identical state for mkdir of a directory.
  // Its own non-null guard makes deletion a refusal, never a creation.
  if (supportsAssertReads || directory) {
    const command = supportsAssertReads ? 'assertReads' : 'mkdir';
    const args = supportsAssertReads ? { basedOnReads } : { path: directory, basedOnReads };
    return [{ topic: 'vfs', command, input: { command, arguments: args } }];
  }
  // Legacy mkdir rejects '/'. For paths without a named parent, fence only
  // the short interval from the just-checked view to this write.
  if (vfsLastOpId !== null && typeof vfsLastOpId !== 'string') throw processRefusal('vfs:stale_read');
  submission.assumes.push({ topic: 'vfs', lastOpId: vfsLastOpId });
  return [];
}

export async function planProcOperation({
  id, scope, pid, topic = 'procs', expected, updates, authorTimeMs,
  ordered, read, simulate, dependsOn = [], effectFree = false, includePreview = false,
  conditional = false, expectedReads, supportsAssertReads = false, supportsExpectedProcess = false,
}) {
  const snapshot = await read();
  const { proc } = snapshot;
  const basis = procBasis(proc);
  if (!proc || ((ordered || conditional) && (!expected || !sameProcBasis(basis, expected)))) {
    throw processRefusal('proc:prompt_changed');
  }
  // Plain input appends in log order (TerminalInput.tla, AppendsLand). A
  // speculative answer belongs after this PID's last input. Later deliveries
  // in the same atomic operation follow the first, not the original position.
  if (conditional) {
    if (!simulate || topic !== 'procs') throw processRefusal('proc:prompt_changed');
    const first = updates.findIndex(u => u.command === 'deliver');
    if (first < 0 && !supportsExpectedProcess && updates.some(u => u.command !== 'resize')) {
      throw processRefusal('proc:prompt_changed');
    }
    updates = updates.map((u, i) => {
      const args = u.input.arguments;
      if (u.topic !== topic || args.pid !== pid || args.kind === 'http') throw processRefusal('proc:prompt_changed');
      if (i !== first && !(i === 0 && supportsExpectedProcess)) return u;
      const guarded = { ...args };
      if (i === first) guarded.inputAfter = proc.lastInput ?? null;
      if (i === 0 && supportsExpectedProcess) {
        guarded.expectedProcess = expectedProcess(proc);
      }
      return { ...u, input: { ...u.input, arguments: guarded } };
    });
  }
  const submission = { updates, operationId: id, authorTimeMs, assumes: [] };
  if (effectFree && (!simulate || proc.httpRequest || proc.frame?.request)) throw processRefusal('proc:effect_boundary');
  let next = null;
  if (simulate) {
    // Limit replies from the sandbox worker. This option and the display
    // frame are transient, outside the signed submission and retry journal.
    const run = () => simulate(includePreview ? { ...submission, selectProcess: { topic, pid } } : submission);
    let preview = await run();
    assertPreview(preview, updates.length);
    if(effectFree){
      const state=preview.states?.[topic], next=state?.procs?.[pid];
      if(!next?.checkpointRoot || next.incarnation!==proc.incarnation || next.httpRequest || next.frame?.request ||
          state.staged || state.driveOutput?.commands?.length) throw processRefusal('proc:effect_boundary');
    }
    if (preview.states?.[topic]?.driveOutput?.commands?.length) {
      const apply = { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } };
      const commands = preview.states[topic].driveOutput.commands;
      const guards = conditional ? guardSave(submission, commands, expectedReads, snapshot, supportsAssertReads) : [];
      submission.updates = [...updates, ...guards, apply];
      preview = await run();
      assertPreview(preview, submission.updates.length);
      if (conditional && JSON.stringify(commands) !== JSON.stringify(preview.states?.[topic]?.driveOutput?.commands)) {
        throw processRefusal('vfs:stale_read');
      }
    }
    next = preview.states?.[topic]?.procs?.[pid] ?? null;
  }
  const projection = next ? procBasis(next) : null;
  const task = operation({
    id, scope, basis, dependsOn,
    writes: [...new Set(submission.updates.map(update => update.topic))],
    intent: { pid, ordered, projection, submission },
  });
  return includePreview ? { task, preview: next } : task;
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
export function createProcOutbox({ storage, key, scope, pid, author, lookup, retry, submit, onSettled = () => {} }) {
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
  // A provisional outcome is reported at once, but the log can still revise it: a peer's input
  // authored earlier and arriving later can turn an accepted input into a rejected one. Keep
  // following such inputs (in memory) until they are final, and report a changed outcome again,
  // so the controller flags input that no longer applies instead of losing it silently.
  const watching = new Map();
  const localStatus = (task, ref, inspection) => {
    const signed = operationStatus({ ...task, author, opId: ref.id }, inspection);
    const status = signed === 'provisional'
      ? (inspection.materialized.conflictRecorded ? 'conflicted' : inspection.materialized.outcome) : signed;
    return { status, final: signed !== 'provisional' && signed !== 'pending' };
  };
  const watch = (task, ref, reported) => {
    watching.set(task.id, { task, ref, reported });
    if (typeof ref.finalized === 'function') {
      void Promise.resolve().then(() => ref.finalized()).then(() => recheck(task.id), () => {});
    }
  };
  const recheck = async id => {
    const watched = watching.get(id);
    if (!watched) return;
    const inspection = await watched.ref.inspect();
    const { status, final } = localStatus(watched.task, watched.ref, inspection);
    if (final || status === 'unknown') watching.delete(id);
    if (status === watched.reported || !['accepted', 'rejected', 'excluded', 'conflicted'].includes(status)) return;
    watched.reported = status;
    onSettled({ id, status, affected: status === 'accepted' ? [] : [id], ordered: watched.task.intent.ordered,
      reason: inspection?.materialized?.rejectionCode ?? null, revised: true });
  };
  // inspect() reads a local snapshot. An input is done once it is folded here
  // (its local outcome): nothing waits for finality, which the log decides later.
  // Follow one operation per journal. The session coalesces its sync work.
  // Always re-inspect before changing the journal, including after a timeout.
  let running, following;
  function follow(ref) {
    if (following || typeof ref.materialized !== 'function') return;
    following = Promise.resolve().then(() => ref.materialized()).catch(() => {
      // The next recovery pass checks the original operation again.
    }).finally(() => { following = undefined; });
  }
  const observe = async entry => {
    if (!entry) return null;
    const { task } = entry;
    const ref = await lookup(task.id);
    if (!ref) return null;
    const inspection = await ref.inspect();
    // Provisional is done for the journal (its local outcome is what everyone folds on arrival),
    // and stays watched until final in case the log revises it
    const { status, final } = localStatus(task, ref, inspection);
    if (status === 'unknown') throw Error('Process receipt scope mismatch.');
    if (['accepted', 'rejected', 'excluded', 'conflicted'].includes(status)) {
      settle(entry, status, inspection);
      if (!final) watch(task, ref, status);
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
      for (const id of [...watching.keys()]) await recheck(id).catch(() => {});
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
      return { unreadable, pending: entries.length, watching: watching.size,
        unknown: entries.some(entry => entry.phase === 'prepared' && !entry.sending) };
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
        if (command === 'applyFrom') return index === submission.updates.length - 1 && input.arguments?.topic === 'procs';
        const { path, basedOnReads } = input.arguments ?? {};
        if (index < 1 || index !== submission.updates.length - 2 || submission.updates.at(-1)?.command !== 'applyFrom' ||
            !basedOnReads || !Object.keys(basedOnReads).length || !Object.keys(basedOnReads).every(canonical)) return false;
        if (command === 'assertReads') return true;
        return command === 'mkdir' && canonical(path) && Object.hasOwn(basedOnReads, path) &&
          Number.isSafeInteger(basedOnReads[path]?.version) && basedOnReads[path].version > 0;
      }
      return topic === 'procs' && input.arguments?.pid === pid && ['deliver', 'resize', 'signal'].includes(command);
    });
}

// Process permissions apply after the log admits a command. Its "writers"
// rule excludes guests even on a public writable topic. When guests may write
// processes, the admitted audience of a shared window may type into it and fork
// it (a fork is a new process of the forker's own). Ending a process is for its
// owner or an administrator, so guests can end what they started but nothing else. A terminal's
// interrupt keys (^C, ^\) are typed input: the process tree lets whoever may deliver send them
// (Chronolog 48f5e9e1).
export function roomProcessPermissions(guests, rules = {
  compute:'writers', deliver:'writers', signal:'writers', fork:'writers',
}) {
  const permissions = {...rules};
  if (['anyone','signed-in'].includes(guests?.who) &&
      (guests.topics === null || Array.isArray(guests.topics) && guests.topics.includes('procs'))) {
    for (const action of ['compute','deliver','fork'])
      if (permissions[action] === 'writers') permissions[action] = 'anyone';
    if (permissions.signal === 'writers') permissions.signal = 'owner';
  }
  return permissions;
}

// A process and its initial window have one fate. A domain mismatch cannot
// be repaired by publishing the process first and opening its window later.
// The window opens on the session's own fold of the write, without waiting for
// settlement; a later refusal removes it like any refused write.
export async function submitProcessWindow(session, proc, window, operationId) {
  const open = { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: window } };
  const ref = await session.submit({ domain: 'os', operationId, attest: true, updates: [proc, open] });
  const result = await ref.materialized();
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw processRefusal(result.rejectionCode ?? 'Shared app creation was refused.');
  }
  return result;
}

// A newer template can run against an older installed kit. Never let a
// planner that ignores the conditional option sign a staged interaction.
planProcOperation.supportsConditional = true;
