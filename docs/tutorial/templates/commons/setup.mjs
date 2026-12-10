import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

const COMMONS_MACHINE = 'commons';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpMachine(context);
  return { ...prepared, ...data };
}

/**
 * The commons runtime, set up once with the page:
 * - Default (`TENDRIL_COMMONS_RUNTIME !== 'linux'`): binds the svelte Wasm-native `os/commons`
 *   reducer (`wasi-proc-v3`, 467 KiB `chronolog-shell.wasm`, zero boot, instant cold join,
 *   demand-paged `/mnt`, CAS-native `git`, and hot `/pkg/<name>` installs).
 * - Optional compatibility fallback (`TENDRIL_COMMONS_RUNTIME=linux`): binds & boots RV64 Linux
 *   `vm/commons` for unmodified ELF binaries.
 */
async function setUpMachine(context) {
  const useLinux = process.env.TENDRIL_COMMONS_RUNTIME === 'linux';
  const osRoot = [process.env.TENDRIL_SANDBOX_ROOT, resolve(process.cwd(), '../chronolog-os'), resolve(homedir(), 'chronolog-os')]
    .filter(Boolean).find(d => existsSync(join(d, useLinux ? 'packages/vm/src/machines.mjs' : 'packages/wasm-os/src/os.mjs')));
  if (!osRoot) {
    throw Object.assign(Error('The commons sets up its OS reducer from chronolog-os: set TENDRIL_SANDBOX_ROOT to a chronolog-os checkout.'), { code: 'commons_needs_chronolog_os' });
  }
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    // /shared exists from the start, so everyone can cd there
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null))) {
      await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
    }
    if (!useLinux) {
      const { createOs, osTopic } = await import(pathToFileURL(join(osRoot, 'packages/wasm-os/src/os.mjs')).href);
      const topic = osTopic(COMMONS_MACHINE);
      const bound = app.session.authority?.latest().registers.bindings?.has(topic);
      if (!bound) {
        await createOs(app, { name: COMMONS_MACHINE, domain: 'os', drive: 'vfs', claimedAccounts: true });
      }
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
