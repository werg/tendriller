// Foreground terminal job launcher and idle WASI shell/run-lane warmer.
// Delegates warm-template discovery to upstream `@chronolog/wasm-os/proc-templates`
// and program capability lookup to `@chronolog/wasm-os/jobs` so EVERY heavy interactive
// runtime (python, sqlite3, js, etc.) automatically gets O(1) CoW forks on demand.
import { describeOsProgram } from '@chronolog/wasm-os/jobs';
import { findWarmProcessTemplate } from '@chronolog/wasm-os/proc-templates';
import type { OsSubmission, Tty } from '@chronolog/wasm-os/shapes';
import type { LogMaterialized } from '@chronolog/peer-session';
import { resolveDesktopDomain } from './domain-id.ts';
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
  snapshot,
  win,
  osTopic,
  processTreeTopic,
  pid,
  argv,
  cwd,
  tty,
  expectedPid,
  member,
  getGuests,
  roomProcessPermissions,
  terminalJobUpdates,
  templateForkUpdates,
  jobFailure,
  signal,
}: LaunchSharedTerminalJobOptions) {
  signal?.throwIfAborted();
  const permissions = roomProcessPermissions(await getGuests());
  signal?.throwIfAborted();
  const job = { topic: osTopic, procTopic: processTreeTopic(pid), pid, argv, cwd, tty };
  const program = argv[0];
  const profile = describeOsProgram(program);
  const isBareWarmable = argv.length === 1 && Boolean(profile.warmTemplate) && cwd === '/mnt/shared';

  let warmTpl = null;
  let parent = null;
  if (isBareWarmable && typeof templateForkUpdates === 'function') {
    // a job's name, or an entry naming it
    const jobs = snapshot?.jobs as (string & { name?: string; descriptor?: string })[] | undefined;
    const jobEntry = jobs?.find(j => j?.name === program || j === program)
      ?? jobs?.find(j => j?.name === profile.warmTemplate || j === profile.warmTemplate);
    const descriptorRef = (program ? snapshot?.jobDescriptors?.[program] : undefined)
      ?? (profile.warmTemplate ? snapshot?.jobDescriptors?.[profile.warmTemplate] : undefined)
      ?? jobEntry?.descriptor
      ?? (program ? (snapshot?.os as { packages?: Record<string, { job?: string }> } | undefined)?.packages?.[program]?.job : undefined)
      ?? null;
    if (typeof descriptorRef === 'string' && descriptorRef.startsWith('cas:sha256-')) {
      try {
        const found = await findWarmProcessTemplate({
          program,
          descriptorRef,
          argv,
          cwd,
          trees: snapshot?.trees,
          session,
          member: member ? { role: 'writer' } : { role: 'guest' },
        });
        signal?.throwIfAborted();
        if (found) {
          warmTpl = { topic: found.topic, pid: found.pid };
          parent = found.proc;
        }
      } catch {
        // Template not yet provisioned or unreachable; fall back cleanly to normal launch.
      }
    }
  }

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
  if (parent && Number.isSafeInteger(parent.step) && /^cas:sha256-[a-f0-9]{64}$/u.test(parent.checkpointRoot as string)) {
    // A parent is found only with the helper, beside its template
    const template = warmTpl as { topic: string; pid: string };
    const forkUpdates = (templateForkUpdates as NonNullable<typeof templateForkUpdates>)({
      procTopic: template.topic,
      templatePid: template.pid,
      fromStep: parent.step,
      fromCheckpointRoot: parent.checkpointRoot,
      tty: tty && (tty.cols !== parent.tty?.cols || tty.rows !== parent.tty?.rows) ? tty : null,
      childPid: pid,
      permissions,
      win: win as DesktopWindow & { title: string }, // a terminal window is titled
      appName: program,
      expectedPid: expectedPid as string | undefined,
    });
    const done = await submitJob({
      domain: resolveDesktopDomain(session),
      operationId: `job.tpl.${win.id}.${pid}`,
      attest: true,
      updates: forkUpdates,
      ...(signal ? { signal } : {}),
    });
    if (done.outcome === 'accepted' && !done.conflictRecorded) {
      return { status: 'started', pid, procTopic: template.topic, forkedFromTemplate: true };
    }
    if (done.rejectionCode === 'wm:job_already_running') {
      return { status: 'already_running' };
    }
    // A second operation is safe only when the atomic fork was definitively refused.
    if (done.outcome !== 'rejected' || !['proc:fork_denied', 'proc:compute_denied', 'proc:unknown_pid',
      'proc:unknown_checkpoint', 'proc:terminated', 'proc:resize_denied', 'proc:not_found'].includes(done.rejectionCode ?? '')) {
      throw jobFailure(done.rejectionCode ?? 'Could not confirm the template launch.');
    }
    signal?.throwIfAborted();
  }

  const updates = terminalJobUpdates({ ...job, permissions, win: win as DesktopWindow & { title: string }, expectedPid: expectedPid as string | undefined });
  const done = await submitJob({
    domain: resolveDesktopDomain(session),
    operationId: `job.${win.id}.${pid}`,
    attest: true,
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
