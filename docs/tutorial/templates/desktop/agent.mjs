// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { importWasmOs, upgradeWasmOsServices, upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
import { DESKTOP_SANDBOX, DESKTOP_SUDO } from './setup.mjs';
export { definition, imports, topics };

async function prewarmNotebookTemplate(app, { topic = 'procs', domain = 'os', wmTopic = 'wm', osTopic = 'os/desktop' } = {}) {
  const wm = await app.query(wmTopic, null).catch(() => null);
  let descriptorRef = wm?.apps?.['python-kernel']?.descriptorRef ?? null;
  if (typeof descriptorRef !== 'string') {
    const pyJob = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs?.python3;
    descriptorRef = typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null;
  }
  if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) {
    return { pid: null, skipped: 'no_kernel_program' };
  }
  const { KERNEL_LIMITS, kernelUpdates, parseKernelFrames } = await importWasmOs('notebook-kernel.mjs', { callerDir: import.meta.dirname });
  const tplPid = `tpl-python-kernel-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  const isClean = proc => {
    if (!proc || typeof proc !== 'object' || proc.status !== 'waiting' || !['stdin', 'input'].includes(proc.waitReason)) return false;
    if (typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false;
    if (proc.lastInput != null || proc.inbox?.length) return false;
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    return frames.length > 0 && frames.at(-1)?.type === 'ready' && !frames.some(f => f.type === 'execute_reply' || f.type === 'refused');
  };
  const existing = await app.query(topic, { query: 'get', arguments: { pid: tplPid } }).catch(() => null);
  if (isClean(existing)) return { pid: tplPid, step: existing.step ?? null, reused: true, ready: true };
  if (existing && existing.status !== 'exited' && existing.status !== 'killed') {
    return { pid: tplPid, step: existing.step ?? null, reused: false, skipped: 'dirty' };
  }
  const tplPerms = { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' };
  const apply = async updates => {
    const op = await app.submit({ domain, operationId: `kernel.prewarm.${globalThis.crypto.randomUUID()}`, attest: true, updates });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(String(done.rejectionCode ?? 'prewarm refused'));
    await app.caughtUp?.();
    return app.query(topic, { query: 'get', arguments: { pid: tplPid } }).catch(() => null);
  };
  let proc = await apply(kernelUpdates.spawn({ topic, pid: tplPid, descriptorRef, permissions: tplPerms }));
  for (let q = 1; !isClean(proc) && q < KERNEL_LIMITS.startQuanta; q++) {
    if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break;
    proc = await apply(kernelUpdates.step({ topic, pid: tplPid }));
  }
  return { pid: tplPid, step: proc?.step ?? null, reused: false, ready: isClean(proc) };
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
      // Pre-boot the shared CPython Notebook template once in the background so the very first
      // browser user gets an instant O(1) CoW fork instead of a ~25s cold start.
      .then(() => prewarmNotebookTemplate(owner.app))
      .then(result => { if (result?.pid && !result.reused && result.ready) context.report?.({ state: 'notebook_kernel_warmed', pid: result.pid }); },
        error => context.report?.({ state: 'notebook_kernel_warm_skipped', message: String(error?.message ?? error).slice(0, 200) }));
  }, 0);
  return owner;
};
