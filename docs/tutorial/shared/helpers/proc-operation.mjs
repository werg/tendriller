// Browser process journal & window-manager glue over `@chronolog/wasm-os/proc-interactions`.
// Process basis, save/input guards, checked interactions, submission preparation, permission
// derivation, and foreground job updates live upstream in Chronolog OS.
import { withProcessWrites } from '@tendriller/core/process-writes';
import { invalidated, operation, operationStatus } from './operation.mjs';
import {
  checkedInteraction,
  expectedProcess,
  interactionUpdates,
  planProcOperation,
  prepareProcessSubmission,
  procBasis,
  processNotSent,
  processRefusal,
  roomProcessPermissions,
  roomTemplatePermissions,
  sameProcBasis,
  terminalJobUpdates as osTerminalJobUpdates,
  validProcSubmission,
} from '@chronolog/wasm-os/proc-interactions';
import { warmTemplateForkUpdates as osWarmTemplateForkUpdates } from '@chronolog/wasm-os/proc-templates';

export {
  checkedInteraction,
  expectedProcess,
  interactionUpdates,
  planProcOperation,
  prepareProcessSubmission,
  procBasis,
  processNotSent,
  processRefusal,
  roomProcessPermissions,
  roomTemplatePermissions,
  sameProcBasis,
};

/**
 * The error for a write the log refused: processRefusal's (`outcome: 'rejected'`, the refusal code
 * as its message), carrying where it came from: `operation`, the write the session returned, and
 * `verdict`, its `materialized()` outcome. A page that tells refusals as they come can then
 * recognise one it told already (the Desktop's refused-writes.mjs alreadyTold).
 * @param {Partial<SettledWrite> | null | undefined} verdict
 * @param {{ operation?: unknown, fallback?: string }} [options]
 * @returns {Error & { outcome: 'rejected', verdict: Partial<SettledWrite> | null, operation: unknown }}
 */
export function writeRefusal(verdict, { operation = null, fallback = 'refused' } = {}) {
  return Object.assign(processRefusal(verdict?.rejectionCode ?? fallback), { verdict: verdict ?? null, operation });
}

/**
 * The signed session is the receipt source. The browser journal keeps only
 * enough intent to resume an interrupted submit with the same operation ID.
 * @template {object} [R=Submitted] What `submit` answers with.
 * @param {object} options
 * @param {Pick<Storage, 'getItem' | 'setItem'>} options.storage
 * @param {string} options.key The journal's storage key.
 * @param {string} options.scope The scope every journalled operation must have.
 * @param {string} options.pid
 * @param {string} [options.topic]
 * @param {string} [options.author]
 * @param {(operationId: string) => OutboxReceipt | null | undefined | Promise<OutboxReceipt | null | undefined>} options.lookup The session's handle on an earlier submit.
 * @param {(operationId: string) => unknown} [options.retry]
 * @param {(submission: ProcessSubmission) => R | Promise<R>} options.submit
 * @param {(settled: OutboxSettlement) => void} [options.onSettled]
 * @param {number} [options.sendTimeoutMs] 0: wait for `submit`.
 */
export function createProcOutbox({ storage, key, scope, pid, topic = 'procs', author, lookup, retry, submit, onSettled = () => {}, sendTimeoutMs = 0 }) {
  const load = () => {
    const raw = storage.getItem(key);
    /** @type {unknown} */
    const entries = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries) || entries.length > 64) throw Error('Invalid process journal.');
    /** @type {Map<string, JournalEntry>} */
    const saved = new Map();
    for (const entry of /** @type {JournalEntry[]} */ (entries)) {
      // `operation` checks the plain data; the process fields are checked below
      const task = /** @type {ProcOperation} */ (operation(entry.task));
      if (task.scope !== scope || task.intent.pid !== pid || saved.has(task.id) || !task.writes.includes(topic) ||
          !['prepared', 'stored', 'blocked'].includes(entry.phase) ||
          (entry.phase !== 'stored' && !validProcSubmission(task, topic))) {
        throw Error('Invalid process journal scope.');
      }
      saved.set(task.id, { task, phase: entry.phase });
    }
    return saved;
  };
  /** @type {Map<string, JournalEntry>} */
  let records;
  let unreadable = false;
  try { records = load(); }
  catch {
    records = new Map();
    unreadable = true;
  }
  const persist = (/** @type {() => void} */ mutate) => {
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
  const set = (/** @type {string} */ id, /** @type {JournalEntry | null} */ value) => persist(() => {
    if (value) records.set(id, value);
    else records.delete(id);
  });
  /**
   * @param {JournalEntry} entry
   * @param {string} status
   * @param {Inspection} [inspection] Absent for an input that was never sent.
   */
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
  /** @type {Map<string, { task: ProcOperation, ref: OutboxReceipt, reported: string }>} */
  const watching = new Map();
  const localStatus = (/** @type {ProcOperation} */ task, /** @type {OutboxReceipt} */ ref, /** @type {Inspection} */ inspection) => {
    const signed = operationStatus({ ...task, author, opId: ref.id }, inspection);
    // A provisional status is only ever read from a materialized outcome
    const status = signed === 'provisional' && inspection.materialized
      ? (inspection.materialized.conflictRecorded ? 'conflicted' : inspection.materialized.outcome) : signed;
    return { status, final: signed !== 'provisional' && signed !== 'pending' };
  };
  const watch = (/** @type {ProcOperation} */ task, /** @type {OutboxReceipt} */ ref, /** @type {string} */ reported) => {
    watching.set(task.id, { task, ref, reported });
    if (typeof ref.finalized === 'function') {
      void Promise.resolve().then(() => ref.finalized?.()).then(() => recheck(task.id), () => {});
    }
  };
  const recheck = async (/** @type {string} */ id) => {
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
  /** @type {Promise<void> | undefined} */
  let running;
  /** @type {Promise<unknown> | undefined} */
  let following;
  /** @param {OutboxReceipt} ref */
  function follow(ref) {
    if (following || typeof ref.materialized !== 'function') return;
    following = Promise.resolve().then(() => ref.materialized?.()).catch(() => {
      // The next recovery pass checks the original operation again.
    }).finally(() => { following = undefined; });
  }
  const success = (/** @type {Inspection['materialized'] | undefined} */ result) => result?.outcome === 'accepted';
  const observe = async (/** @type {JournalEntry | undefined} */ entry) => {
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
      if (entry.phase !== 'stored') {
        set(task.id, { phase: 'stored', task: /** @type {ProcOperation} */ (operation({ ...task, intent: { pid, ordered: task.intent.ordered } })) });
      }
    }
    return { status, inspection };
  };

  /**
   * @template V
   * @param {Promise<V>} promise
   * @param {number} timeoutMs
   * @param {() => Error} makeError
   * @returns {Promise<V>}
   */
  const raceTimeout = (promise, timeoutMs, makeError) => {
    if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return promise;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(makeError()), timeoutMs);
      promise.then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); },
      );
    });
  };

  /**
   * @param {ProcOperation} task
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<R | Inspection['materialized'] | { outcome: 'pending' }>} `submit`'s answer, or the outcome read when it failed.
   */
  const transmit = async (task, { timeoutMs = sendTimeoutMs } = {}) => {
    try {
      const result = await raceTimeout(
        Promise.resolve().then(() => submit(task.intent.submission)),
        timeoutMs,
        () => Object.assign(new Error(`Sending process input timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`), {
          name: 'TimeoutError',
          code: 'PROC_SEND_TIMEOUT',
          timedOut: true,
        }),
      );
      // The session has accepted custody of the intent. The browser only
      // needs its reference while it observes independent settlement.
      set(task.id, { phase: 'stored', task: /** @type {ProcOperation} */ (operation({ ...task, intent: { pid, ordered: task.intent.ordered } })) });
      return result;
    } catch (error) {
      const result = await raceTimeout(
        observe(records.get(task.id)),
        Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 5_000) : 0,
        () => new Error('Receipt lookup timed out.'),
      ).catch(() => null);
      if (result && ['rejected', 'excluded', 'conflicted'].includes(result.status)) {
        throw writeRefusal(result.inspection.materialized, { fallback: `proc:${result.status}` });
      }
      if (result?.status === 'accepted' || success(result?.inspection?.materialized)) return result?.inspection.materialized ?? null;
      // The session took custody of the operation (`observe` already transitioned it to `stored` and
      // attached `follow(ref)`) while materialization is still catching up (e.g. waiting for a peer's
      // in-flight content upload). Let the recovery poller settle it without locking the terminal.
      if (result?.status === 'pending') return result.inspection?.materialized ?? { outcome: 'pending' };
      // The session holds the write and refused it against its own pending
      // order. Only settlement decides it, and the stored reference follows
      // that receipt. Planning it again now could run the input twice.
      const thrown = /** @type {Partial<SendError> | null | undefined} */ (error);
      if (thrown?.outcome === 'rejected' && result?.status === 'provisional') return result.inspection.materialized;
      // A pre-custody fold/content miss (e.g. peer's background upload still in flight)
      // never stored or signed the operation in the session; remove the unsent journal record
      // and report `unsent` instead of locking the terminal in `Receipt unknown`.
      const errCode = thrown?.code ?? thrown?.cause?.code;
      const errText = `${thrown?.message ?? ''} ${thrown?.cause?.message ?? ''}`;
      if (!result && (errCode === 'FOLD_INTERRUPTED' || /FOLD_INTERRUPTED|CONTENT_MISSING|MISSING_DEPENDENCY|CAS_MISSING_NODE|waiting for content/u.test(errText))) {
        set(task.id, null);
        throw processNotSent(error);
      }
      // A local transport exception cannot establish rejection. The retained
      // descriptor and exact operation ID are used for recovery.
      throw Object.assign(new Error('Process receipt is pending. Retry delivery to check the original operation.', { cause: error }), {
        operationId: task.id,
        ...(thrown?.code ? { code: thrown.code } : {}),
        ...(thrown?.timedOut ? { timedOut: true } : {}),
      });
    }
  };

  /**
   * @param {{ resend?: boolean }} [options]
   * @returns {Promise<void>}
   */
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
    /** @param {ProcOperation} task @param {{ timeoutMs?: number }} [options] */
    async send(task, options = {}) {
      /** @type {JournalEntry} */
      const entry = { task, phase: 'prepared' };
      try {
        if (unreadable || records.size >= 64) throw Error('The process journal has no capacity for another operation.');
        if (records.has(task.id)) throw Error('The process operation ID is already pending.');
        if (task.scope !== scope || task.intent.pid !== pid || !validProcSubmission(task, topic)) {
          throw Error('Process operation scope mismatch.');
        }
        set(task.id, entry);
      } catch (error) {
        throw processNotSent(error);
      }
      entry.sending = true;
      try { return await transmit(task, options); }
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

/** @typedef {import('@chronolog/wasm-os/operation').SettledWrite} SettledWrite */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').ProcOperation} ProcOperation */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').ProcessSubmission} ProcessSubmission */
/** @typedef {import('@chronolog/wasm-os/shapes').Submitted} Submitted */
/** @typedef {NonNullable<Parameters<typeof operationStatus>[1]>} StatusInspection */
/**
 * What `inspect` answers: a materialized refusal also names its code.
 * @typedef {Omit<StatusInspection, 'materialized'> & { materialized: (NonNullable<StatusInspection['materialized']> & { rejectionCode?: string | null }) | null }} Inspection
 */
/**
 * The session's handle on a submitted input.
 * @typedef {object} OutboxReceipt
 * @property {string} id
 * @property {() => Inspection | Promise<Inspection>} inspect
 * @property {() => unknown} [materialized]
 * @property {() => unknown} [finalized]
 */
/** @typedef {{ task: ProcOperation, phase: 'prepared' | 'stored' | 'blocked', sending?: boolean }} JournalEntry */
/**
 * What became of a journalled input. `revised` reports a change after an earlier report.
 * @typedef {{ id: string, status: string, affected: string[], ordered: boolean, reason: string | null, revised?: boolean }} OutboxSettlement
 */
/** @typedef {Error & { code?: string, outcome?: string, timedOut?: boolean, cause?: { code?: string, message?: string } }} SendError */

// A process and its initial window have one fate. A domain mismatch cannot
// be repaired by publishing the process first and opening its window later.
/**
 * @param {Required<Pick<import('@chronolog/wasm-os/shapes').OsApp, 'submit' | 'simulate'>>} session
 * @param {import('@chronolog/wasm-os/shapes').CommandUpdate} proc
 * @param {Record<string, unknown>} window `openWindow`'s arguments.
 * @param {string} operationId
 */
export async function submitProcessWindow(session, proc, window, operationId) {
  const open = { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: window } };
  const { submission } = await withProcessWrites({ domain: 'os', operationId, updates: [proc, open] }, session);
  const ref = await session.submit({ ...submission, attest: true });
  // A session's handle answers by `materialized`; a branch's answer is itself the outcome
  const result = /** @type {SettledWrite} */ (await /** @type {{ materialized: () => Promise<unknown> }} */ (ref).materialized());
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw writeRefusal(result, { operation: ref, fallback: 'Shared app creation was refused.' });
  }
  return result;
}

/** A window to open with a job. @typedef {{ id: string, title: string }} JobWindow */

/**
 * Build foreground job updates (`os/<name> exec` + `<procTopic> applyFrom` + optional `wm openWindow`).
 * @param {Omit<import('@chronolog/wasm-os/proc-interactions').TerminalJobUpdatesOptions, 'extraUpdates'> & { win?: JobWindow | null, expectedPid?: string }} options
 */
export function terminalJobUpdates({ topic, procTopic = 'procs', pid, argv, cwd, tty, permissions, win, expectedPid }) {
  const extraUpdates = win
    ? [{ topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: {
      id: win.id, title: win.title, kind: 'terminal', pid, appName: argv[0].slice(0, 64),
      ...(expectedPid !== undefined && { expectedPid }),
    } } }]
    : [];
  return osTerminalJobUpdates({ topic, procTopic, pid, argv, cwd, tty, permissions, extraUpdates });
}

/**
 * Atomic O(1) CoW fork from any shared warm process template (`tpl-*`) plus `setPermissions`,
 * optional `resize`, and `wm.openWindow` (guarded by `expectedPid`) in one signed fact.
 * @param {object} options
 * @param {string} [options.procTopic]
 * @param {string} options.templatePid
 * @param {string} options.childPid
 * @param {Partial<import('@chronolog/wasm-os/shapes').ProcPermissions> | null} [options.permissions]
 * @param {JobWindow | null} [options.win]
 * @param {string} [options.appName]
 * @param {string} [options.expectedPid]
 * @param {number | null} [options.fromStep]
 * @param {Parameters<typeof osWarmTemplateForkUpdates>[0]['fromCheckpointRoot']} [options.fromCheckpointRoot]
 * @param {Partial<import('@chronolog/wasm-os/shapes').Tty> | null} [options.tty]
 */
export function templateForkUpdates({ procTopic, templatePid, childPid, permissions, win, appName = 'process', expectedPid, fromStep, fromCheckpointRoot, tty }) {
  const extraUpdates = win
    ? [{ topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: {
      id: win.id, title: win.title, kind: 'terminal', pid: childPid, appName: String(appName).slice(0, 64),
      ...(expectedPid !== undefined && { expectedPid }),
    } } }]
    : [];
  const updates = osWarmTemplateForkUpdates({
    topic: procTopic,
    templatePid,
    childPid,
    fromStep,
    fromCheckpointRoot,
    permissions,
    tty,
    extraUpdates,
  });
  // Cooked line-mode REPLs (e.g. Python, SQLite, JS) never redraw on SIGWINCH; resizing with
  // `signal: false` applies the pane dimensions without waking a wasted post-fork quantum.
  if (tty && !tty.raw) {
    return updates.map(u => {
      const input = /** @type {{ arguments?: Record<string, unknown> } | undefined} */ ('input' in u ? u.input : undefined);
      return 'command' in u && u.command === 'resize' && input?.arguments
        ? { ...u, input: { ...input, arguments: { pid: input.arguments.pid, cols: input.arguments.cols, rows: input.arguments.rows, signal: false } } }
        : u;
    });
  }
  return updates;
}
