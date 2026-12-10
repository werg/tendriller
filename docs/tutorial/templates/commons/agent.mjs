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
 * once. The commons machine keeps the Linux users (one per person, taken with their home, which
 * is `/home/<user>` on the drive); every other machine has the same users (`accountsFrom`), and only
 * its owner runs there. A command runs as its signer's own user, and the files it writes land on
 * the shared drive under the home rule (`/mnt` is the drive).
 *
 * The booted image keeps running as the live machine: live shells, through the page's tunnel,
 * for people with a home (made members so the tunnel reaches them), as the same users.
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
  let createMachine, machineTopic, rt, USERS_SCRIPT;
  try {
    [{ createMachine, machineTopic }, rt, { USERS_SCRIPT }] = await Promise.all([
      load('packages/vm/src/machines.mjs'), load('packages/sandbox/src/index.mjs'), load('packages/vm/src/machine-host/run.mjs')]);
  } catch (error) {
    // The page works without machines: say why there are none
    context.report({ machines: 'off', reason: String(error?.message ?? error).slice(0, 300) });
    return owner;
  }

  // One image for every machine: Linux booted once, headless (a checkpoint with no framebuffer).
  // The booted machine keeps running as the commons' live machine: people's live shells.
  // The homes on the drive that are their users' (user name -> uid), as the live machine shows them
  let image = null, live = null, shells = null, shellTunnel = null, homes = new Map();
  const bootImage = () => (image ??= (async () => {
    const vm = new rt.TendrilMachine({ id: 'commons-image', app, vfsTopic: 'vfs', display: false, driveHomes: () => homes });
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

  // A login shell keeps its caches in /tmp (each user's own), not in its home on the drive, which
  // is the log: as the machines' commands do
  const CACHES_SCRIPT = `cat > /etc/profile.d/chronolog-caches.sh <<'EOF'
c=/tmp/.cache-$(id -un)
export XDG_CACHE_HOME=$c PIP_CACHE_DIR=$c/pip npm_config_cache=$c/npm YARN_CACHE_FOLDER=$c/yarn GOCACHE=$c/go GOMODCACHE=$c/gomod
EOF`;
  let cachesSet = null;

  // The Linux users, as the commons machine keeps them: principal -> { user, uid }
  const users = async () => {
    const accounts = (await app.query(machineTopic(COMMONS_MACHINE), null).catch(() => null))?.accounts ?? {};
    homes = new Map(Object.values(accounts).map(a => [a.user, a.uid]));
    return accounts;
  };
  // Who a tunnel's device is: its member's account (else its key), and that person's user on the
  // commons machine. A device this agent has not seen join yet is looked for again after a sync;
  // someone with no user gets no shell.
  const userOf = async actor => {
    const find = async () => {
      const member = (await app.members()).find(m => m.principalHex === actor);
      if (!member) return null;
      return (await users())[rt.guestPrincipal(member.accountId ?? actor)]?.user ?? null;
    };
    return (await find()) ?? (await app.sync().catch(() => {}), await find());
  };
  // The live machine gets exactly the commons machine's users, as a run does, and /home is the
  // drive's: a live shell is the same user, with the same home, as that person's commands
  const liveLogin = async ({ actor }) => {
    const user = actor ? await userOf(actor) : null;
    if (!user) throw new Error('NO_SHELL_ACCOUNT');
    // The login's user, then everyone (`users <me> <user:uid:principal>...`): a live machine has no
    // lookups on demand, so its /etc/passwd holds every user
    const entries = Object.entries(await users()).map(([principal, a]) => `${a.user}:${a.uid}:${principal}`);
    const made = await live.exec({ argv: ['/bin/sh', '-c', USERS_SCRIPT, 'users', user, ...entries], timeoutMs: 60_000 });
    if (made.exitCode !== 0) throw new Error(`USERS_FAILED:${made.stderr || made.exitCode}`);
    await (cachesSet ??= live.exec({ argv: ['/bin/sh', '-c', CACHES_SCRIPT], timeoutMs: 30_000 }).catch(error => { cachesSet = null; throw error; }));
    return { user, label: user };
  };

  // Live shells on the live machine, through the page's E2EE tunnel 'shell': the tunnel names each
  // viewer to this server, which gives them a login shell as their own Linux account
  const serveShells = async () => {
    const { serveLocalTunnel } = await import('@tendriller/core/tunnel');
    shells = await rt.serveTerminalsOverHttp({
      machine: live,
      guestUser: liveLogin,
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
      // The image boots whether or not a machine is still to bind: the live machine, and its
      // shells, come from it (after a restart, every machine is bound already)
      if (!live && (failed.get('image') ?? 0) <= Date.now()) {
        await bootImage().catch(error => {
          failed.set('image', Date.now() + 60_000);
          context.report({ machines: 'image_failed', code: String(error?.message ?? error).slice(0, 200) });
        });
      }
      const claimed = (await app.query('vfs', { query: 'homes', arguments: {} })) ?? [];
      await users();
      // Everyone with a home writes as a member: live signals and the live shell's tunnel carry only
      // members, where a visitor writing as a guest has no role. Their home stays theirs, since the
      // drive knows people by account.
      const roles = app.session.authority?.latest().registers.accountRoles ?? new Map();
      const promote = [...new Set(claimed.map(h => h.account).filter(account => account && !STRONGER.has(roles.get(account))))];
      if (promote.length && Date.now() >= promoteAfter) {
        const res = await app.session.submitAuthority(promote.map(accountId => ({ relation: 'account_role', accountId, role: 'writer' })));
        if (!res.ok) promoteAfter = Date.now() + 60_000;
        context.report(res.ok ? { machines: 'members', accounts: promote.length } : { machines: 'members_refused', code: res.code });
      }
      // The commons machine everyone shares, and a machine of their own for each home that asked
      // (its users are the commons machine's, and only its owner writes to it)
      const wanted = [
        { name: COMMONS_MACHINE, claimedAccounts: true },
        ...claimed.filter(h => h.machine && (h.account || h.key)).map(h => ({
          name: h.name, owners: [h.account ? { account: h.account } : { key: h.key }], accountsFrom: machineTopic(COMMONS_MACHINE) })),
      ];
      for (const { name, ...options } of wanted) {
        if (stopped) break;
        const topic = machineTopic(name);
        if (bound(topic) || (failed.get(name) ?? 0) > Date.now()) continue;
        try {
          const checkpointRoot = await bootImage();
          await createMachine(app, { name, checkpointRoot, domain: MACHINE_DOMAIN, drive: 'vfs', ...options });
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
