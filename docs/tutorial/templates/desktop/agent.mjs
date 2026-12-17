// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { importWasmOs, upgradeWasmOsServices, upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
import { DESKTOP_SANDBOX, DESKTOP_SUDO } from './setup.mjs';
export { definition, imports, topics };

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
      .then(async () => {
        const { ensureWarmNotebookKernel } = await importWasmOs('notebook-kernel.mjs', { callerDir: import.meta.dirname });
        return ensureWarmNotebookKernel(owner.app);
      })
      .then(result => { if (result?.pid && !result.reused && result.ready) context.report?.({ state: 'notebook_kernel_warmed', pid: result.pid }); },
        error => context.report?.({ state: 'notebook_kernel_warm_skipped', message: String(error?.message ?? error).slice(0, 200) }));
  }, 0);
  return owner;
};
