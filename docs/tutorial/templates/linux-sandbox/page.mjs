import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { mountTunnelPreview, watchTunnels } from '@tendriller/kit/helpers/tunnel';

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

/** The page's state from one coherent snapshot of its topics. */
async function deriveSandboxView(view) {
  const state = (await view.query('sandbox', { query: 'state', arguments: null })) ?? {};
  let entries = [];
  try { entries = (await view.query('vfs', { query: 'readdir', arguments: { path: '/' } })) ?? []; } catch {}
  return { state, entries };
}

function render({ state, entries }, name) {
  $('image').textContent = state.image ?? 'alpine:3.21';
  $('mode').textContent = state.mode ?? 'lockstep-compute';
  $('driver').textContent = state.driver ? `driver: ${String(state.driver).slice(0, 12)}…` : 'driver: open';
  const cps = Array.isArray(state.checkpoints) ? state.checkpoints : [];
  fillList($('checkpoints'), cps.slice(-8).reverse().map(c => [c.label || 'checkpoint', `${c.checkpointRoot.slice(0, 10)}…`]), 'No checkpoints yet');
  fillList($('files'), entries.map(e => [`${e.kind === 'dir' ? '📁' : '📄'} ${e.path}`, `${e.size ?? 0} B`]), '/mnt is empty');
  $('console').textContent = [
    `${name} is ready`,
    `Files in /mnt: ${entries.length}  |  Checkpoints: ${cps.length}`,
    `Latest checkpoint: ${state.latestCheckpointRoot ?? 'none'}`,
  ].join('\n');
}

async function boot() {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await untilLocalOpen();
  const name = configuration.params?.title || 'Linux Sandbox';
  $('title').textContent = name;
  document.title = name;
  $('ssh-cmd').textContent = `tendril ssh ${configuration.pageId ?? '<slug>'}`;
  $('ssh-ephem').textContent = `tendril ssh ${configuration.pageId ?? '<slug>'} --ephemeral`;
  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId),
    applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('console').textContent = `Can't reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s.`; },
  });
  const session = attachment.session;
  const live = createLiveView(session, deriveSandboxView, {
    onError: error => { $('console').textContent = `View not current: ${error.message}`; },
  });
  live.subscribe(snapshot => { if (snapshot?.value) render(snapshot.value, name); });
  $('takeover').addEventListener('click', () => void session.command('setDriver', { mode: 'lockstep-compute' }, { operationId: `driver-${crypto.randomUUID()}` }));
  $('refresh').addEventListener('click', () => void live.refresh?.());
  mountDesktop(session);
  mountJoin(session);
}

/**
 * An invite link (a seat on this machine) carries its secret in the fragment: present it to the
 * page log once asked to, then drop it from the address bar. A machine's public link admits as many
 * people as it has seats; past that the log refuses it.
 */
function mountJoin(session) {
  const fragment = location.hash.slice(1);
  if (!/^invite=[0-9a-f]{64}$/u.test(fragment) || !session.extensions?.call) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  // A member already holds a seat: the banner is for someone the log does not name yet
  let asked = false;
  const show = status => { if (!asked) $('join').hidden = Boolean(status?.canAuthor); };
  show(session.status);
  session.onStatus(show);
  $('join-button').addEventListener('click', async () => {
    asked = true;
    $('join-button').disabled = true;
    $('join-text').textContent = 'Taking your seat…';
    try {
      await session.extensions.call('admission.redeem', [fragment]);
      $('join-text').textContent = 'You are in: open your desktop below, or connect with SSH.';
      $('join-button').hidden = true;
    } catch (error) {
      const full = /exhausted|redeemed/i.test(String(error?.code ?? error?.message));
      $('join-text').textContent = full ? 'This machine is full: every seat is taken. Pick another one in the lobby.' : `Could not join: ${error?.message ?? error}`;
    }
  });
}

void boot().catch(err => {
  const el = $('console');
  if (el) el.textContent = `Failed to open the page: ${err?.message ?? err}`;
});
