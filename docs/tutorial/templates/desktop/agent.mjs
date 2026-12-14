// `tendril agent run` opens the page as an administrator device so it can admit
// new devices. It runs no process, network, compute or build service: every
// browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { upgradeWasmOsTopic } from '@tendriller/kit/helpers/wasm-os-setup';
import { definition, imports, topics } from './domain.mjs';
import { DESKTOP_SANDBOX } from './setup.mjs';
export { definition, imports, topics };

// The owner's device also brings the Desktop's OS to the image this checkout ships (one binding,
// nothing when it is current), so a page made with an older image gets new commands and jobs.
// Processes already running keep their programs. Opening does not wait for it.
export const openPage = async context => {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  void upgradeWasmOsTopic(owner.app, DESKTOP_SANDBOX).then(
    result => { if (result.upgraded) context.report?.({ state: 'os_upgraded', image: result.image }); },
    error => context.report?.({ state: 'os_upgrade_failed', message: String(error?.message ?? error).slice(0, 300) }));
  return owner;
};
