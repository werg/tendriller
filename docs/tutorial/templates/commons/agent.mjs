import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export { definition, imports, topics };

const POLL_MS = 3_000;
const MACHINE_DOMAIN = 'os';

/**
 * The commons agent: the page's always-on device. It runs every machine command it folds and
 * attests the result (`derive: 'attest'`), so the tabs, which run no machine, take it from there.
 *
 * With chronolog-os next to it (`TENDRIL_SANDBOX_ROOT`, `../chronolog-os` or `~/chronolog-os`) it
 * also gives each home a machine: `vm/<name>` in the drive's domain, started from one headless
 * Linux image it boots once. Its owner runs commands there as their own Linux account, and the
 * files the command writes land on the shared drive under the home rule (`/mnt` is the drive).
 */
export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'attest' });
  const osRoot = [process.env.TENDRIL_SANDBOX_ROOT, resolve(process.cwd(), '../chronolog-os'), resolve(homedir(), 'chronolog-os')]
    .filter(Boolean).find(d => existsSync(join(d, 'packages/vm/src/machines.mjs')));
  if (!osRoot) {
    context.report({ machines: 'off', reason: 'chronolog-os not found (set TENDRIL_SANDBOX_ROOT)' });
    return owner;
  }
  const app = owner.app;
  const load = path => import(pathToFileURL(join(osRoot, path)).href);
  let createMachine, machineTopic, TendrilMachine;
  try {
    [{ createMachine, machineTopic }, { TendrilMachine }] = await Promise.all([load('packages/vm/src/machines.mjs'), load('packages/sandbox/src/machine.mjs')]);
  } catch (error) {
    // The page works without machines: say why there are none
    context.report({ machines: 'off', reason: String(error?.message ?? error).slice(0, 300) });
    return owner;
  }

  // One image for every home: Linux booted once, headless (a checkpoint with no framebuffer)
  let image = null;
  const bootImage = () => (image ??= (async () => {
    const vm = new TendrilMachine({ id: 'commons-image', app, vfsTopic: 'vfs', display: false });
    try {
      await vm.start({ captureGolden: true });
      const { checkpointRoot } = await vm.checkpoint({ label: 'commons-image' });
      context.report({ machines: 'image', checkpointRoot });
      return checkpointRoot;
    } finally { await vm.close().catch(() => {}); }
  })().catch(error => { image = null; throw error; }));

  const bound = topic => app.session.authority?.latest().registers.bindings?.has(topic) ?? false;
  const failed = new Map();
  let stopped = false, working = false;
  const tick = async () => {
    if (stopped || working || !app.isAdministrator()) return;
    working = true;
    try {
      const homes = (await app.query('vfs', { query: 'homes', arguments: {} })) ?? [];
      for (const home of homes) {
        if (stopped) break;
        const topic = machineTopic(home.name);
        if (bound(topic) || (failed.get(home.name) ?? 0) > Date.now()) continue;
        try {
          const checkpointRoot = await bootImage();
          await createMachine(app, { name: home.name, checkpointRoot, domain: MACHINE_DOMAIN, drive: 'vfs' });
          context.report({ machines: 'created', name: home.name });
        } catch (error) {
          // Try this home again in a minute
          failed.set(home.name, Date.now() + 60_000);
          context.report({ machines: 'failed', name: home.name, code: String(error?.code ?? error?.message ?? error).slice(0, 200) });
        }
      }
    } catch (error) {
      context.report({ machines: 'poll_failed', code: String(error?.code ?? error?.message ?? error).slice(0, 200) });
    } finally { working = false; }
  };
  const timer = setInterval(() => void tick(), POLL_MS);
  void tick();
  context.signal?.addEventListener('abort', () => { stopped = true; clearInterval(timer); }, { once: true });
  context.report({ machines: 'on', root: osRoot });
  return owner;
}
