// Browser process journal & window-manager glue over `@chronolog/wasm-os/proc-interactions`.
// Process basis, save/input guards, checked interactions, submission preparation, permission
// derivation, and foreground job updates live upstream in Chronolog OS.
import type { SettledWrite } from '@chronolog/wasm-os/operation';
import { launchUpdates, type LaunchOptions } from '@chronolog/wasm-os/jobs';
import type { CommandUpdate, OsApp, ProcPermissions, Submitted, Tty } from '@chronolog/wasm-os/shapes';
import { invalidated, operation, operationStatus } from './operation.ts';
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
  sameProcBasis,
  validProcSubmission,
} from '@chronolog/wasm-os/proc-interactions';
import type { ProcOperation, ProcessSubmission } from '@chronolog/wasm-os/proc-interactions';

/** Permissions for a shared room template (admins alone deliver input or send signals). */
export function roomTemplatePermissions(
  guests: Parameters<typeof roomProcessPermissions>[0],
  rules?: Parameters<typeof roomProcessPermissions>[1],
): ProcPermissions {
  return { ...roomProcessPermissions(guests, rules), deliver: 'admins', signal: 'admins' };
}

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
  sameProcBasis,
};

export type StatusInspection = NonNullable<Parameters<typeof operationStatus>[1]>;

/**
 * What `inspect` answers: a materialized refusal also names its code.
 */
export type Inspection = Omit<StatusInspection, 'materialized'> & {
  materialized: (NonNullable<StatusInspection['materialized']> & { rejectionCode?: string | null }) | null;
};

/**
 * The session's handle on a submitted input.
 */
export interface OutboxReceipt {
  id: string;
  inspect: () => Inspection | Promise<Inspection>;
  materialized?: () => unknown;
  finalized?: () => unknown;
}

export interface JournalEntry {
  task: ProcOperation;
  phase: 'prepared' | 'stored' | 'blocked';
  sending?: boolean;
}

/**
 * What became of a journalled input. `revised` reports a change after an earlier report.
 */
export interface OutboxSettlement {
  id: string;
  status: string;
  affected: string[];
  ordered: boolean;
  reason: string | null;
  revised?: boolean;
}

export type SendError = Error & {
  code?: string;
  outcome?: string;
  timedOut?: boolean;
  cause?: { code?: string; message?: string };
};

export interface CreateProcOutboxOptions<R extends object = Submitted> {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** The journal's storage key. */
  key: string;
  /** The scope every journalled operation must have. */
  scope: string;
  pid: string;
  topic?: string;
  author?: string;
  /** The session's handle on an earlier submit. */
  lookup: (operationId: string) => OutboxReceipt | null | undefined | Promise<OutboxReceipt | null | undefined>;
  retry?: (operationId: string) => unknown;
  submit: (submission: ProcessSubmission) => R | Promise<R>;
  onSettled?: (settled: OutboxSettlement) => void;
  /** 0: wait for `submit`. */
  sendTimeoutMs?: number;
}

/**
 * The error for a write the log refused: processRefusal's (`outcome: 'rejected'`, the refusal code
 * as its message), carrying where it came from: `operation`, the write the session returned, and
 * `verdict`, its `materialized()` outcome. A page that tells refusals as they come can then
 * recognise one it told already (the Desktop's refused-writes.mjs alreadyTold).
 */
export function writeRefusal(
  verdict: Partial<SettledWrite> | null | undefined,
  { operation = null, fallback = 'refused' }: { operation?: unknown; fallback?: string } = {},
): Error & { outcome: 'rejected'; verdict: Partial<SettledWrite> | null; operation: unknown } {
  return Object.assign(processRefusal(verdict?.rejectionCode ?? fallback), { verdict: verdict ?? null, operation });
}

/**
 * The signed session is the receipt source. The browser journal keeps only
 * enough intent to resume an interrupted submit with the same operation ID.
 */
export function createProcOutbox<R extends object = Submitted>({
  storage,
  key,
  scope,
  pid,
  topic = 'procs',
  author,
  lookup,
  retry,
  submit,
  onSettled = () => {},
  sendTimeoutMs = 0,
}: CreateProcOutboxOptions<R>) {
  const load = (): Map<string, JournalEntry> => {
    const raw = storage.getItem(key);
    const entries: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(entries) || entries.length > 64) throw Error('Invalid process journal.');
    const saved = new Map<string, JournalEntry>();
    for (const entry of entries as JournalEntry[]) {
      // `operation` checks the plain data; the process fields are checked below
      const task = operation(entry.task) as ProcOperation;
      if (task.scope !== scope || task.intent.pid !== pid || saved.has(task.id) || !task.writes.includes(topic) ||
          !['prepared', 'stored', 'blocked'].includes(entry.phase) ||
          (entry.phase !== 'stored' && !validProcSubmission(task, topic))) {
        throw Error('Invalid process journal scope.');
      }
      saved.set(task.id, { task, phase: entry.phase });
    }
    return saved;
  };
  let records: Map<string, JournalEntry>;
  let unreadable = false;
  try { records = load(); }
  catch {
    records = new Map();
    unreadable = true;
  }
  const persist = (mutate: () => void): void => {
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
  const set = (id: string, value: JournalEntry | null): void => persist(() => {
    if (value) records.set(id, value);
    else records.delete(id);
  });
  /**
   * @param inspection Absent for an input that was never sent.
   */
  const settle = (entry: JournalEntry, status: string, inspection?: Inspection): void => {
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
    onSettled({
      id: entry.task.id,
      status,
      affected,
      ordered: entry.task.intent.ordered,
      reason: inspection?.materialized?.rejectionCode ?? null,
    });
  };
  // A provisional outcome is reported at once, but the log can still revise it: a peer's input
  // authored earlier and arriving later can turn an accepted input into a rejected one. Keep
  // following such inputs (in memory) until they are final, and report a changed outcome again,
  // so the controller flags input that no longer applies instead of losing it silently.
  const watching = new Map<string, { task: ProcOperation; ref: OutboxReceipt; reported: string }>();
  const localStatus = (task: ProcOperation, ref: OutboxReceipt, inspection: Inspection) => {
    const signed = operationStatus({ ...task, author, opId: ref.id }, inspection);
    // A provisional status is only ever read from a materialized outcome
    const status = signed === 'provisional' && inspection.materialized
      ? (inspection.materialized.conflictRecorded ? 'conflicted' : inspection.materialized.outcome) : signed;
    return { status, final: signed !== 'provisional' && signed !== 'pending' };
  };
  const watch = (task: ProcOperation, ref: OutboxReceipt, reported: string): void => {
    watching.set(task.id, { task, ref, reported });
    if (typeof ref.finalized === 'function') {
      void Promise.resolve().then(() => ref.finalized?.()).then(() => recheck(task.id), () => {});
    }
  };
  const recheck = async (id: string): Promise<void> => {
    const watched = watching.get(id);
    if (!watched) return;
    const inspection = await watched.ref.inspect();
    const { status, final } = localStatus(watched.task, watched.ref, inspection);
    if (final || status === 'unknown') watching.delete(id);
    if (status === watched.reported || !['accepted', 'rejected', 'excluded', 'conflicted'].includes(status)) return;
    watched.reported = status;
    onSettled({
      id,
      status,
      affected: status === 'accepted' ? [] : [id],
      ordered: watched.task.intent.ordered,
      reason: inspection?.materialized?.rejectionCode ?? null,
      revised: true,
    });
  };
  // inspect() reads a local snapshot. An input is done once it is folded here
  // (its local outcome): nothing waits for finality, which the log decides later.
  // Follow one operation per journal. The session coalesces its sync work.
  // Always re-inspect before changing the journal, including after a timeout.
  let running: Promise<void> | undefined;
  let following: Promise<unknown> | undefined;
  function follow(ref: OutboxReceipt): void {
    if (following || typeof ref.materialized !== 'function') return;
    following = Promise.resolve().then(() => ref.materialized?.()).catch(() => {
      // The next recovery pass checks the original operation again.
    }).finally(() => { following = undefined; });
  }
  const success = (result: Inspection['materialized'] | undefined): boolean => result?.outcome === 'accepted';
  const observe = async (entry: JournalEntry | undefined) => {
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
        set(task.id, { phase: 'stored', task: operation({ ...task, intent: { pid, ordered: task.intent.ordered } }) as ProcOperation });
      }
    }
    return { status, inspection };
  };

  const raceTimeout = <V>(promise: Promise<V>, timeoutMs: number, makeError: () => Error): Promise<V> => {
    if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return promise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(makeError()), timeoutMs);
      promise.then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); },
      );
    });
  };

  /**
   * `submit`'s answer, or the outcome read when it failed.
   */
  const transmit = async (
    task: ProcOperation,
    { timeoutMs = sendTimeoutMs }: { timeoutMs?: number } = {},
  ): Promise<R | Inspection['materialized'] | { outcome: 'pending' }> => {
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
      set(task.id, { phase: 'stored', task: operation({ ...task, intent: { pid, ordered: task.intent.ordered } }) as ProcOperation });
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
      const thrown = error as Partial<SendError> | null | undefined;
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

  async function recover({ resend = false }: { resend?: boolean } = {}): Promise<void> {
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
    async send(task: ProcOperation, options: { timeoutMs?: number } = {}) {
      const entry: JournalEntry = { task, phase: 'prepared' };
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
      return {
        unreadable,
        pending: entries.length,
        watching: watching.size,
        unknown: entries.some(entry => entry.phase === 'prepared' && !entry.sending),
      };
    },
  };
}

// A process and its initial window have one fate. A domain mismatch cannot
// be repaired by publishing the process first and opening its window later.
/**
 * @param window `openWindow`'s arguments.
 */
export async function submitProcessWindow(
  session: Required<Pick<OsApp, 'submit' | 'simulate'>>,
  proc: CommandUpdate,
  window: Record<string, unknown>,
  operationId: string,
  { domain: _domain = 'app' }: { domain?: string } = {},
) {
  const open = { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: window } };
  const ref = await session.submit({ operationId, updates: [proc, open] });
  // A session's handle answers by `materialized`; a branch's answer is itself the outcome
  const result = (await (ref as { materialized: () => Promise<unknown> }).materialized()) as SettledWrite;
  if (result.outcome !== 'accepted' || result.conflictRecorded) {
    throw writeRefusal(result, { operation: ref, fallback: 'Shared app creation was refused.' });
  }
  return result;
}

/** A window to open with a job. */
export interface JobWindow {
  id: string;
  title: string;
}

export type TerminalJobUpdatesInput = Omit<LaunchOptions, 'name' | 'procs'> & {
  topic?: string;
  procTopic?: string;
  win?: JobWindow | null;
  expectedPid?: string;
};

/**
 * Build foreground job updates (`os/<name> exec` + `<procTopic> applyFrom` + optional `wm openWindow`).
 */
export function terminalJobUpdates({ topic = 'os/desktop', procTopic = 'procs', pid, argv, cwd, tty, permissions, win, expectedPid }: TerminalJobUpdatesInput) {
  const name = topic.startsWith('os/') ? topic.slice(3) : topic;
  const updates = launchUpdates({ name, procs: procTopic, pid, argv, cwd, tty, ...(permissions ? { permissions } : {}) });
  if (!win) return updates;
  return [...updates, { topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: {
    id: win.id, title: win.title, kind: 'terminal', pid, appName: (argv[0] ?? '').slice(0, 64),
    ...(expectedPid !== undefined && { expectedPid }),
  } } }];
}

export interface TemplateForkUpdatesOptions {
  procTopic?: string;
  templatePid: string;
  childPid: string;
  permissions?: Partial<ProcPermissions> | null;
  win?: JobWindow | null;
  appName?: string;
  expectedPid?: string;
  fromStep?: number | null;
  fromCheckpointRoot?: string | null;
  tty?: Partial<Tty> | null;
}

/**
 * Atomic O(1) CoW fork from a process checkpoint plus `setPermissions`,
 * optional `resize`, and `wm.openWindow` (guarded by `expectedPid`) in one signed fact.
 */
export function templateForkUpdates({
  procTopic = 'procs',
  templatePid,
  childPid,
  permissions,
  win,
  appName = 'process',
  expectedPid,
  fromStep,
  fromCheckpointRoot,
  tty,
}: TemplateForkUpdatesOptions) {
  const updates: CommandUpdate[] = [{
    topic: procTopic,
    command: 'fork',
    input: {
      command: 'fork',
      arguments: {
        pid: templatePid,
        childPid,
        ...(Number.isSafeInteger(fromStep) ? { fromStep } : {}),
        ...(typeof fromCheckpointRoot === 'string' ? { fromCheckpointRoot } : {}),
      },
    },
  }];
  if (permissions) {
    updates.push({
      topic: procTopic,
      command: 'setPermissions',
      input: { command: 'setPermissions', arguments: { pid: childPid, permissions } },
    });
  }
  if (tty && Number.isInteger(tty.cols) && Number.isInteger(tty.rows)) {
    updates.push({
      topic: procTopic,
      command: 'resize',
      input: {
        command: 'resize',
        arguments: { pid: childPid, cols: tty.cols, rows: tty.rows, ...(tty.raw ? {} : { signal: false }) },
      },
    });
  }
  if (win) {
    updates.push({
      topic: 'wm',
      command: 'openWindow',
      input: {
        command: 'openWindow',
        arguments: {
          id: win.id,
          title: win.title,
          kind: 'terminal',
          pid: childPid,
          appName: String(appName).slice(0, 64),
          ...(expectedPid !== undefined && { expectedPid }),
        },
      },
    });
  }
  return updates;
}
