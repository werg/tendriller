import { connectPage } from '@tendriller/kit/page';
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
  page.session.onChange?.(() => void render());
  await render();
}

void boot().catch(err => {
  const el = $('console');
  if (el) el.textContent = `Failed to connect page: ${err?.message ?? err}`;
});
