import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export { definition, imports, topics };

/**
 * Opens the real synced `linux-sandbox` Tendril page and optionally registers a remote
 * PQ-encrypted ephemeral SSH listener (`sandbox/ssh/<slug>`) when `TENDRIL_SANDBOX_AUTO_HOST=1`
 * (guest architecture from `TENDRIL_SANDBOX_ARCH`: riscv64, the default, or arm64).
 */
export async function openPage(context) {
  const owner = await openNativePage(context, { definition, imports, topics });
  let remoteSandboxCleanup = null;

  if (process.env.TENDRIL_SANDBOX_AUTO_HOST === '1') {
    try {
      const { existsSync } = await import('node:fs');
      const { homedir } = await import('node:os');
      const { join, resolve } = await import('node:path');
      const { pathToFileURL } = await import('node:url');
      const candidates = [
        process.env.TENDRIL_SANDBOX_ROOT,
        resolve(process.cwd(), '../chronolog-os'),
        resolve(homedir(), 'chronolog-os'),
      ].filter(Boolean);
      const osRoot = candidates.find(d => existsSync(join(d, 'packages/sandbox/src/index.mjs')));
      if (osRoot && owner.app?.signals?.available) {
        const rt = await import(pathToFileURL(join(osRoot, 'packages/sandbox/src/index.mjs')).href);
        const vm = new rt.TendrilMachine({ id: context.page.slug, app: owner.app, vfsTopic: 'vfs', arch: process.env.TENDRIL_SANDBOX_ARCH || 'riscv64' });
        await vm.start({ captureGolden: true });
        const ssh = new rt.TendrilSshServer({ machine: vm, app: owner.app, vfsTopic: 'vfs', allowNoAuth: false });
        const channel = rt.createLogSignalsSshChannel({
          app: owner.app,
          topic: `sandbox/ssh/${context.page.slug}`,
          signal: context.signal,
        });
        const bridge = rt.attachSshServerToEphemeralChannel({
          sshServer: ssh,
          channel,
          authorizeAuthor: async authorId => {
            if (!authorId) return false;
            if (typeof owner.app.can === 'function') {
              return Boolean(await owner.app.can('writer', authorId)) || Boolean(await owner.app.can('administrator', authorId));
            }
            return false;
          },
        });
        context.report({ sandbox: 'ephemeral_ssh_ready', topic: `sandbox/ssh/${context.page.slug}` });
        remoteSandboxCleanup = async () => {
          try { bridge.close(); } catch {}
          try { channel.close(); } catch {}
          try { await ssh.close(); } catch {}
          try { await vm.close(); } catch {}
        };
      }
    } catch (err) {
      context.report({ sandbox: 'ephemeral_ssh_skipped', reason: err?.message ?? String(err) });
    }
  }

  return {
    ...owner,
    close: async () => {
      if (remoteSandboxCleanup) await remoteSandboxCleanup();
      await owner.close();
    },
  };
}
