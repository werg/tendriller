// Foreground terminal job launcher and idle WASI shell/run-lane warmer.
// Delegates warm-template discovery to upstream `@chronolog/wasm-os/proc-templates`
// and program capability lookup to `@chronolog/wasm-os/jobs` so EVERY heavy interactive
// runtime (python, sqlite3, js, etc.) automatically gets O(1) CoW forks on demand.
import { describeOsProgram } from '@chronolog/wasm-os/jobs';
import { findWarmProcessTemplate } from '@chronolog/wasm-os/proc-templates';
import { withProcessWrites } from '@tendriller/core/process-writes';
import { resolveDesktopDomain } from './domain-id.mjs';

/** The page session's worker calls a warm uses. @typedef {{ extensions: { call(name: string, args: readonly unknown[]): Promise<unknown> }, warmCompute?: () => unknown }} WarmSession */

const warn = (/** @type {unknown} */ error, /** @type {string} */ operation) => console.warn(operation, error);

/**
 * Schedule a low-priority idle warm of `chronolog-shell.wasm` (CAS prefetch) and,
 * once a terminal mounts, pre-spawn the nested `chronolog-reducer:run` Worker without
 * running a command or taking the `os` domain lock.
 * @param {{ session: WarmSession, savesData: () => boolean, isHidden?: () => boolean, onError?: (error: unknown, operation: string) => unknown }} options
 */
export function createShellWarmer({ session, savesData, isHidden = () => document.hidden, onError = warn }) {
  let prefetchStarted = false;
  let workerWarmStarted = false;
  /** @type {(() => void) | null} */
  let pendingWarm = null;
  function warm(/** @type {unknown} */ _branch = null, { prefetchOnly = false } = {}) {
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
 * @param {Pick<WarmSession, 'extensions'>} session
 * @param {{ savesData?: () => boolean, onError?: (error: unknown, operation: string) => unknown }} [options]
 */
export function createProcessPrefetcher(session, { savesData, onError = warn } = {}) {
  /** @type {Map<string, Record<string, string>>} */
  const seen = new Map();
  return function prefetchProcess(/** @type {{ descriptorRef?: string | null, checkpointRoot?: string | null, ramRoot?: string | null } | null | undefined} */ proc, { priority = 'high' } = {}) {
    if (!proc || savesData?.()) return;
    /** @type {Record<string, string>} */
    const request = {};
    /** @type {string[]} */
    const keys = [];
    for (const field of /** @type {const} */ (['descriptorRef', 'checkpointRoot', 'ramRoot'])) {
      const ref = proc[field];
      if (typeof ref !== 'string' || !ref) continue;
      const key = priority + '|' + ref;
      if (seen.has(key) || (priority === 'idle' && seen.has('high|' + ref))) continue;
      request[field] = ref;
      keys.push(key);
      seen.set(key, request);
      if (seen.size > 64) seen.delete(/** @type {string} it holds more than 64 */ (seen.keys().next().value));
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

/** @typedef {Parameters<import('./page.mjs').DesktopContext['roomProcessPermissions']>[0]} Guests */

/**
 * Launch a shared foreground terminal job, preferring O(1) CoW fork from a clean warm
 * template for ANY eligible heavy runtime (`python`, `python3`, `sqlite3`, `js`, etc.)
 * via upstream `@chronolog/wasm-os/proc-templates`, with clean fallback to `os/desktop exec`.
 * @param {object} options
 * @param {import('./page.mjs').DesktopSession} options.session
 * @param {import('./page.mjs').PageSnapshot | null | undefined} options.snapshot
 * @param {import('./desktop-store.mjs').DesktopWindow} options.win
 * @param {string} options.osTopic
 * @param {(pid: string) => string} options.processTreeTopic
 * @param {string} options.pid
 * @param {string[]} options.argv
 * @param {string} options.cwd
 * @param {import('@chronolog/wasm-os/shapes').Tty | null} [options.tty]
 * @param {string | null} [options.expectedPid]
 * @param {boolean} options.member
 * @param {() => Guests | Promise<Guests>} options.getGuests
 * @param {import('./page.mjs').DesktopContext['roomProcessPermissions']} options.roomProcessPermissions
 * @param {import('./page.mjs').DesktopContext['terminalJobUpdates']} options.terminalJobUpdates
 * @param {import('./page.mjs').DesktopContext['templateForkUpdates'] | null} [options.templateForkUpdates]
 * @param {(code: string) => Error} options.jobFailure
 * @param {AbortSignal} [options.signal]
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
}) {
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
    const jobs = /** @type {(string & { name?: string, descriptor?: string })[] | undefined} a job's name, or an entry naming it */ (snapshot?.jobs);
    const jobEntry = jobs?.find(j => j?.name === program || j === program)
      ?? jobs?.find(j => j?.name === profile.warmTemplate || j === profile.warmTemplate);
    const descriptorRef = snapshot?.jobDescriptors?.[program]
      ?? snapshot?.jobDescriptors?.[/** @type {string} bare warmable */ (profile.warmTemplate)]
      ?? jobEntry?.descriptor
      ?? /** @type {{ packages?: Record<string, { job?: string }> } | undefined} */ (snapshot?.os)?.packages?.[program]?.job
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

  const submitJob = async (/** @type {import('@chronolog/wasm-os/shapes').OsSubmission} */ submission) => {
    let phase = 'submit';
    try {
      // A program can write its files and end within its start
      const { submission: prepared } = await withProcessWrites(submission, session);
      const op = await session.submit(prepared);
      phase = 'materialized';
      return /** @type {import('@chronolog/peer-session').LogMaterialized & { conflictRecorded?: boolean }} */ (await op.materialized());
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      const failure = /** @type {{ phase?: string, message?: string, code?: string } | null | undefined} */ (error);
      const fields = { operationId: submission.operationId, phase: failure?.phase ?? phase };
      if (error instanceof Error && Object.isExtensible(error)) throw Object.assign(error, fields);
      throw Object.assign(new Error(failure?.message ?? String(error), { cause: error }), fields, { code: failure?.code });
    }
  };
  if (parent && Number.isSafeInteger(parent.step) && /^cas:sha256-[a-f0-9]{64}$/u.test(/** @type {string} */ (parent.checkpointRoot))) {
    // A parent is found only with the helper, beside its template
    const template = /** @type {{ topic: string, pid: string }} */ (warmTpl);
    const forkUpdates = /** @type {NonNullable<typeof templateForkUpdates>} */ (templateForkUpdates)({
      procTopic: template.topic,
      templatePid: template.pid,
      fromStep: parent.step,
      fromCheckpointRoot: parent.checkpointRoot,
      tty: tty && (tty.cols !== parent.tty?.cols || tty.rows !== parent.tty?.rows) ? tty : null,
      childPid: pid,
      permissions,
      win: /** @type {import('./desktop-store.mjs').DesktopWindow & { title: string }} a terminal window is titled */ (win),
      appName: program,
      expectedPid: /** @type {string | undefined} */ (expectedPid),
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

  const updates = terminalJobUpdates({ ...job, permissions, win: /** @type {import('./desktop-store.mjs').DesktopWindow & { title: string }} a terminal window is titled */ (win), expectedPid: /** @type {string | undefined} */ (expectedPid) });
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
