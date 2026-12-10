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
const STRONGER = new Set(['owner', 'admin', 'writer']);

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
  let createMachine, machineTopic, rt;
  try {
    [{ createMachine, machineTopic }, rt] = await Promise.all([load('packages/vm/src/machines.mjs'), load('packages/sandbox/src/index.mjs')]);
  } catch (error) {
    // The page works without machines: say why there are none
    context.report({ machines: 'off', reason: String(error?.message ?? error).slice(0, 300) });
    return owner;
  }

  // One image for every machine: Linux booted once, headless (a checkpoint with no framebuffer).
  // The booted machine keeps running as the commons' live machine: people's live shells.
  let image = null, live = null, shells = null, shellTunnel = null;
  const bootImage = () => (image ??= (async () => {
    const vm = new rt.TendrilMachine({ id: 'commons-image', app, vfsTopic: 'vfs', display: false });
    try {
      await vm.start({ captureGolden: true });
      const { checkpointRoot } = await vm.checkpoint({ label: 'commons-image' });
      context.report({ machines: 'image', checkpointRoot });
      live = vm;
      void serveShells().catch(error => context.report({ machines: 'shells_failed', code: String(error?.message ?? error).slice(0, 200) }));
      return checkpointRoot;
    } catch (error) {
      await vm.close().catch(() => {});
      throw error;
    }
  })().catch(error => { image = null; throw error; }));

  // Who a tunnel's device is: its member's account (all of a person's devices are one Linux user)
  // and their home's name as the Linux login. A device this agent has not seen join yet is looked
  // for again after a sync; someone with no home gets no shell.
  const personOf = async actor => {
    const find = async () => {
      const member = (await app.members()).find(m => m.principalHex === actor);
      const account = member?.accountId ?? null;
      const homes = account ? (await app.query('vfs', { query: 'homes', arguments: {} })) ?? [] : [];
      const home = homes.find(h => h.owner === `account:${account}`);
      return account && home ? { accountId: account, displayName: home.name } : null;
    };
    const found = (await find()) ?? (await app.sync().catch(() => {}), await find());
    if (!found) throw new Error('NO_HOME');
    return found;
  };

  // Live shells on the live machine, through the page's E2EE tunnel 'shell': the tunnel names each
  // viewer to this server, which gives them a login shell as their own Linux account
  const serveShells = async () => {
    const { serveLocalTunnel } = await import('@tendriller/core/tunnel');
    shells = await rt.serveTerminalsOverHttp({
      machine: live,
      guestUser: rt.participantGuestUser({ machine: live, describe: personOf }),
      onSession: ({ user }) => context.report({ machines: 'shell', user }),
    });
    shellTunnel = serveLocalTunnel(owner.session, { tunnelId: 'shell', port: shells.port, title: 'Live shell', authorHeader: 'x-tendril-author', signal: context.signal });
    context.report({ machines: 'shells_ready', tunnel: 'shell' });
  };

  const bound = topic => app.session.authority?.latest().registers.bindings?.has(topic) ?? false;
  const failed = new Map();
  let stopped = false, working = false, sharedMade = false, promoteAfter = 0;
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
      const homes = (await app.query('vfs', { query: 'homes', arguments: {} })) ?? [];
      // Everyone with a home writes as a member: live signals and the live shell's tunnel carry only
      // members, where a visitor writing as a guest has no role. Their home stays theirs, since the
      // drive knows people by account.
      const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
      const promote = homes.map(h => /^account:(.+)$/u.exec(h.owner)?.[1]).filter(account => account && !STRONGER.has(roles.get(account)));
      if (promote.length && Date.now() >= promoteAfter) {
        const res = await app.session.submitAuthority(promote.map(accountId => ({ relation: 'account_role', accountId, role: 'writer' })));
        if (!res.ok) promoteAfter = Date.now() + 60_000;
        context.report(res.ok ? { machines: 'members', accounts: promote.length } : { machines: 'members_refused', code: res.code });
      }
      // The commons machine everyone shares, and a machine of their own for each home that asked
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
  return {
    ...owner,
    close: async () => {
      stopped = true;
      clearInterval(timer);
      try { await shellTunnel?.close(); } catch {}
      try { await shells?.close(); } catch {}
      try { await live?.close(); } catch {}
      await owner.close();
    },
  };
}
