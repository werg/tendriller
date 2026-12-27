// "Together" on the Desktop: what a visitor sees of the other people and of the network.
//
// - Alone: an invitation to open the page on a phone or in another browser, with its QR code
//   and link (invite.mjs), and the guided tour (tour.mjs). It goes away when someone joins
//   ("Brave Fox 10 joined") and does not come back in this tab once dismissed.
// - Presence in windows: pointers, typing and title-bar avatars (presence-ui.mjs).
// - The connection row in the session popover (`netHost`): direct links, the host, waiting changes,
//   a pause of the host connection, and "Synced 3 changes" when waiting changes went out (kit
//   helpers/network-status.mjs says what each state means, from what the session reports). The
//   session chip shows only a warning dot, and only while the connection is degraded (`onNetwork`).
//
// Two tabs of one browser profile are one device to the page: they share its key, so neither
// lists the other as a person and live cursors do not pass between them (Chronolog never relays a
// device's own signals back to it). The invitation says "another browser or a private window"
// for that reason.
import { badge, button, joinNotice, toast } from './desktop-design.mjs';
import { showInvite } from './invite.mjs';
import { mountWindowPresence, renderWindowAvatars } from './presence-ui.mjs';
import './games-tour.mjs';
import { startTour, waitForState } from './tour.mjs';
import { canPauseNetwork, createSyncTally, networkSummary, pauseNetwork } from '@tendriller/kit/helpers/network-status';
import { createOfflineGrace } from './offline-grace.mjs';

// White initials and labels sit on the person's colour darkened to 62%: at least 4.5:1 for every hue
// presenceColor gives (hsl(h 68% 42%)), in both themes. The cursor arrow keeps the bright colour.
const STYLE = `
.live-layer{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:5}
.live-cursor{position:absolute;left:0;top:0;display:flex;align-items:flex-start;gap:2px;transition:transform var(--os-motion-fast,90ms) linear;will-change:transform}
.live-cursor.still{transition:none}
.live-cursor svg{width:16px;height:16px;fill:var(--who);stroke:var(--os-surface,#fff);stroke-width:1.2;margin:-1px 0 0 -1px}
.live-cursor span{font:600 var(--os-text-xs,11px)/1.2 var(--os-font-sans,system-ui);color:#fff;background:color-mix(in srgb,var(--who) 62%,#000);border-radius:var(--os-r-pill,99px);padding:1px 6px;margin-top:12px;white-space:nowrap;max-width:14em;overflow:hidden;text-overflow:ellipsis}
.live-typing{position:absolute;left:var(--os-space-2,8px);bottom:var(--os-space-2,8px);z-index:6;display:grid;gap:2px;pointer-events:none;max-width:calc(100% - 16px)}
.live-typing>div{font:var(--os-text-xs,11px)/1.35 var(--os-font-mono,ui-monospace);color:var(--os-ink);background:var(--os-glass-strong,var(--os-surface));border-left:3px solid var(--who);border-radius:var(--os-r-xs,4px);padding:2px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wm-viewers{display:inline-flex;gap:0;align-items:center}
.live-avatar{display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;background:color-mix(in srgb,var(--who,var(--os-muted)) 62%,#000);color:#fff;font:700 9px/1 var(--os-font-sans,system-ui);border:2px solid var(--os-surface);margin-left:-5px}
.live-avatar:first-child{margin-left:0}
.live-avatar.focused{box-shadow:0 0 0 2px var(--os-focus)}
.live-avatar.more{background:var(--os-surface-3,var(--os-line));color:var(--os-ink)}
.alone-card{position:fixed;right:var(--os-space-4,16px);bottom:calc(var(--os-space-6,32px) + 48px);z-index:var(--os-z-drawer,40);max-width:min(360px,calc(100vw - 32px))}
.alone-card p{margin:0 0 var(--os-space-2,8px);color:var(--os-muted);font-size:var(--os-text-sm,13px)}
.alone-card .alone-actions{display:flex;flex-wrap:wrap;gap:var(--os-space-2,8px)}
.tour-card{position:fixed;right:var(--os-space-4,16px);bottom:calc(var(--os-space-6,32px) + 48px);z-index:var(--os-z-dialog,60);width:min(360px,calc(100vw - 32px));padding:var(--os-space-4,16px)}
:root:has(#tt-bar:not([hidden])) .tour-card{bottom:calc(var(--os-space-6,32px) + 136px)}
.tour-card h3{margin:2px 0 6px;font-size:var(--os-text-lg,16px)}
.tour-card .tour-progress{color:var(--os-muted)}
.tour-card .tour-status{min-height:1.2em;margin:6px 0;color:var(--os-ok)}
.tour-card .tour-buttons{display:flex;flex-wrap:wrap;gap:var(--os-space-2,8px)}
#net-pill{cursor:pointer}
#net-pop{max-width:min(360px,calc(100vw - 24px))}
#net-pill .net-pill-name{font-weight:600}
#net-pop p{font-size:var(--os-text-sm,13px);color:var(--os-muted);margin:0 0 var(--os-space-2,8px)}
#net-pop ul{margin:0 0 var(--os-space-2,8px);padding-left:1.1em;font-size:var(--os-text-sm,13px)}
@media (max-width:520px){.alone-card,.tour-card{left:var(--os-space-3,12px);right:var(--os-space-3,12px);bottom:72px;max-width:none;width:auto}}
`;

function installStyle(doc = document) {
  if (doc.getElementById('together-style')) return;
  const style = doc.createElement('style');
  style.id = 'together-style';
  style.textContent = STYLE;
  doc.head.append(style);
}

const DISMISSED = 'chronolog-desktop.alone-dismissed';
const toneOf = (/** @type {string} */ state) => /** @type {Record<string, string>} */ ({ offline: 'warn', paused: 'warn', 'host-off': 'warn', alone: 'neutral', relay: 'info', direct: 'ok', mixed: 'shared' })[state] ?? 'neutral';

/**
 * Mount the Desktop's "together" parts. The page gives:
 *   session              the page session (presence, peers, status, network.pause/resume)
 *   tabId, shortWho      this tab's id and the visitor's display name
 *   people()             the other people online (kit presencePeople)
 *   netHost              the session popover's section the connection row and its details go into
 *   tray                 without `netHost`: the status bar element the network indicator goes into (before `before`)
 *   onNetwork(summary, degraded)  told each time the connection changes; degraded while offline,
 *                        paused, not syncing with the host or relayed through it
 *   pageUrl()            the link that opens this page (no window, no demo flag)
 *   inviteNote()         who can use that link, in plain words
 *   hostCanRead()        true on a public page, false when its data is encrypted for members, null unknown
 *   tour                 { openScene, openApp, has, runShared, state } for tour.mjs (see there)
 * Returns { changed(), attachWindow(win, parts), renderAvatars(host, viewers, id), startTour(), destroy() }.
 * Call `changed()` whenever presence or the workspace changes.
 * @param {object} options
 * @param {import('./page.mjs').DesktopSession} options.session
 * @param {string} options.tabId
 * @param {() => string} options.shortWho
 * @param {() => ReturnType<typeof import('@tendriller/kit/helpers/presence').presencePeople>} options.people
 * @param {HTMLElement | null} [options.tray]
 * @param {Node | null} [options.before]
 * @param {HTMLElement | null} [options.netHost]
 * @param {(summary: ReturnType<typeof networkSummary> | null, degraded: boolean) => unknown} [options.onNetwork]
 * @param {() => string} options.pageUrl
 * @param {() => string} options.inviteNote
 * @param {() => boolean | null} [options.hostCanRead]
 * @param {() => boolean} [options.isPrivateMode]
 * @param {Omit<import('./tour.mjs').TourContext, 'invite' | 'waitFor' | 'signal' | 'onEnd' | 'state'> & { state: () => Omit<import('./tour.mjs').TourState, 'people'> }} options.tour
 * @param {Node[]} [options.networkExtras]
 */
export function mountTogether({ session, tabId, shortWho, people, tray = null, before = null, netHost = null, onNetwork = () => {}, pageUrl, inviteNote, hostCanRead = () => null, isPrivateMode = () => false, tour, networkExtras = [] }) {
  installStyle();
  const stop = new AbortController();
  /** @type {Set<() => unknown>} */
  const listeners = new Set();
  const notify = () => { for (const fn of [...listeners]) { try { fn(); } catch { /* Its own */ } } };

  // --- Invitation ------------------------------------------------------------------------
  const invite = () => showInvite({ url: pageUrl(), title: 'this desktop', note: inviteNote(),
    caption: 'Scan with a phone camera to open this desktop there.' });

  /** @type {ReturnType<typeof startTour> | null} */
  let tourRun = null;
  /** @type {import('./tour.mjs').TourContext} */
  const tourContext = {
    ...tour,
    invite,
    state: () => ({ ...tour.state(), people: people() }),
    waitFor: (test, signal) => waitForState(tourContext.state, (/** @type {() => unknown} */ fn) => { listeners.add(fn); return () => listeners.delete(fn); }, test, signal),
    get signal() { return stop.signal; },
    onEnd: () => queueMicrotask(renderAlone),
  };
  function beginTour() {
    hideAlone(false);
    tourRun = startTour(tourContext);
  }

  /** @type {HTMLElement | null} */
  let aloneCard = null;
  const dismissed = () => { try { return sessionStorage.getItem(DISMISSED) === '1'; } catch { return false; } };
  function hideAlone(/** @type {boolean} */ remember) {
    if (remember) { try { sessionStorage.setItem(DISMISSED, '1'); } catch { /* Private mode: this view only */ } }
    if (aloneCard) aloneCard.hidden = true;
  }
  function renderAlone() {
    if (isPrivateMode()) { if (aloneCard) aloneCard.hidden = true; return; }
    const alone = people().length === 0;
    const show = alone && !dismissed() && !tourRun?.active;
    if (!show) { if (aloneCard) aloneCard.hidden = true; return; }
    if (!aloneCard) {
      aloneCard = document.createElement('section');
      aloneCard.className = 'alone-card os-panel';
      aloneCard.setAttribute('aria-labelledby', 'alone-title');
      const body = document.createElement('div');
      body.className = 'os-panel-body';
      const title = document.createElement('h3');
      title.id = 'alone-title';
      title.textContent = 'This computer is shared';
      const lead = document.createElement('p');
      lead.textContent = 'Open this page on your phone, or in another browser or a private window, and watch both screens change together: the same terminal, the same files, the same apps.';
      const note = document.createElement('p');
      note.textContent = 'Another tab in this browser counts as you, so it will not show up as a second person.';
      const actions = document.createElement('div');
      actions.className = 'alone-actions';
      actions.append(
        button('Show QR code and link', { variant: 'primary', size: 'sm', onClick: invite }),
        button('Take the tour', { size: 'sm', onClick: beginTour }),
        button('Not now', { variant: 'ghost', size: 'sm', onClick: () => hideAlone(true) }),
      );
      body.append(title, lead, note, actions);
      aloneCard.append(body);
      aloneCard.dataset.together = 'alone';
      (document.getElementById('computer-chassis') ?? document.body).append(aloneCard);
    }
    aloneCard.hidden = false;
  }

  // Someone joined (or left): said once per person, from presence alone
  /** @type {Map<string, string | null | undefined>} */
  const known = new Map(); // device -> label
  let primed = false;
  function greet() {
    if (isPrivateMode()) return new Set();
    const now = people();
    const current = new Set(now.map(person => person.device));
    if (primed) {
      joinNotice(now.filter(person => !known.has(person.device) && person.kind !== 'agent')
        .map(person => person.label));
    }
    known.clear();
    for (const person of now) known.set(person.device, person.label);
    primed = true;
    return current;
  }

  // --- Network indicator -------------------------------------------------------------------
  // In the session popover (`netHost`) it is a disclosure row: "Connection · Direct to 1 of 2", its
  // details below it. Without one, a status bar button with its own popover.
  const inline = Boolean(netHost);
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.id = 'net-pill';
  const pop = document.createElement('div');
  pop.id = 'net-pop';
  pop.setAttribute('aria-label', 'Connection');
  if (inline) {
    pill.setAttribute('aria-expanded', 'false');
    pill.setAttribute('aria-controls', 'net-pop');
    pop.hidden = true;
    pill.addEventListener('click', () => showDetails(/** @type {boolean} */ (pop.hidden)));
  } else {
    pill.className = 'sb-icon';
    pill.setAttribute('popovertarget', 'net-pop');
    pill.setAttribute('aria-label', 'Connection');
    pop.className = 'sb-pop';
    pop.setAttribute('popover', '');
  }
  function showDetails(/** @type {boolean} */ open) {
    pop.hidden = !open;
    pill.setAttribute('aria-expanded', String(open));
  }
  const closeHost = () => /** @type {HTMLElement | null | undefined} */ (inline ? netHost?.closest('[popover]') : pop)?.hidePopover?.();
  const popTitle = document.createElement('h3');
  popTitle.textContent = 'Connection';
  popTitle.hidden = inline;
  const popDetail = document.createElement('p');
  const popLinks = document.createElement('ul');
  const popWire = document.createElement('p'); // the session's own counts: open links, the signal stream
  popWire.dataset.net = 'wire';
  const pauseBtn = button('Go offline', { size: 'sm', onClick: () => void togglePause() });
  pauseBtn.dataset.net = 'pause';
  const pauseNote = document.createElement('p');
  pauseNote.textContent = 'Going offline takes this page off the network, as if this device lost it: direct links close, nothing syncs with the host and live cursors stop. Keep working; your changes wait here and go out when you choose Back online.';
  // Only a session that can take itself off the network offers it (session.network.pause)
  pauseBtn.hidden = pauseNote.hidden = !canPauseNetwork(session);

  const direct = () => /** @type {{ tendril?: { openDirectP2p?: () => unknown } }} */ (/** @type {unknown} */ (globalThis)).tendril;

  // Serverless direct WebRTC pairing (signed clrtc1.* tokens, no signaling server): the page's one
  // Direct P2P card is the runtime's, in Sync & connections, which also opens on a #clrtc1= invite link
  const manualDetails = button('Pair a browser directly…', { size: 'sm', title: 'Invite or join a peer over direct WebRTC with no signaling server', onClick: () => {
    closeHost();
    direct()?.openDirectP2p?.();
  } });
  manualDetails.dataset.net = 'manual-p2p';
  manualDetails.hidden = typeof session.extensions?.call !== 'function' || typeof direct()?.openDirectP2p !== 'function';

  pop.append(popTitle, popDetail, popWire, popLinks, pauseBtn, pauseNote, manualDetails, ...networkExtras);
  if (netHost) netHost.append(pill, pop);
  else {
    if (tray) tray.insertBefore(pill, before && before.parentNode === tray ? before : tray.firstChild);
    (tray?.closest('#computer-chassis') ?? document.body).append(pop);
  }
  const DEGRADED = new Set(['offline', 'paused', 'host-off', 'relay']);
  let wasDegraded = false;

  let paused = false;
  const tally = createSyncTally();
  const grace = createOfflineGrace(); // a short drop reconnects without a change on screen
  async function togglePause() {
    pauseBtn.disabled = true;
    try {
      await pauseNetwork(session, !paused);
      paused = !paused;
    } catch (error) {
      toast(/** @type {Error | undefined} */ (error)?.message ?? String(error), { tone: 'danger' });
    } finally {
      pauseBtn.disabled = false;
      renderNetwork();
    }
  }
  const linksNow = () => { try { return session.peers?.list?.() ?? []; } catch { return []; } };
  function renderNetwork() {
    if (isPrivateMode()) {
      pill.hidden = true;
      if (inline) pop.hidden = true;
      if (wasDegraded) { wasDegraded = false; onNetwork(null, false); }
      return;
    }
    pill.hidden = false;
    const status = session.status ?? /** @type {NonNullable<typeof session.status>} */ ({});
    const browserOnline = globalThis.navigator?.onLine !== false;
    const hostOnline = status.online !== false;
    // The session's own word: online, offline (host sync off) or paused (off the network)
    const network = status.network;
    const others = people();
    const links = linksNow();
    const summary = networkSummary({ people: others, links: /** @type {NonNullable<Parameters<typeof networkSummary>[0]>['links']} only read */ (links), meshEnabled: session.peers?.enabled === true,
      network, hostOnline, signalStream: status.signalStream, browserOnline, pending: status.pendingOperations ?? 0, hostCanRead: hostCanRead() });
    const shown = grace.pill(summary, renderNetwork);
    const shownBadge = badge(shown.label, toneOf(shown.state), { title: shown.reconnecting ? 'Reconnecting…' : 'How this page is connected' });
    if (inline) {
      const name = document.createElement('span');
      name.className = 'net-pill-name';
      name.textContent = 'Connection';
      const caret = document.createElement('span');
      caret.className = 'net-pill-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = '›';
      pill.replaceChildren(name, shownBadge, caret);
    } else pill.replaceChildren(shownBadge);
    // The session chip shows a warning dot only while the connection is degraded (not while a short drop reconnects)
    const degraded = DEGRADED.has(summary.state) && !shown.reconnecting;
    if (degraded && !wasDegraded && inline) showDetails(true);
    wasDegraded = degraded;
    onNetwork(summary, degraded);
    pill.dataset.state = shown.reconnecting ? 'reconnecting' : summary.state;
    pill.title = shown.reconnecting ? 'Reconnecting…' : summary.label;
    popDetail.textContent = summary.detail;
    /** @type {string[]} */
    const wire = [];
    if (Number.isSafeInteger(status.links)) wire.push(`${status.links} direct link${status.links === 1 ? '' : 's'} open`);
    const manualCount = links.filter(l => Array.isArray(l?.reasons) && l.reasons.includes('manual')).length;
    if (manualCount > 0) wire.push(`${manualCount} zero-server P2P`);
    if (typeof status.signalStream === 'boolean') wire.push(`live signal stream ${status.signalStream ? 'open' : 'closed'}`);
    popWire.textContent = wire.length ? 'Now: ' + wire.join(' · ') + '.' : '';
    popWire.hidden = !wire.length;
    const linked = new Map(links.map(link => [link.peer, link]));
    popLinks.replaceChildren(...others.map(person => {
      const li = document.createElement('li');
      const link = linked.get(person.device);
      const isManual = Array.isArray(link?.reasons) && link.reasons.includes('manual');
      const modeLabel = !link ? 'through the host' : isManual ? 'direct P2P (zero-server)' : 'direct WebRTC link';
      li.textContent = `${person.label ?? 'Someone'}: ${modeLabel}`;
      return li;
    }));
    popLinks.hidden = !others.length;
    paused = network === 'paused';
    pauseBtn.textContent = paused ? 'Back online' : 'Go offline';
    pauseBtn.setAttribute('aria-pressed', String(paused));
    const syncing = network === undefined ? hostOnline : network === 'online';
    const done = tally.update({ online: browserOnline && syncing, pending: status.pendingOperations ?? 0 });
    if (done && !grace.quiet()) toast(`Synced ${done.synced} change${done.synced === 1 ? '' : 's'}`, { tone: 'ok' });
  }
  for (const name of ['online', 'offline']) globalThis.addEventListener?.(name, renderNetwork, { signal: stop.signal });
  const offStatus = session.onStatus?.(renderNetwork) ?? (() => {});
  const offPeers = session.peers?.onChange?.(renderNetwork) ?? (() => {});
  stop.signal.addEventListener('abort', () => { offStatus(); offPeers(); grace.destroy(); pill.remove(); pop.remove(); aloneCard?.remove(); }, { once: true });

  // --- Windows ------------------------------------------------------------------------------
  /** @type {Map<string, Extract<ReturnType<typeof mountWindowPresence>, { viewersChanged: unknown }>>} */
  const windows = new Map(); // win.id -> presence ui
  /**
   * @param {import('./desktop-store.mjs').DesktopWindow} win
   * @param {{ body: HTMLElement, group?: Parameters<typeof mountWindowPresence>[1]['group'] | null }} parts
   */
  function attachWindow(win, { body, group }) {
    if (!group || isPrivateMode()) return null;
    const ui = mountWindowPresence(body, { group, tabId, label: shortWho, kind: win.kind });
    windows.set(win.id, /** @type {Extract<typeof ui, { viewersChanged: unknown }>} a window group has signals */ (ui));
    return { ...ui, destroy() { windows.delete(win.id); ui.destroy(); } };
  }
  /** Title-bar avatars of window `id`: who has it open, ringed when it is their focused window. */
  function renderAvatars(/** @type {HTMLElement} */ host, /** @type {Parameters<typeof renderWindowAvatars>[1]} */ viewers, /** @type {string} */ id) {
    if (isPrivateMode()) { host.replaceChildren(); host.dataset.count = '0'; host.dataset.viewers = ''; return; }
    const focused = new Set(people().filter(p => p.phase === 'focused' && p.path === id).map(p => p.device));
    const prevSet = new Set((host.dataset.viewers ?? '').split(',').filter(Boolean));
    renderWindowAvatars(host, viewers, focused);
    const nextIds = viewers.map(v => v.device).sort();
    host.dataset.count = String(viewers.length);
    host.dataset.viewers = nextIds.join(',');
    if (nextIds.some(device => !prevSet.has(device))) windows.get(id)?.viewersChanged();
  }

  // The invitation (QR code and link) and the tour are always one click away in the session popover
  const peoplePop = document.getElementById('people-pop');
  if (peoplePop && !peoplePop.querySelector('[data-together="tour"]')) {
    const host = document.getElementById('session-invite-actions');
    const row = host ?? document.createElement('div');
    if (!host) row.className = 'pop-row';
    const invitePeople = button('Show QR code', { size: 'sm', onClick: () => { peoplePop.hidePopover?.(); invite(); } });
    invitePeople.dataset.together = 'invite';
    const tourButton = button('Take the tour', { size: 'sm', onClick: () => { peoplePop.hidePopover?.(); beginTour(); } });
    tourButton.dataset.together = 'tour';
    row.append(invitePeople, tourButton);
    if (!host) peoplePop.append(row);
    stop.signal.addEventListener('abort', () => (host ? (invitePeople.remove(), tourButton.remove()) : row.remove()), { once: true });
  }

  function changed() {
    greet();
    renderAlone();
    renderNetwork();
    notify();
  }
  changed();

  return Object.freeze({
    changed,
    attachWindow,
    renderAvatars,
    invite,
    startTour: beginTour,
    destroy() { tourRun?.stop(); stop.abort(); },
  });
}
