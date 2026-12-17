// Foreground terminal job launcher and idle WASI shell/run-lane warmer.
// Extracted from page.mjs so job launch policy (warm Python REPL CoW fork,
// cached admission permissions, wm:job_already_running handling, and idle
// run-lane Worker pre-warming) is clean, focused, and unit-testable.
import { findWarmPythonReplTemplate } from './desktop-store.mjs';

/**
 * Schedule a low-priority idle warm of `chronolog-shell.wasm` (CAS prefetch) and
 * the nested `chronolog-reducer:run` Worker (via an ephemeral `:` run with an
 * AbortSignal, which actually spawns the run-lane Worker and compiles the Wasm
 * module into its cache before the visitor types their first command).
 */
export function createShellWarmer({ session, os, savesData, isHidden = () => document.hidden }) {
  let started = false;
  return function scheduleShellWarm(branch = null) {
    if (started || isHidden() || savesData()) return;
    started = true;
    void session.extensions.call('os.prefetchShell', []).catch(() => {});
    const run = () => {
      if (isHidden() || savesData()) {
        started = false;
        return;
      }
      // Passing an AbortSignal routes the idle warm through the same nested run-lane
      // Worker that interactive terminal commands use, eliminating cold Worker spawn
      // + Wasm compile on the visitor's first `ls`.
      const warmAbort = new AbortController();
      void os.run(':', {
        mode: 'ephemeral',
        cwd: '/mnt/shared',
        signal: warmAbort.signal,
        ...(branch ? { branch } : {}),
      }).catch(() => {
        started = false;
      });
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1_200 });
    else setTimeout(run, 250);
  };
}

/**
 * Launch a shared foreground terminal job (preferring O(1) CoW fork from a clean
 * warm Python REPL template when starting bare `python`/`python3` in `/mnt/shared`,
 * with clean fallback to `os/desktop exec` and `wm:job_already_running` recovery).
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
  pythonTemplateForkUpdates,
  jobFailure,
  signal,
}) {
  const permissions = roomProcessPermissions(await getGuests());
  signal?.throwIfAborted();
  const job = { topic: osTopic, procTopic: processTreeTopic(pid), pid, argv, cwd, tty };
  const isBarePython = argv.length === 1 && (argv[0] === 'python' || argv[0] === 'python3') && cwd === '/mnt/shared';
  const warmTpl = isBarePython && typeof pythonTemplateForkUpdates === 'function'
    ? findWarmPythonReplTemplate(snapshot, { member })
    : null;

  if (warmTpl) {
    const forkUpdates = pythonTemplateForkUpdates({
      procTopic: warmTpl.topic,
      templatePid: warmTpl.pid,
      childPid: pid,
      permissions,
      win,
      expectedPid,
    });
    const forkOp = await session.submit({
      domain: 'os',
      operationId: `job.tpl.${win.id}.${pid}`,
      attest: true,
      updates: forkUpdates,
      ...(signal ? { signal } : {}),
    });
    const done = await forkOp.materialized();
    if (done.outcome === 'accepted') {
      return { status: 'started', pid, procTopic: warmTpl.topic, forkedFromTemplate: true };
    }
    if (done.rejectionCode === 'wm:job_already_running') {
      return { status: 'already_running' };
    }
    // Fall back cleanly to standard cold exec if the template became stale or denied.
  }

  const updates = terminalJobUpdates({ ...job, permissions, win, expectedPid });
  const op = await session.submit({
    domain: 'os',
    operationId: `job.${win.id}.${pid}`,
    attest: true,
    updates,
    ...(signal ? { signal } : {}),
  });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') {
    if (done.rejectionCode === 'wm:job_already_running') {
      return { status: 'already_running' };
    }
    throw jobFailure(done.rejectionCode ?? 'The program could not start.');
  }
  return { status: 'started', pid, procTopic: job.procTopic, forkedFromTemplate: false };
}
