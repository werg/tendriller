import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { provisionDeclarativeSandbox } from '@tendriller/kit/helpers/wasm-os-setup';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export const COMMONS_SANDBOX = Object.freeze({
  name: 'commons',
  domain: 'os',
  drive: 'vfs',
  claimedAccounts: true,
  topics: ['source/commons', 'procs'],
  writes: ['procs', 'source/commons'],
  installBuilder: true,
  installSdk: true,
  dirs: ['/shared'],
});

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpMachine(context);
  return { ...prepared, ...data };
}

/** Provision the commons `@chronolog/wasm-os` runtime (`os/commons`, `procs`, `source/commons`). */
async function setUpMachine(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    await provisionDeclarativeSandbox(owner.app, COMMONS_SANDBOX, {
      callerDir: import.meta.dirname,
      // The host's one shared copy of the OS image, as the Desktop names it: the page stores and
      // uploads none of it, and a workspace needs no image package (docs/design/SHARED_OS_IMAGE.md)
      host: context.host,
    });
  } finally {
    await owner.close();
  }
}
