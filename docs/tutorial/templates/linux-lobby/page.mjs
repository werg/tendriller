import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createLiveView } from '@chronolog/peer-session/browser';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { untilLocalOpen } from '@tendriller/kit/helpers/page-element';

const $ = id => document.getElementById(id);
const STALE_MS = 3 * 60_000;
const node = (tag, props = {}, ...children) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter(c => c !== null && c !== undefined));
  return el;
};

async function deriveLobby(view) {
  return (await view.query('lobby', { query: 'state', arguments: null })) ?? { machines: [], requests: [] };
}

function machineCard(machine, { canWrite, onCopy, byName }) {
  const online = machine.online && Date.now() - machine.seenAt < STALE_MS;
  const free = Math.max(0, machine.seats - machine.used);
  const seats = node('div', { className: 'seats', title: `${machine.used} of ${machine.seats} seats taken` },
    ...Array.from({ length: machine.seats }, (_, i) => node('span', { className: `seat${i < machine.used ? ' taken' : ''}` })));
  const join = node('a', { className: 'button primary', href: machine.joinUrl, target: '_blank', rel: 'noopener', textContent: free ? 'Join' : 'Full' });
  if (!free || !online) join.setAttribute('aria-disabled', 'true');
  const open = node('a', { className: 'button', href: machine.pageUrl, target: '_blank', rel: 'noopener', textContent: 'Open' });
  const copy = node('button', { type: 'button', textContent: 'Start a copy', disabled: !canWrite, title: 'A new machine with a copy of this one\'s /mnt files' });
  copy.addEventListener('click', () => onCopy(machine));
  const source = machine.copyOf ? byName.get(machine.copyOf) : null;
  return node('article', { className: 'card' },
    node('h3', {}, node('span', { className: `dot${online ? ' on' : ''}`, title: online ? 'Running' : 'Not seen lately' }), node('span', { textContent: machine.title })),
    seats,
    node('div', { className: 'meta', textContent: `${free} of ${machine.seats} seats free${source ? ` · copy of ${source.title}` : ''}` }),
    node('div', { className: 'actions' }, join, open, copy));
}

async function boot() {
  const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
  await untilLocalOpen();
  const name = configuration.params?.title || 'Linux Lobby';
  const maxSeats = Number.isInteger(Number(configuration.params?.maxSeats)) ? Number(configuration.params.maxSeats) : 6;
  $('title').textContent = name;
  document.title = name;
  for (let n = 1; n <= maxSeats; n++) $('start-seats').append(node('option', { value: String(n), textContent: String(n), selected: n === Math.min(4, maxSeats) }));

  const attachment = await openBrowserOwner({
    workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId),
    applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
    onRetry: ({ delayMs }) => { $('status').textContent = `Can't reach the server. Trying again in ${Math.ceil(delayMs / 1000)} s.`; },
  });
  const session = attachment.session;
  // Members write; on an open lobby a signed-in visitor writes too, as a guest, without joining.
  let member = Boolean(session.status?.canAuthor), guest = false, lobby = { machines: [], requests: [] };
  const writable = () => member || guest;
  const signIn = configuration.serviceOrigin && configuration.pageId
    ? new URL(`/auth/page?tendril=${encodeURIComponent(configuration.pageId)}&bare=1`, configuration.serviceOrigin).href : null;
  const showStatus = () => {
    if (writable()) return void ($('status').textContent = 'Start a machine, or join one with a free seat.');
    $('status').replaceChildren(signIn ? node('a', { id: 'sign-in', href: signIn, textContent: 'Sign in' }) : 'Sign in', ' to start a machine or join one.');
  };
  const request = async input => {
    $('status').textContent = 'Asking the lobby for a machine…';
    try {
      await session.command('requestMachine', input, { operationId: `request-${crypto.randomUUID()}` });
      $('status').textContent = 'Requested: it appears below once its host has started it.';
    } catch (error) {
      $('status').textContent = error?.code === 'too_many_pending' ? 'You already have two machines starting.' : `Could not ask for a machine: ${error?.message ?? error}`;
      if (signIn && /sign|account|guest/i.test(String(error?.code ?? error?.message))) $('status').append(' ', node('a', { href: signIn, textContent: 'Sign in' }));
    }
  };
  const render = () => {
    const byName = new Map(lobby.machines.map(m => [m.slug, m]));
    const cards = lobby.machines.map(m => machineCard(m, {
      canWrite: writable(), byName,
      onCopy: source => void request({ title: `${source.title} (copy)`.slice(0, 60), seats: source.seats, copyOf: source.slug }),
    }));
    $('machines').replaceChildren(...(cards.length ? cards : [node('p', { className: 'empty', textContent: 'No machines yet. Start the first one.' })]));
    const recent = lobby.requests.filter(r => r.status !== 'failed' || Date.now() - (r.failedAt ?? r.at) < 10 * 60_000);
    $('requests').replaceChildren(...recent.map(r => node('li', {
      className: r.status === 'failed' ? 'failed' : '',
      textContent: r.status === 'failed' ? `${r.title}: could not start (${r.reason})` : `${r.title}: starting${r.copyOf ? ' a copy' : ''}…`,
    })));
    $('requests-box').hidden = !recent.length;
    $('start-button').disabled = !writable();
  };
  session.onStatus(status => { member = Boolean(status.canAuthor); showStatus(); render(); });
  session.extensions?.call?.('name.state', [])?.then(state => {
    // An open lobby takes guest writes (the log still refuses a visitor its access level does not admit)
    guest = state?.mode === 'guest' || Boolean(state?.guestWrites);
    showStatus();
    render();
  }).catch(() => {});
  showStatus();
  const live = createLiveView(session, deriveLobby, { onError: error => { $('status').textContent = `Lobby not current: ${error.message}`; } });
  live.subscribe(snapshot => { if (snapshot?.value) { lobby = snapshot.value; render(); } });
  $('start').addEventListener('submit', event => {
    event.preventDefault();
    const title = $('start-title').value.trim();
    if (!title) return;
    void request({ title, seats: Number($('start-seats').value) });
    $('start-title').value = '';
  });
  setInterval(render, 30_000); // seat and online marks age without new facts
  render();
}

void boot().catch(error => { $('status').textContent = `Failed to open the lobby: ${error?.message ?? error}`; });
