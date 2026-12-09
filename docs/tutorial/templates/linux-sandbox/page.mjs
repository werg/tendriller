import { connectPage } from '@tendriller/kit/page';
import { mountTunnelPreview, watchTunnels } from '@tendriller/kit/helpers/tunnel';
import { definition } from './domain.mjs';

const $ = id => document.getElementById(id);

/** Fill a list with text-only rows: labels and paths are written by other writers (and the guest). */
function fillList(list, rows, empty) {
  list.replaceChildren(...(rows.length ? rows : [[empty]]).map(cells => {
    const li = document.createElement('li');
    li.append(...cells.map(text => Object.assign(document.createElement('span'), { textContent: text })));
    return li;
  }));
}

/**
 * The Desktop panel. The machine's host serves desktops through the E2EE tunnel `desktop` while it
 * runs with desktops on; the tunnel names each viewer to the host, which shows them their own
 * account's X session. Opening one starts that session, so it waits for the button.
 */
function mountDesktop(session) {
  if (!session.signals?.subscribe) return;
  let tunnels = [], preview = null;
  const button = $('desktop-open'), note = $('desktop-note');
  const sync = () => {
    button.disabled = !tunnels.length && !preview;
    if (!tunnels.length && !preview) note.textContent = 'Desktops are off: the machine host serves them while it runs with TENDRIL_SANDBOX_DESKTOP=1.';
    else note.textContent = 'Your own X desktop on this machine, as your own account. Nobody else sees it.';
    preview?.update({ tunnels });
  };
  watchTunnels(session, { tunnelId: 'desktop', onChange: next => { tunnels = next; sync(); } });
  button.addEventListener('click', () => {
    if (preview) {
      preview.unmount();
      preview = null;
      button.textContent = 'Open my desktop';
    } else {
      preview = mountTunnelPreview($('desktop-host'), session, {
        tunnels,
        emptyCommand: 'TENDRIL_SANDBOX_AUTO_HOST=1 TENDRIL_SANDBOX_DESKTOP=1 tendril agent run',
      });
      button.textContent = 'Close my desktop';
    }
    sync();
  });
  sync();
}

async function boot() {
  const page = await connectPage({ definition });
  const slug = page.slug ?? 'sandbox';
  $('title').textContent = page.name || 'Linux Sandbox';
  $('ssh-cmd').textContent = `tendril ssh ${slug}`;
  $('ssh-ephem').textContent = `tendril ssh ${slug} --ephemeral`;

  const render = async () => {
    const view = await page.session.readView();
    try {
      const state = await view.query('sandbox', { query: 'state', arguments: null });
      $('image').textContent = state?.image ?? 'alpine:3.21';
      $('mode').textContent = state?.mode ?? 'lockstep-compute';
      $('driver').textContent = state?.driver ? `driver: ${String(state.driver).slice(0, 12)}…` : 'driver: open';

      const cps = Array.isArray(state?.checkpoints) ? state.checkpoints : [];
      fillList($('checkpoints'), cps.slice(-8).reverse().map(c => [c.label || 'checkpoint', `${c.checkpointRoot.slice(0, 10)}…`]), 'No checkpoints yet');

      let entries = [];
      try {
        entries = (await view.query('vfs', { query: 'readdir', arguments: { path: '/' } })) ?? [];
      } catch {}
      fillList($('files'), entries.map(e => [`${e.kind === 'dir' ? '📁' : '📄'} ${e.path}`, `${e.size ?? 0} B`]), '/mnt is empty');

      $('console').textContent = [
        `Chronolog Linux Sandbox ready (${slug})`,
        `Prolly VFS entries: ${entries.length}  |  Checkpoints: ${cps.length}`,
        `Latest root: ${state?.latestCheckpointRoot ?? 'none'}`,
        ``,
        `Run 'tendril ssh ${slug}' to open an interactive Alpine 3.21 shell synced with this page.`,
      ].join('\n');
    } finally {
      view.release?.();
    }
  };

  $('takeover').addEventListener('click', async () => {
    await page.session.command('setDriver', { mode: 'lockstep-compute' });
    await render();
  });
  $('refresh').addEventListener('click', () => void render());
  mountDesktop(page.session);
  page.session.onChange?.(() => void render());
  await render();
}

void boot().catch(err => {
  const el = $('console');
  if (el) el.textContent = `Failed to connect page: ${err?.message ?? err}`;
});
