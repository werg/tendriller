import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { openNativePage } from '@tendriller/kit/native-page';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import { definition, imports, topics } from './domain.mjs';
import { createOs, osTopic } from './wasm-os/src/os.mjs';

const COMMONS_MACHINE = 'commons';
const COMMONS_SOURCE = 'source/commons';
const TENDRIL_BUILD_WASM_PATH = resolve(import.meta.dirname, 'wasm-os/artifacts/tendril-build.wasm');

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpMachine(context);
  return { ...prepared, ...data };
}

/**
 * The commons runtime, set up once with the page:
 * - Default (`TENDRIL_COMMONS_RUNTIME !== 'linux'`): binds the bundled standalone svelte
 *   Wasm-native `os/commons` reducer (`wasi-proc-v3`, `chronolog-shell.wasm`, zero boot,
 *   zero sibling checkout required, demand-paged `/mnt`, CAS-native `git`, hot `/pkg/<name>`).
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
    // /shared exists from the start, so everyone can cd there
    if (!(await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null))) {
      await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
    }
    if (!useLinux) {
      const topic = osTopic(COMMONS_MACHINE);
      const bound = app.session.authority?.latest().registers.bindings?.has(topic);
      if (!bound) {
        await createOs(app, { name: COMMONS_MACHINE, domain: 'os', drive: 'vfs', claimedAccounts: true });
      }
      // Pre-install `/pkg/tendril-build` (Oxc Wasm) and `/pkg/tendriller-sdk` (shared `/_tendril/sdk/*`
      // importmap) so any user or agent in Commons can compile and publish pages right from the browser!
      if (existsSync(TENDRIL_BUILD_WASM_PATH)) {
        await installSandboxBuilder(app, {
          topic,
          domain: 'os',
          wasmBytes: new Uint8Array(readFileSync(TENDRIL_BUILD_WASM_PATH)),
        });
        const osState = await app.query(topic, null).catch(() => null);
        if (!osState?.packages?.['tendriller-sdk']) {
          await installTendrillerSdkPackage(app, { topic, domain: 'os', baseUrl: '/_tendril/sdk' });
        }
      }
      // Leave approved descriptors to the owner. Reopening Commons must never
      // replace an existing process binding or its permissions.
      if (!app.session.authority?.latest().registers.bindings?.has('procs')) {
        const imports = await seedStandardModules(app.cas);
        const binding = await app.session.bindTopic({
          domain: 'os', topic: 'procs', module: imports['chronolog/proc-tree'], imports,
        });
        if (!binding.ok) throw Error('COMMONS_PROC_BIND_REFUSED:' + binding.code);
      }
      // Unlock 3 (Self-Hosting Pages): bind a CAS-native Git source repo (`source/commons`) in
      // domain `os` so users & agents can `git init/commit/push` directly from the browser shell.
      if (!app.session.authority?.latest().registers.bindings?.has(COMMONS_SOURCE)) {
        const std = await seedStandardModules(app.cas);
        const boundSource = await app.session.bindTopic({
          domain: 'os',
          topic: COMMONS_SOURCE,
          module: std['chronolog/source'],
          exportName: 'sourceRepo',
          imports: std,
          config: { allowPublicPush: true },
        });
        if (!boundSource.ok) throw new Error(`COMMONS_SOURCE_BIND_REFUSED:${boundSource.code ?? 'refused'}`);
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
