import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import {
  ensureProcTreeTopic,
  ensureSourceRepoTopic,
  ensureVfsDirs,
  ensureWasmOsTopic,
} from '@tendriller/kit/helpers/wasm-os-setup';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

const COMMONS_MACHINE = 'commons';
const COMMONS_SOURCE = 'source/commons';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpMachine(context);
  return { ...prepared, ...data };
}

/**
 * Provision the commons `@chronolog/wasm-os` runtime once with the page:
 * binds `os/commons` (`wasi-proc-v3`, `chronolog-shell.wasm`, demand-paged `/mnt`,
 * CAS-native `git`, `/pkg/tendril-build`, `/pkg/tendriller-sdk`), `procs`, and `source/commons`.
 */
async function setUpMachine(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    await ensureVfsDirs(app, ['/shared']);
    await ensureWasmOsTopic(app, {
      name: COMMONS_MACHINE,
      domain: 'os',
      drive: 'vfs',
      claimedAccounts: true,
      installBuilder: true,
      installSdk: true,
      callerDir: import.meta.dirname,
    });
    await ensureProcTreeTopic(app, { topic: 'procs', domain: 'os' });
    await ensureSourceRepoTopic(app, { topic: COMMONS_SOURCE, domain: 'os', allowPublicPush: true });
    await app.sync();
  } finally {
    await owner.close();
  }
}
