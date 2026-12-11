import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
 * The commons runtime, set up once with the page:
 * - Default (`TENDRIL_COMMONS_RUNTIME !== 'linux'`): binds `@chronolog/wasm-os` `os/commons`
 *   reducer (`wasi-proc-v3`, `chronolog-shell.wasm`, demand-paged `/mnt`, CAS-native `git`,
 *   `/pkg/tendril-build`, `/pkg/tendriller-sdk`, `procs`, and `source/commons`).
 * - Optional compatibility fallback (`TENDRIL_COMMONS_RUNTIME=linux`): binds & boots RV64 Linux
 *   `vm/commons` for unmodified ELF binaries (requires `TENDRIL_SANDBOX_ROOT` / `chronolog-os`).
 */
async function setUpMachine(context) {
  const useLinux = process.env.TENDRIL_COMMONS_RUNTIME === 'linux';
  let osRoot = null;
  if (useLinux) {
    osRoot = [process.env.TENDRIL_SANDBOX_ROOT, resolve(process.cwd(), '../chronolog-os'), resolve(homedir(), 'chronolog-os')]
      .filter(Boolean).find(d => existsSync(join(d, 'packages/vm/src/machines.mjs')));
    if (!osRoot) {
      throw Object.assign(Error('TENDRIL_COMMONS_RUNTIME=linux requires chronolog-os: set TENDRIL_SANDBOX_ROOT to a chronolog-os checkout.'), { code: 'commons_needs_chronolog_os' });
    }
  }
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    await ensureVfsDirs(app, ['/shared']);
    if (!useLinux) {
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
    } else {
      const { bootMachine, createMachine, linuxBootBundle, machineTopic } = await import(pathToFileURL(join(osRoot, 'packages/vm/src/machines.mjs')).href);
      const topic = machineTopic(COMMONS_MACHINE);
      const bound = app.session.authority?.latest().registers.bindings?.has(topic);
      if (bound) {
        const existing = await app.query(topic, null).catch(() => null);
        if (existing?.image) return;
      }
      const boot = linuxBootBundle({ linuxDir: join(osRoot, 'artifacts/linux') });
      if (bound) await bootMachine(app, { name: COMMONS_MACHINE, boot });
      else await createMachine(app, { name: COMMONS_MACHINE, boot, domain: 'os', drive: 'vfs', claimedAccounts: true });
    }
    await app.sync();
  } finally {
    await owner.close();
  }
}
