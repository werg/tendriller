// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { guestsOf } from '@tendriller/kit/helpers/local-sandbox';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { roomTemplatePermissions } from '@tendriller/kit/helpers/provisional-proc';
import { importWasmOs, upgradeWasmOsServices, upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, resolveDesktopDomain, topics } from './domain.mjs';
import { DESKTOP_SANDBOX, DESKTOP_SUDO } from './setup.mjs';
export { definition, imports, topics };

function reportFailure(context, code, error) {
  if (!context.report) { console.error(code, error); return; }
  context.report({ error: { code, message: String(error?.message ?? error).slice(0, 300) } });
}

// The owner's device also brings the Desktop's OS to the image this release ships (the host's
// shared root, or this checkout's image), so a page made with an older image gets new commands and
// jobs; running processes keep their programs. It starts after the page is open and never delays
// it: when the OS is current it costs one digest of the image's indexes and binds nothing.
export const openPage = async context => {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement });
  setTimeout(() => {
    upgradeWasmOsTopic(owner.app, DESKTOP_SANDBOX, { host: context.host ?? null }).then(
      result => {
        if (result.upgraded) context.report?.({ state: 'os_upgraded', image: result.image });
        else if (result.skipped) context.report?.({ state: 'os_upgrade_skipped', message: `The Desktop's OS keeps its image: ${result.skipped}` });
      },
      error => context.report?.({ error: { code: 'os_upgrade_failed',
        message: `The Desktop's OS could not be upgraded to this checkout's image: ${String(error?.message ?? error).slice(0, 300)}` } }))
      .then(() => upgradeWasmOsServices(owner.app, { name: DESKTOP_SANDBOX.name, ...DESKTOP_SUDO }))
      .then(result => { if (result.upgraded.length) context.report?.({ state: 'os_services_upgraded', topics: result.upgraded }); },
        error => context.report?.({ error: { code: 'os_services_upgrade_failed',
          message: `The Desktop's mail and root vote could not be upgraded: ${String(error?.message ?? error).slice(0, 300)}` } }))
      // Pre-boot (and reconcile permissions on) shared heavy runtime templates via upstream
      // `@chronolog/wasm-os` helpers so every visitor gets instant O(1) CoW forks.
      .then(async () => {
        await owner.app.sync?.();
        // Keep `wm`'s `python-kernel` registration aligned with `os/desktop`'s current `python3`
        // job descriptor so Notebook always O(1)-forks the warmed kernel after an OS image upgrade.
        try {
          const pyJob = owner.app.session.authority?.latest().registers.bindings?.get('os/desktop')?.config?.jobs?.python3;
          const pyDesc = typeof pyJob === 'string' ? pyJob : pyJob?.descriptor;
          if (typeof pyDesc === 'string' && pyDesc.startsWith('cas:sha256-')) {
            const wm = await owner.app.query('wm', { query: 'wm', arguments: {} }).catch(() => null);
            if (wm?.apps?.['python-kernel']?.descriptorRef !== pyDesc) {
              const op = await owner.app.submit({
                domain: resolveDesktopDomain(owner.app.session),
                operationId: `agent.register.python-kernel.${pyDesc.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`,
                content: [pyDesc.slice('cas:sha256-'.length)],
                updates: [{ topic: 'wm', command: 'registerApp', input: { command: 'registerApp', arguments: { name: 'python-kernel', kind: 'kernel', descriptorRef: pyDesc } } }],
              });
              await op.materialized();
              await owner.app.sync?.();
            }
          }
        } catch (error) { reportFailure(context, 'python_kernel_register_failed', error); }
        const tplPerms = roomTemplatePermissions(guestsOf(owner.app));
        const [{ ensureWarmNotebookKernel }, { ensureWarmProgramTemplates }] = await Promise.all([
          importWasmOs('notebook-kernel.mjs', { callerDir: import.meta.dirname }),
          importWasmOs('proc-templates.mjs', { callerDir: import.meta.dirname }),
        ]);
        try {
          const kernel = await ensureWarmNotebookKernel(owner.app, { permissions: tplPerms });
          if (kernel?.skipped || kernel?.ready === false) context.report?.({ state: 'notebook_kernel_warm_skipped', message: kernel.skipped ?? 'Kernel did not reach its prompt.' });
          else if (kernel?.pid && !kernel.reused && kernel.ready) context.report?.({ state: 'notebook_kernel_warmed', pid: kernel.pid });
        } catch (error) { reportFailure(context, 'notebook_kernel_warm_failed', error); }
        // Guard background template prewarm writes with `assumes` on `vfs` so a concurrent
        // `/shared` write cleanly refuses the stale prewarm (`ASSUMPTION_FAILED`) before any
        // passive visitor would have to re-execute CPython locally, then retry once on fresh `vfs`.
        const desktopDomain = resolveDesktopDomain(owner.app.session);
        const vfsGuardedApp = new Proxy(owner.app, {
          get(target, prop, receiver) {
            if (prop !== 'submit') return Reflect.get(target, prop, receiver);
            return async (request, ...rest) => {
              if (request && !request.assumes && request.domain === desktopDomain && typeof target.readView === 'function') {
                const view = await target.readView().catch(() => null);
                try {
                  if (view && typeof view.topicLastOpId === 'function' && view.topics?.includes?.('vfs')) {
                    return target.submit({ ...request, assumes: [{ topic: 'vfs', lastOpId: view.topicLastOpId('vfs') ?? null }] }, ...rest);
                  }
                } finally { view?.release?.(); }
              }
              return target.submit(request, ...rest);
            };
          },
        });
        let warmed = {};
        for (let attempt = 0; attempt < 2; attempt++) {
          let assumptionFailed = false;
          warmed = await ensureWarmProgramTemplates(vfsGuardedApp, {
            jobs: ['python3'],
            permissions: tplPerms,
            onError: (name, error) => {
              if (String(error?.message ?? error).includes('ASSUMPTION_FAILED') && attempt === 0) {
                assumptionFailed = true;
                return;
              }
              reportFailure(context, `${name}_warm_failed`, error);
            },
          });
          if (!assumptionFailed) break;
          await owner.app.sync?.();
        }
        for (const [name, res] of Object.entries(warmed)) {
          if (res?.error) continue;
          if (res?.skipped || res?.ready === false) context.report?.({ state: `${name}_warm_skipped`, message: res.skipped ?? `${name} did not reach its prompt.` });
          else if (res?.pid && !res.reused && res.ready) context.report?.({ state: name === 'python3' ? 'python_repl_warmed' : `${name}_warmed`, pid: res.pid });
        }
        // Publish a primary-domain checkpoint once the setup/warm-template entries reach a final cut so
        // cold visitors boot straight from a verified checkpoint bundle (zero historical replay).
        const ensureOsCheckpoint = async (attempt = 0) => {
          try {
            if (owner.app.status?.phase === 'closed') return;
            await owner.app.sync?.();
            const published = await owner.app.publishCheckpoint?.(desktopDomain);
            if (Array.isArray(published) && published.length > 0) {
              context.report?.({ state: 'os_checkpoint_published', throughMs: published[0]?.claim?.throughMs ?? null });
              return;
            }
            if (attempt < 4) {
              const slack = owner.app.session?.finality?.(desktopDomain)?.policy?.slackMs ?? 60_000;
              const waitMs = Math.min(Math.max(15_000, slack + 3_000), 130_000);
              const timer = setTimeout(() => { void ensureOsCheckpoint(attempt + 1); }, waitMs);
              timer.unref?.();
            }
          } catch (error) { reportFailure(context, 'os_checkpoint_failed', error); }
        };
        void ensureOsCheckpoint(0);
      })
      .catch(error => reportFailure(context, 'template_setup_failed', error));
  }, 0);
  return owner;
};
