import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
// Session companion page: the agent's status, tasks, burn-down, key points, timeline,
// charts, machine metrics, artifacts and what waits for you from one coherent snapshot, plus the
// page's conversation (the runtime chat, embedded: `tendril.chat.mount`) and quick actions.
// Phone: one view at a time behind a bottom tab bar (#now, #tasks, #activity, #chat; Back
// returns to the previous view). Desktop: all components with chat beside them.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend, createLiveView } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { currentSnapshotReads, liveViewKey, persistedSnapshot, savePersistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { bindSessionIdentity } from '@tendriller/kit/helpers/member-names';
import { messageDelivery, watchAgentsPresence } from '@tendriller/kit/helpers/agent-requests';
import { COMPONENTS, mountArtifacts, mountBurndown, mountCharts, mountControls, mountData, mountDecisions, mountMetrics, mountNow, mountPoints, mountTimeline, mountTodos, markZeroRecords, tickRelativeTimes } from '@tendriller/kit/ui/session-components';
import { createSessionReader } from './domain.mjs';
import { pageApiBase } from '@tendriller/kit/helpers/page-api';
// Tokens first, so nothing paints unstyled; the configured accent replaces theme-color below.
const design = adoptTokens(document);

const $ = (/** @type {string} */ selector) => pageElement(selector);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
// Removed from this device while the configuration loaded: start nothing more.
await untilLocalOpen();
const params = configuration.params ?? {};
const accentColor = [params.accent, configuration.theme_color].find(c => typeof c === 'string' && /^#[0-9a-f]{3,8}$/iu.test(c.trim()));
if (accentColor) design.setAccent(accentColor.trim());
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });
const viewKey = liveViewKey('session');

// The tab each component lives on at phone width.
const TAB_OF = /** @type {Record<string, string>} */ ({ now: 'now', data: 'now', controls: 'now', decisions: 'now', points: 'now', artifacts: 'now', todos: 'tasks', burndown: 'tasks', timeline: 'activity', metrics: 'activity', charts: 'activity', chat: 'chat' });
const layout = (Array.isArray(params.layout) && params.layout.length ? params.layout : COMPONENTS).filter(name => COMPONENTS.includes(name) && (name !== 'chat' || params.chat !== false));
if (params.title) { $('#page-title').textContent = params.title; document.title = params.title; }
$('#page-goal').textContent = params.goal ?? ''; $('#page-goal').hidden = !params.goal;
if (!layout.includes('chat')) $('#chat-tab').hidden = true;

/** @typedef {import('@tendriller/kit/helpers/session-companion').SessionView} SessionView */
/** @typedef {Awaited<ReturnType<typeof openBrowserOwner>>} Attachment */
/** @typedef {import('@tendriller/core/page-session').PageStatus} PageStatus */
/** The conversation shown in the chat column: the runtime's, or the fallback below. @typedef {{ focus?(): void, close?(): void }} Chat */

let session = /** @type {Attachment['session'] | undefined} */ (undefined);
let attachment = /** @type {Attachment | undefined} */ (undefined);
let live = /** @type {import('@chronolog/peer-session').LiveView<SessionView, import('@chronolog/peer-session').ReactiveRevision, import('@chronolog/peer-session').LogApplicationStatus> | undefined} */ (undefined);
let reads = /** @type {ReturnType<typeof currentSnapshotReads> | undefined} */ (undefined);
let devices = /** @type {ReturnType<typeof mountDevices> | undefined} */ (undefined);
let pageForks = /** @type {ReturnType<typeof mountPageForks> | undefined} */ (undefined);
let chat = /** @type {Chat | undefined} */ (undefined);
let presence = /** @type {ReturnType<typeof watchAgentsPresence> | undefined} */ (undefined);
let closeTicker = /** @type {ReturnType<typeof tickRelativeTimes> | undefined} */ (undefined);
let current = /** @type {SessionView | null} */ (null);
let sending = /** @type {Promise<unknown>} */ (Promise.resolve());
// The latest session status and live snapshot: the first result renders at once (on a first visit,
// the adopted snapshot), marked "Syncing…" and with no empty claims until this device is current.
let syncStatus = /** @type {PageStatus | null} */ (null);
let shown = /** @type {{ value: SessionView, stale?: boolean } | null} */ (null);
let viewProblem = false;
/** @type {(import('@tendriller/kit/ui/session-components').SessionComponent & { element: HTMLElement, stale: boolean })[]} */
const components = [];
const command = (/** @type {string} */ name, /** @type {unknown} */ input) => {
  const opened = session;
  if (!opened) return Promise.reject(Error('This device is still opening its local copy.'));
  const run = sending.then(() => opened.command(name, input, { operationId: `${name}-${crypto.randomUUID()}` }));
  sending = run.catch(() => {});
  return run;
};
/** @type {Record<string, (column: Element) => import('@tendriller/kit/ui/session-components').SessionComponent>} */
const handlers = {
  now: column => mountNow(column),
  data: column => mountData(column),
  controls: column => mountControls(column, { onControl: action => command('sessionControl', { action }) }),
  decisions: column => mountDecisions(column, { onDecide: ({ ref, decision, note }) => command('agentDecide', { ...ref, decision, ...(note ? { note } : {}) }) }),
  todos: column => mountTodos(column, { onToggle: (todo, done) => command('upsertTodo', { id: todo.id, state: done ? 'done' : 'pending' }) }),
  burndown: column => mountBurndown(column),
  points: column => mountPoints(column),
  timeline: column => mountTimeline(column),
  metrics: column => mountMetrics(column),
  charts: column => mountCharts(column),
  artifacts: column => mountArtifacts(column),
};
for (const name of layout) {
  if (name === 'chat') continue;
  const mounted = handlers[name]($('#main-column'));
  const element = /** @type {HTMLElement} */ ($('#main-column').lastElementChild);
  element.dataset.tab = TAB_OF[name];
  components.push(Object.assign(mounted, { element, stale: false }));
}
function renderSync() {
  if (!shown || viewProblem) return;
  const sync = syncState(syncStatus, { stale: shown.stale === true });
  $('#open-status').textContent = shown.stale ? 'Showing the copy saved on this device; refreshing…' : sync.text;
  $('#open-status').hidden = !$('#open-status').textContent;
  $('#open-status').dataset.sync = sync.kind;
  markZeroRecords($('#main-column'), zeroRecordState(reads?.historyFor(shown) ?? null));
}
/** @param {NonNullable<typeof shown>} snapshot */
function render(snapshot) {
  const view = snapshot.value;
  current = view; shown = snapshot; viewProblem = false;
  updatePanels();
  renderSync();
  const waiting = view.decisions.filter(item => item.decision === null).length;
  $('#needs-count').hidden = waiting === 0; $('#needs-count').textContent = String(waiting);
  $('#needs-count').setAttribute('aria-label', `${waiting} waiting for you`);
  if (view.session?.title && !params.title) { $('#page-title').textContent = view.session.title; document.title = view.session.title; }
  if (view.session?.goal && !params.goal) { $('#page-goal').textContent = view.session.goal; $('#page-goal').hidden = false; }
}

// Views: the hash names a tab (#now, #tasks, #activity, #chat) or an item (#todo-ID, #decision-ID).
// A panel renders while it is displayed (a phone shows one tab); a hidden one renders when shown
function updatePanels() {
  if (!current) return;
  for (const component of components) {
    const displayed = component.element?.checkVisibility?.() ?? true;
    component.stale = !displayed;
    if (displayed) component.update(current);
  }
}
const showPanels = () => { if (components.some(component => component.stale)) updatePanels(); };
matchMedia('(max-width: 860px)').addEventListener?.('change', showPanels);
const TABS = ['now', 'tasks', 'activity', 'chat'];
function route({ focus = false } = {}) {
  const hash = decodeURIComponent(location.hash.slice(1));
  const target = hash && !TABS.includes(hash) ? document.getElementById(hash) : null;
  const tab = TABS.includes(hash) ? hash : /** @type {HTMLElement | null | undefined} */ (target?.closest('[data-tab]'))?.dataset.tab ?? 'now';
  document.body.dataset.view = tab;
  for (const link of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.tabs a'))) link.setAttribute('aria-current', link.dataset.view === tab ? 'page' : 'false');
  const scrollTarget = target ?? (matchMedia('(max-width: 860px)').matches ? null : document.querySelector(`[data-tab="${tab}"]`));
  if (scrollTarget && hash) scrollTarget.scrollIntoView({ block: 'start' });
  if (focus && tab === 'chat') chat?.focus?.();
  showPanels();
}
window.addEventListener('hashchange', () => route({ focus: true }));

async function mountChat() {
  if (!layout.includes('chat')) return;
  const column = $('#chat-column');
  const card = document.createElement('section');
  card.className = 'sc-card'; card.id = 'chat'; card.dataset.tab = 'chat'; card.setAttribute('aria-labelledby', 'chat-title');
  card.innerHTML = '<header class="sc-card-head"><h2 id="chat-title">Chat</h2><p class="sc-card-meta">Messages and voice reach the agent at its next step.</p></header><div class="sc-card-body"><div id="chat-mount"></div></div>';
  column.append(card);
  // One-tap starters: the questions people ask an agent most, sent as ordinary chat messages.
  const starters = document.createElement('div');
  starters.className = 'chat-starters'; starters.setAttribute('aria-label', 'Quick questions');
  for (const text of ['What’s left to do?', 'Summarize progress so far', 'Anything you need from me?', 'What are the risks?']) {
    const chip = document.createElement('button'); chip.type = 'button'; chip.className = 'chat-starter'; chip.textContent = text;
    chip.addEventListener('click', () => { chip.disabled = true; void command('agentMessage', { channel: 'chat', to: [], text }).catch(() => {}).finally(() => { chip.disabled = false; }); });
    starters.append(chip);
  }
  /** @type {HTMLElement} */ (card.querySelector('.sc-card-body')).prepend(starters);
  try {
    // Where the runtime's chat is not loaded this throws, and the text chat below takes over
    chat = /** @type {NonNullable<typeof window.tendril.chat>} */ (window.tendril.chat).mount($('#chat-mount'), { title: params.title || 'Session chat' });
  } catch (error) {
    chat = mountFallbackChat($('#chat-mount'), error);
  }
}

/** Text chat over the same conversation when the runtime's chat UI is not loaded on this page. */
/** @param {Element} container @param {unknown} cause @returns {Chat} */
function mountFallbackChat(container, cause) {
  const wrap = document.createElement('div'); wrap.className = 'fallback-chat';
  wrap.innerHTML = '<p class="status-line" role="status"></p><ol aria-live="polite" aria-label="Messages"></ol><form><label class="skip" for="fallback-text">Message</label><textarea id="fallback-text" rows="1" maxlength="8000" placeholder="Message the agent"></textarea><button class="sc-button sc-primary" type="submit">Send</button></form>';
  container.append(wrap);
  // The elements written just above
  const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (wrap.querySelector(selector));
  const status = part('[role=status]'), list = /** @type {HTMLOListElement} */ (part('ol'));
  const text = /** @type {HTMLTextAreaElement} */ (part('textarea')), form = /** @type {HTMLFormElement} */ (part('form'));
  status.textContent = `The page chat is not loaded (${/** @type {{ message?: string } | null | undefined} */ (cause)?.message ?? 'unavailable'}); this text chat still reaches the agent.`;
  const draftKey = 'chat-draft';
  try { text.value = storage.getItem(draftKey) ?? ''; } catch { /* drafts are optional */ }
  text.addEventListener('input', () => { try { storage.setItem(draftKey, text.value); } catch { /* optional */ } });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = text.value.trim(); if (!value) return;
    void command('agentMessage', { channel: 'chat', to: [], text: value }).then(() => { text.value = ''; try { storage.removeItem(draftKey); } catch { /* optional */ } void refresh(); })
      .catch(error => { status.textContent = `Not sent: ${error.message}`; });
  });
  text.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); } });
  const refresh = async () => {
    if (!session) return;
    const feed = /** @type {{ value: import('@tendriller/kit/helpers/agent-requests').AgentFeed }} */ (await session.query('agentFeed', null)).value;
    const mine = bindSessionIdentity(session);
    list.replaceChildren(...feed.messages.slice(-200).map(message => {
      const isMine = mine.isMe(message.author);
      const li = document.createElement('li'); li.dataset.role = isMine ? 'user' : 'agent';
      li.textContent = message.text;
      const meta = document.createElement('small');
      meta.textContent = isMine ? (/** @type {Record<string, string>} */ ({ delivered: 'Delivered', seen: 'Seen', thinking: 'Working on it', answered: 'Answered' })[messageDelivery(message, feed)] ?? '') : 'Agent';
      li.append(meta);
      return li;
    }));
    list.scrollTop = list.scrollHeight;
  };
  const stop = new AbortController();
  void (async () => { try { await refresh(); for await (const _ of session?.changes?.({ signal: stop.signal }) ?? []) await refresh(); } catch { /* closed */ } })();
  return { focus: () => text.focus(), close: () => stop.abort() };
}

const PRESENCE_TEXT = /** @type {Record<string, string>} */ ({ online: 'Agent live', busy: 'Agent working', offline: 'Agent offline', stopped: 'Agent paused', unknown: 'Standby' });
/** @param {Attachment['session']} session */
function watchPresence(session) {
  const mine = bindSessionIdentity(session);
  presence = watchAgentsPresence(session, { onChange(map) {
    // The runtime chat shows each agent's live state and delivery promise from this map
    window.tendril?.agents?.reportLiveStatus?.(map);
    const states = Object.entries(map).filter(([key]) => !mine.isMe(key)).map(([, value]) => value.state);
    const state = states.includes('busy') ? 'busy' : states.includes('online') ? 'online' : states.includes('stopped') ? 'stopped' : states.includes('offline') ? 'offline' : 'unknown';
    $('#agent-presence').dataset.state = state; $('#agent-presence').textContent = PRESENCE_TEXT[state];
  } });
}

async function connect() {
  try {
    attachment = await openBrowserOwner({ workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
      onRetry: ({ delayMs }) => { $('#connection').textContent = `Retrying in ${Math.ceil(delayMs / 1000)} s`; } });
    const opened = attachment.session;
    session = opened;
    const current = currentSnapshotReads(opened);
    reads = current;
    syncStatus = session.status ?? null;
    // The casts: the page session's types are wider than the runtime's (a description's id may be null, delivery 'none')
    window.tendril.application.install(/** @type {Parameters<typeof window.tendril.application.install>[0]} */ (/** @type {unknown} */ (createApplicationBackend(/** @type {Parameters<typeof createApplicationBackend>[0]} */ (/** @type {unknown} */ (session))))));
    window.tendril.signals.install(/** @type {Parameters<typeof window.tendril.signals.install>[0]} */ (/** @type {unknown} */ (session.signals)));
    window.tendril.transport.install(session);
    session.onStatus(status => {
      const syncChanged = syncState(status).kind !== syncState(syncStatus).kind || (status.extensions?.history ?? null) !== (syncStatus?.extensions?.history ?? null);
      syncStatus = status;
      const historyChanged = current.updateHistory(status.extensions?.history ?? null);
      if (historyChanged && status.extensions?.history === 'current' && live) void current.refresh(live).then(renderSync).catch(() => {});
      if (syncChanged || historyChanged) renderSync();
      // Reached: the host (`online`) or a device linked directly (`connectedPeers`)
      const reached = status.online === true || status.connectedPeers > 0;
      const state = status.canAuthor ? (reached ? 'online' : 'offline') : 'unknown';
      $('#connection').dataset.state = state;
      $('#connection').textContent = !status.canAuthor ? 'Not admitted yet' : reached ? 'Synced live' : 'Saved on this device';
      $('#connection').title = `${status.online ? 'Host reached' : 'Host not reached'} · ${status.connectedPeers} direct link${status.connectedPeers === 1 ? '' : 's'}. Saving never waits for the network.`;
    });
    devices = mountDevices({ root: $('#devices'), session, pageUrl: pageApiBase(configuration), storage, configuration, onAttention: () => { const box = document.querySelector('#devices')?.closest('details'); if (box) { box.open = true; box.scrollIntoView({ block: 'center', behavior: 'smooth' }); } } });
    pageForks = mountPageForks({ root: $('#forks'), session, configuration: /** @type {Parameters<typeof mountPageForks>[0]['configuration']} */ (configuration) });
    // The cast: these reads announce a change with no arguments, which the live view does not read
    live = createLiveView(/** @type {Parameters<typeof createLiveView<SessionView>>[0]} */ (/** @type {unknown} */ (current)), /** @type {Parameters<typeof createLiveView<SessionView>>[1]} a read view answers `query` */ (/** @type {unknown} */ (createSessionReader())), { pauseWhenHidden: true, onError: error => { viewProblem = true; $('#open-status').hidden = false; $('#open-status').textContent = `View not current: ${/** @type {Error} */ (error).message}. The last snapshot stays on screen.`; } });
    live.subscribe(snapshot => { void savePersistedSnapshot(viewKey, profileId, snapshot); render(snapshot); });
    watchPresence(session);
    await mountChat();
    route();
    try { await live.ready({ timeoutMs: 30_000 }); } catch { /* onError explains */ }
    window.tendril.ready();
  } catch (error) {
    viewProblem = true; $('#open-status').hidden = false;
    $('#open-status').textContent = `This device could not open its local copy: ${/** @type {Error} */ (error).message}. Reload to retry; nothing you wrote is lost.`;
  }
}

route();
closeTicker = tickRelativeTimes();
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) render(/** @type {NonNullable<typeof shown>} */ (saved)); });
let shutDown = false;
function shutdown() { if (shutDown) return; shutDown = true; closeTicker?.(); chat?.close?.(); presence?.close?.(); live?.close(); devices?.close(); pageForks?.close(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { if (event.persisted) void attachment?.suspend().catch(() => {}); else shutdown(); });
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().catch(() => {}); });
window.tendril?.local?.onClose?.(shutdown);
void connect();
