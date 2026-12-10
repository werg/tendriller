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
  await setUpMachine(context);
  return { ...prepared, ...data };
}

/**
 * The commons machine, set up once with the page: `vm/commons` bound in the drive's domain, its
 * users taken only with a home (`claimedAccounts`), and its image made by the `boot` derivation
 * (Linux booted inside the reducer; this process is the submitter, so it runs it and attests).
 * Nothing runs the machine afterwards: each command's submitter runs it in their own tab
 * (`derive: 'submitters'`). The boot bundle comes from chronolog-os's built artifacts
 * (`TENDRIL_SANDBOX_ROOT`, `../chronolog-os` or `~/chronolog-os`).
 */
async function setUpMachine(context) {
  const osRoot = [process.env.TENDRIL_SANDBOX_ROOT, resolve(process.cwd(), '../chronolog-os'), resolve(homedir(), 'chronolog-os')]
    .filter(Boolean).find(d => existsSync(join(d, 'packages/vm/src/machines.mjs')));
  if (!osRoot) throw Object.assign(Error('The commons boots its Linux image from chronolog-os: set TENDRIL_SANDBOX_ROOT to a chronolog-os checkout.'), { code: 'commons_needs_chronolog_os' });
  const { createMachine, linuxBootBundle, machineTopic } = await import(pathToFileURL(join(osRoot, 'packages/vm/src/machines.mjs')).href);
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;
    if (app.session.authority?.latest().registers.bindings?.has(machineTopic(COMMONS_MACHINE))) return;
    // /shared exists from the start, so everyone can cd there
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null))) {
      await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
    }
    const boot = linuxBootBundle({ linuxDir: join(osRoot, 'artifacts/linux') });
    await createMachine(app, { name: COMMONS_MACHINE, boot, domain: 'os', drive: 'vfs', claimedAccounts: true });
    await app.sync();
  } finally {
    await owner.close();
  }
}
