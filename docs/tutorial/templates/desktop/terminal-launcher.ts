// Foreground terminal job launcher and idle WASI shell/run-lane warmer.
// Delegates warm-template discovery to upstream `@chronolog/wasm-os/proc-templates`
// and program capability lookup to `@chronolog/wasm-os/jobs` so EVERY heavy interactive
// runtime (python, sqlite3, js, etc.) automatically gets O(1) CoW forks on demand.
import type { OsSubmission, Tty } from '@chronolog/wasm-os/shapes';
import type { LogMaterialized } from '@chronolog/peer-session';
import type { DesktopWindow } from './desktop-store.ts';
import type { DesktopContext, DesktopSession, PageSnapshot } from './page.ts';

/** The page session's worker calls a warm uses. */
export type WarmSession = {
  extensions: { call(name: string, args: readonly unknown[]): Promise<unknown> };
  warmCompute?: () => unknown;
};

const warn = (error: unknown, operation: string) => console.warn(operation, error);

/**
 * Schedule a low-priority idle warm of `chronolog-shell.wasm` (CAS prefetch) and,
 * once a terminal mounts, pre-spawn the nested `chronolog-reducer:run` Worker without
 * running a command or taking the `os` domain lock.
 */
export function createShellWarmer({ session, savesData, isHidden = () => document.hidden, onError = warn }: {
  session: WarmSession;
  savesData: () => boolean;
  isHidden?: () => boolean;
  onError?: (error: unknown, operation: string) => unknown;
}) {
  let prefetchStarted = false;
  let workerWarmStarted = false;
  let pendingWarm: (() => void) | null = null;
  function warm(_branch: unknown = null, { prefetchOnly = false } = {}) {
    if (isHidden() || savesData()) return;
    if (!prefetchStarted) {
      prefetchStarted = true;
      void session.extensions.call('os.prefetchShell', [{ warmWorker: false }]).catch(error => {
        prefetchStarted = false;
        onError(error, 'Shell prefetch');
      });
    }
    if (prefetchOnly || workerWarmStarted || pendingWarm) return;
    const run = () => {
      if (pendingWarm !== run) return;
      pendingWarm = null;
      if (isHidden() || savesData()) return;
      workerWarmStarted = true;
      const warmCall = typeof session.warmCompute === 'function'
        ? session.warmCompute()
        : session.extensions.call('os.prefetchShell', [{ warmWorker: true }]);
      void Promise.resolve(warmCall).catch(error => {
        workerWarmStarted = false;
        onError(error, 'Terminal worker startup');
      });
    };
    pendingWarm = run;
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1_200 });
    else setTimeout(run, 250);
  }
  warm.abort = () => {
    pendingWarm = null;
  };
  return warm;
}

/**
 * Deduplicated high-priority prefetch of a live/template process's Wasm descriptor
 * and checkpoint pages so interactive execution starts immediately on first Enter.
 */
export function createProcessPrefetcher(
  session: Pick<WarmSession, 'extensions'>,
  { savesData, onError = warn }: { savesData?: () => boolean; onError?: (error: unknown, operation: string) => unknown } = {},
) {
  const seen = new Map<string, Record<string, string>>();
  return function prefetchProcess(
    proc: { descriptorRef?: string | null; checkpointRoot?: string | null; ramRoot?: string | null } | null | undefined,
    { priority = 'high' } = {},
  ) {
    if (!proc || savesData?.()) return;
    const request: Record<string, string> = {};
    const keys: string[] = [];
    for (const field of ['descriptorRef', 'checkpointRoot', 'ramRoot'] as const) {
      const ref = proc[field];
      if (typeof ref !== 'string' || !ref) continue;
      const key = priority + '|' + ref;
      if (seen.has(key) || (priority === 'idle' && seen.has('high|' + ref))) continue;
      request[field] = ref;
      keys.push(key);
      seen.set(key, request);
      if (seen.size > 64) seen.delete(seen.keys().next().value as string);
    }
    if (!keys.length) return;
    // Keep descriptorRef as context when only checkpointRoot/ramRoot is newly discovered so
    // `prefetchOsProcess` routes through `prefetchWasiDescriptor` (parallel metaRefs + adaptive
    // memoryRoot) instead of falling back to a sequential checkpoint fetch.
    if (!request.descriptorRef && typeof proc.descriptorRef === 'string' && proc.descriptorRef) {
      request.descriptorRef = proc.descriptorRef;
    }
    void session.extensions.call('os.prefetchProcess', [{ ...request, priority }]).catch(error => {
      for (const key of keys) if (seen.get(key) === request) seen.delete(key);
      onError(error, 'Process prefetch');
    });
  };
}

export type Guests = Parameters<DesktopContext['roomProcessPermissions']>[0];

export interface LaunchSharedTerminalJobOptions {
  session: DesktopSession;
  snapshot: PageSnapshot | null | undefined;
  win: DesktopWindow;
  osTopic: string;
  processTreeTopic: (pid: string) => string;
  pid: string;
  argv: string[];
  cwd: string;
  tty?: Tty | null;
  expectedPid?: string | null;
  member: boolean;
  getGuests: () => Guests | Promise<Guests>;
  roomProcessPermissions: DesktopContext['roomProcessPermissions'];
  terminalJobUpdates: DesktopContext['terminalJobUpdates'];
  templateForkUpdates?: DesktopContext['templateForkUpdates'] | null;
  jobFailure: (code: string) => Error;
  signal?: AbortSignal;
}

/**
 * Launch a shared foreground terminal job, preferring O(1) CoW fork from a clean warm
 * template for ANY eligible heavy runtime (`python`, `python3`, `sqlite3`, `js`, etc.)
 * via upstream `@chronolog/wasm-os/proc-templates`, with clean fallback to `os/desktop exec`.
 */
export async function launchSharedTerminalJob({
  session,
  win,
  osTopic,
  processTreeTopic,
  pid,
  argv,
  cwd,
  tty,
  expectedPid,
  getGuests,
  roomProcessPermissions,
  terminalJobUpdates,
  jobFailure,
  signal,
}: LaunchSharedTerminalJobOptions) {
  signal?.throwIfAborted();
  const permissions = roomProcessPermissions(await getGuests());
  signal?.throwIfAborted();
  const job = { topic: osTopic, procTopic: processTreeTopic(pid), pid, argv, cwd, tty };

  const submitJob = async (submission: OsSubmission) => {
    let phase = 'submit';
    try {
      const op = await session.submit(submission);
      phase = 'materialized';
      return (await op.materialized()) as LogMaterialized & { conflictRecorded?: boolean };
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      const failure = error as { phase?: string; message?: string; code?: string } | null | undefined;
      const fields = { operationId: submission.operationId, phase: failure?.phase ?? phase };
      if (error instanceof Error && Object.isExtensible(error)) throw Object.assign(error, fields);
      throw Object.assign(new Error(failure?.message ?? String(error), { cause: error }), fields, { code: failure?.code });
    }
  };
  const updates = terminalJobUpdates({ ...job, tty: tty ?? { cols: 80, rows: 24 }, permissions, win: win as DesktopWindow & { title: string }, expectedPid: expectedPid as string | undefined });
  const done = await submitJob({
    operationId: `job.${win.id}.${pid}`,
    updates,
    ...(signal ? { signal } : {}),
  });
  if (done.outcome !== 'accepted' || done.conflictRecorded) {
    if (done.rejectionCode === 'wm:job_already_running') {
      return { status: 'already_running' };
    }
    throw jobFailure(done.rejectionCode ?? 'The program could not start.');
  }
  return { status: 'started', pid, procTopic: job.procTopic, forkedFromTemplate: false };
}
