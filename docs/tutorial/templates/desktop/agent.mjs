// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
import { DESKTOP_SANDBOX } from './setup.mjs';
export { definition, imports, topics };

// The owner's device also brings the Desktop's OS to the image this checkout ships, so a page made
// with an older image gets new commands and jobs; running processes keep their programs. It starts
// after the page is open and never delays it: when the OS is current it costs one digest of the
// image's indexes and binds nothing. A failure is reported as an error, which the agent's health
// shows the owner (the page also keeps showing administrators "Update available").
export const openPage = async context => {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  setTimeout(() => {
    upgradeWasmOsTopic(owner.app, DESKTOP_SANDBOX).then(
      result => { if (result.upgraded) context.report?.({ state: 'os_upgraded', image: result.image }); },
      error => context.report?.({ error: { code: 'os_upgrade_failed',
        message: `The Desktop's OS could not be upgraded to this checkout's image: ${String(error?.message ?? error).slice(0, 300)}` } }));
  }, 0);
  return owner;
};
