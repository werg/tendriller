import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export { definition, imports, topics };

const POLL_MS = 3_000;
const MACHINE_DOMAIN = 'os';
// The machine everyone shares (a name no home can take)
const COMMONS_MACHINE = 'commons';

/**
 * The commons agent: the page's always-on device. It runs every machine command it folds and
 * attests the result (`derive: 'attest'`), so the tabs, which run no machine, take it from there.
 *
 * With chronolog-os next to it (`TENDRIL_SANDBOX_ROOT`, `../chronolog-os` or `~/chronolog-os`) it
 * also starts the machines: `vm/commons`, which everyone shares, and `vm/<name>` for each home
 * that asked for one of its own, in the drive's domain, from one headless Linux image it boots
 * once. A command runs as its signer's own Linux account, and the files it writes land on the
 * shared drive under the home rule (`/mnt` is the drive).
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
  let stopped = false, working = false, sharedMade = false;
  const tick = async () => {
    if (stopped || working || !app.isAdministrator()) return;
    working = true;
    try {
      // /shared exists from the start, so everyone can cd there
      if (!sharedMade) {
        const there = await app.query('vfs', { query: 'stat', arguments: { path: '/shared' } }).catch(() => null);
        if (!there) await (await app.write('vfs', 'mkdir', { command: 'mkdir', arguments: { path: '/shared' } })).materialized();
        sharedMade = true;
      }
      // The commons machine everyone shares, and a machine of their own for each home that asked
      const homes = (await app.query('vfs', { query: 'homes', arguments: {} })) ?? [];
      const wanted = [COMMONS_MACHINE, ...homes.filter(h => h.machine).map(h => h.name)];
      for (const name of wanted) {
        if (stopped) break;
        const topic = machineTopic(name);
        if (bound(topic) || (failed.get(name) ?? 0) > Date.now()) continue;
        try {
          const checkpointRoot = await bootImage();
          await createMachine(app, { name, checkpointRoot, domain: MACHINE_DOMAIN, drive: 'vfs' });
          context.report({ machines: 'created', name });
        } catch (error) {
          // Try this machine again in a minute
          failed.set(name, Date.now() + 60_000);
          context.report({ machines: 'failed', name, code: String(error?.code ?? error?.message ?? error).slice(0, 200) });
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
