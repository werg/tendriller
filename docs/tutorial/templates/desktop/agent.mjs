// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { guestsOf } from '@tendriller/kit/helpers/local-sandbox';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { roomTemplatePermissions } from '@tendriller/kit/helpers/provisional-proc';
import { importWasmOs, upgradeWasmOsServices, upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
import { DESKTOP_SANDBOX, DESKTOP_SUDO } from './setup.mjs';
export { definition, imports, topics };

async function readTemplate(app, topic, pid) {
  try {
    return await app.query(topic, { query: 'get', arguments: { pid, history: 'refs' } });
  } catch (error) {
    if (error?.message === 'UNKNOWN_TOPIC:' + topic) return null;
    throw error;
  }
}

function reportFailure(context, code, error) {
  if (!context.report) { console.error(code, error); return; }
  context.report({ error: { code, message: String(error?.message ?? error).slice(0, 300) } });
}

async function reconcileTemplatePermissions(app, topic, pid, desired) {
  const existing = await readTemplate(app, topic, pid);
  if (!existing || existing.status !== 'waiting' || existing.lastInput != null || existing.inbox?.length) return false;
  const cur = existing.permissions ?? {};
  const matches = ['compute', 'deliver', 'signal', 'fork'].every(
    action => JSON.stringify(cur[action] ?? null) === JSON.stringify(desired[action] ?? null),
  );
  if (matches) return false;
  const op = await app.submit({
    domain: 'os',
    operationId: `tpl.perms.${pid}.${globalThis.crypto.randomUUID()}`,
    attest: true,
    updates: [{ topic, command: 'setPermissions', input: { command: 'setPermissions', arguments: { pid, permissions: desired } } }],
  });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Error(done.rejectionCode ?? 'Template permission update refused.');
  await app.caughtUp?.();
  return true;
}

async function warmPythonReplTemplate(app, permissions, callerDir) {
  const templatesMod = await importWasmOs('proc-templates.mjs', { callerDir });
  if (typeof templatesMod.ensureWarmPythonRepl === 'function') {
    return templatesMod.ensureWarmPythonRepl(app, { permissions });
  }
  // Compatible fallback when running against @chronolog/wasm-os@0.8.2 before ensureWarmPythonRepl ships.
  const jobsMod = await importWasmOs('jobs.mjs', { callerDir });
  const pyJob = app.session?.authority?.latest?.()?.registers?.bindings?.get('os/desktop')?.config?.jobs?.python3;
  const resolved = typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null;
  if (typeof resolved !== 'string' || !resolved.startsWith('cas:sha256-')) return { pid: null, skipped: 'no_python_job' };
  const tplPid = `tpl-python-repl-${resolved.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  const topic = jobsMod.processTreeTopic(tplPid);
  const isClean = proc => proc && proc.status === 'waiting' && proc.waitReason === 'stdin' &&
    proc.lastInput == null && !proc.inbox?.length && typeof proc.stdout === 'string' && proc.stdout.endsWith('>>> ');
  const existing = await readTemplate(app, topic, tplPid);
  if (isClean(existing)) {
    const permissionsUpdated = await reconcileTemplatePermissions(app, topic, tplPid, permissions);
    const current = permissionsUpdated ? await readTemplate(app, topic, tplPid) : existing;
    if (!isClean(current) || !Object.keys(permissions).every(key => current.permissions?.[key] === permissions[key])) {
      throw Error('Python template changed during permission reconciliation.');
    }
    return { pid: tplPid, topic, step: current.step ?? null, reused: true, ready: true, ...(permissionsUpdated && { permissionsUpdated }) };
  }
  if (existing && existing.status !== 'exited' && existing.status !== 'killed') {
    return { pid: tplPid, topic, step: existing.step ?? null, reused: false, skipped: 'dirty' };
  }
  const apply = async updates => {
    const op = await app.submit({ domain: 'os', operationId: `python.prewarm.${globalThis.crypto.randomUUID()}`, attest: true, updates });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(String(done.rejectionCode ?? 'prewarm refused'));
    await app.caughtUp?.();
    return app.query(topic, { query: 'get', arguments: { pid: tplPid, history: 'refs' } });
  };
  const env = { ...jobsMod.pythonEnv(), ...(pyJob?.env && typeof pyJob.env === 'object' ? pyJob.env : {}) };
  const argv = Array.isArray(pyJob?.argv) && pyJob.argv.length > 0 ? [...pyJob.argv] : [jobsMod.PYTHON_EXECUTABLE];
  let proc = await apply(templatesMod.templateSpawnUpdates({
    topic, pid: tplPid, descriptorRef: resolved, argv, env, cwd: '/mnt/shared',
    maxFuel: jobsMod.PYTHON_FUEL, quantumFuel: jobsMod.PYTHON_FUEL, permissions,
    ...(pyJob?.packages && typeof pyJob.packages === 'object' ? { packages: pyJob.packages } : {}),
  }));
  for (let q = 1; !isClean(proc) && q < (templatesMod.DEFAULT_TEMPLATE_START_QUANTA ?? 8); q++) {
    if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break;
    proc = await apply([{ topic, command: 'step', input: { command: 'step', arguments: { pid: tplPid } } }]);
  }
  return { pid: tplPid, topic, step: proc?.step ?? null, reused: false, ready: isClean(proc) };
}

// The owner's device also brings the Desktop's OS to the image this release ships (the host's
// shared root, or this checkout's image), so a page made with an older image gets new commands and
// jobs; running processes keep their programs. It starts
// after the page is open and never delays it: when the OS is current it costs one digest of the
// image's indexes and binds nothing. A failure is reported as an error, which the agent's health
// shows the owner (the page also keeps showing administrators "Update available").
export const openPage = async context => {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement });
  setTimeout(() => {
    // The host's shared image root names the image, so a workspace without the image package
    // upgrades too; with no image on the host or here, the OS stays as it is and says why
    upgradeWasmOsTopic(owner.app, DESKTOP_SANDBOX, { host: context.host ?? null }).then(
      result => {
        if (result.upgraded) context.report?.({ state: 'os_upgraded', image: result.image });
        else if (result.skipped) context.report?.({ state: 'os_upgrade_skipped', message: `The Desktop's OS keeps its image: ${result.skipped}` });
      },
      error => context.report?.({ error: { code: 'os_upgrade_failed',
        message: `The Desktop's OS could not be upgraded to this checkout's image: ${String(error?.message ?? error).slice(0, 300)}` } }))
      // Mail and the root vote get this checkout's reducer and the Desktop's root-vote rules
      .then(() => upgradeWasmOsServices(owner.app, { name: DESKTOP_SANDBOX.name, ...DESKTOP_SUDO }))
      .then(result => { if (result.upgraded.length) context.report?.({ state: 'os_services_upgraded', topics: result.upgraded }); },
        error => context.report?.({ error: { code: 'os_services_upgrade_failed',
          message: `The Desktop's mail and root vote could not be upgraded: ${String(error?.message ?? error).slice(0, 300)}` } }))
      // Pre-boot (and reconcile permissions on) the shared CPython Notebook and REPL templates
      // using the room's actual guest policy so every visitor gets instant O(1) CoW forks.
      .then(async () => {
        await owner.app.sync?.();
        // Hydrate the Python job descriptors + stdlib package trees into local CAS before spawning
        // warm templates so cold CPython boot never hits FOLD_INTERRUPTED on missing stdlib nodes.
        const osCfg = owner.app.session?.authority?.latest?.()?.registers?.bindings?.get('os/desktop')?.config;
        const pyJobs = [osCfg?.jobs?.['python-kernel'], osCfg?.jobs?.python3].filter(Boolean);
        const pyHashes = new Set();
        const addHash = ref => {
          const m = typeof ref === 'string' ? /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(ref) : null;
          if (m) pyHashes.add(m[1]);
        };
        for (const job of pyJobs) {
          addHash(typeof job === 'string' ? job : job?.descriptor);
          if (job?.packages && typeof job.packages === 'object') {
            for (const pkgRef of Object.values(job.packages)) addHash(pkgRef);
          }
        }
        if (pyHashes.size > 0 && typeof owner.app.session?.fetchContent === 'function') {
          await owner.app.session.fetchContent([...pyHashes]).catch(error => reportFailure(context, 'python_content_prefetch_failed', error));
        }
        const tplPerms = roomTemplatePermissions(guestsOf(owner.app));
        // Both launches write the OS domain. Keep them sequential, but a failed
        // notebook warm-up should not prevent the independent REPL warm-up.
        try {
          const [{ ensureWarmNotebookKernel }, { processTreeTopic }] = await Promise.all([
            importWasmOs('notebook-kernel.mjs', { callerDir: import.meta.dirname }),
            importWasmOs('jobs.mjs', { callerDir: import.meta.dirname }),
          ]);
          const kernel = await ensureWarmNotebookKernel(owner.app, { permissions: tplPerms });
          if (kernel?.pid && kernel.reused && !kernel.permissionsUpdated) {
            await reconcileTemplatePermissions(owner.app, processTreeTopic(kernel.pid), kernel.pid, tplPerms);
          }
          if (kernel?.skipped || kernel?.ready === false) context.report?.({ state: 'notebook_kernel_warm_skipped', message: kernel.skipped ?? 'Kernel did not reach its prompt.' });
          else if (kernel?.pid && !kernel.reused && kernel.ready) context.report?.({ state: 'notebook_kernel_warmed', pid: kernel.pid });
        } catch (error) { reportFailure(context, 'notebook_kernel_warm_failed', error); }
        try {
          const repl = await warmPythonReplTemplate(owner.app, tplPerms, import.meta.dirname);
          if (repl?.skipped || repl?.ready === false) context.report?.({ state: 'python_repl_warm_skipped', message: repl.skipped ?? 'Python did not reach its prompt.' });
          else if (repl?.pid && !repl.reused && repl.ready) context.report?.({ state: 'python_repl_warmed', pid: repl.pid });
        } catch (error) { reportFailure(context, 'python_repl_warm_failed', error); }
      })
      .catch(error => reportFailure(context, 'template_setup_failed', error));
  }, 0);
  return owner;
};
