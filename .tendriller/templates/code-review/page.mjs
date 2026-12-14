import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend, createLiveView } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { liveViewKey, liveViewStorage, persistedSnapshot, syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { messageDelivery, watchAgentsPresence } from '@tendriller/kit/helpers/agent-requests';
import { mountConnectedAgentChat } from '@tendriller/kit/ui/chat-session';
import { SESSION_STYLE, mountArtifacts, mountControls, mountData, mountDecisions, mountNow, mountTimeline, mountTodos, markZeroRecords, tickRelativeTimes } from '@tendriller/kit/ui/session-components';
import { deriveSessionView } from './domain.mjs';

const $ = selector => pageElement(selector);
document.head.append(Object.assign(document.createElement('style'), { textContent: SESSION_STYLE }));
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = configuration.params ?? {};
const accentColor = [params.accent, configuration.theme_color].find(c => typeof c === 'string' && /^#[0-9a-f]{3,8}$/iu.test(c.trim()));
if (accentColor) document.documentElement.style.setProperty('--accent-raw', accentColor.trim());
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });
const viewKey = liveViewKey('code-review');

if (params.title) { $('#page-title').textContent = params.title; document.title = params.title; }
$('#page-goal').textContent = params.goal ?? ''; $('#page-goal').hidden = !params.goal;
if (params.chat === false) $('#chat-tab').hidden = true;

let session, attachment, live, devices, pageForks, chat, presence, closeTicker;
let sending = Promise.resolve(), syncStatus = null, shown = null, viewProblem = false;
const command = (name, input) => {
  if (!session) return Promise.reject(Error('This device is still opening its local copy.'));
  const run = sending.then(() => session.command(name, input, { operationId: `${name}-${crypto.randomUUID()}` }));
  sending = run.catch(() => {});
  return run;
};

/** Severity-grouped findings board driven directly by `view.points` and `point.meta.{severity,file}`. */
function mountFindingsBoard(container) {
  const card = document.createElement('section');
  card.className = 'sc-card sc-card-findings';
  card.id = 'findings';
  card.setAttribute('aria-labelledby', 'findings-title');
  card.innerHTML = '<header class="sc-card-head"><h2 id="findings-title">Findings &amp; review notes</h2><p class="sc-card-meta" id="findings-meta"></p></header><div class="sc-card-body"><div class="rv-groups" id="findings-groups"></div><p class="sc-empty" data-empty="No findings recorded yet.">No findings recorded yet.</p></div>';
  container.append(card);
  const groupsEl = card.querySelector('#findings-groups');
  const metaEl = card.querySelector('#findings-meta');
  const emptyEl = card.querySelector('.sc-empty');
  let lastKey = '';
  const BUCKETS = [
    { key: 'p0', label: 'P0 · Blockers', match: p => /^(p0|blocker|critical)$/i.test(String(p.meta?.severity ?? '')) },
    { key: 'p1', label: 'P1 · Important', match: p => /^(p1|high)$/i.test(String(p.meta?.severity ?? '')) || (p.kind === 'risk' && !p.meta?.severity) },
    { key: 'p2', label: 'P2 · Follow-ups', match: p => /^(p2|medium|low)$/i.test(String(p.meta?.severity ?? '')) || p.kind === 'finding' },
    { key: 'notes', label: 'Decisions & notes', match: () => true },
  ];
  return {
    update(view) {
      const sig = JSON.stringify(view.points);
      if (sig === lastKey) return;
      lastKey = sig;
      const points = view.points ?? [];
      emptyEl.hidden = points.length > 0;
      const p0Count = points.filter(BUCKETS[0].match).length;
      const p1Count = points.filter(p => !BUCKETS[0].match(p) && BUCKETS[1].match(p)).length;
      metaEl.textContent = points.length
        ? `${points.length} total${p0Count ? ` · ${p0Count} P0` : ''}${p1Count ? ` · ${p1Count} P1` : ''}`
        : '';
      const assigned = new Set();
      const blocks = [];
      for (const bucket of BUCKETS) {
        const items = points.filter(p => !assigned.has(p.id) && bucket.match(p));
        if (!items.length) continue;
        for (const p of items) assigned.add(p.id);
        const wrap = document.createElement('div');
        wrap.className = 'rv-group';
        wrap.dataset.sev = bucket.key;
        const head = document.createElement('div');
        head.className = 'rv-group-head';
        const title = document.createElement('h3');
        title.className = 'rv-group-title';
        title.textContent = `${bucket.label} (${items.length})`;
        head.append(title);
        const ul = document.createElement('ul');
        ul.className = 'rv-list';
        for (const p of items) {
          const li = document.createElement('li');
          li.className = 'rv-item';
          const row = document.createElement('div');
          row.className = 'rv-item-head';
          const badge = document.createElement('span');
          badge.className = 'sc-badge';
          badge.textContent = p.kind;
          row.append(badge);
          if (p.meta?.severity) {
            const sev = document.createElement('span');
            sev.className = 'sc-chip sc-chip-sev';
            sev.dataset.tone = bucket.key === 'p0' ? 'crit' : bucket.key === 'p1' ? 'warn' : 'ok';
            sev.textContent = String(p.meta.severity).toUpperCase();
            row.append(sev);
          }
          if (p.meta?.file) {
            const file = document.createElement('code');
            file.className = 'sc-chip sc-chip-file';
            file.textContent = String(p.meta.file);
            row.append(file);
          }
          const body = document.createElement('p');
          body.textContent = p.text;
          li.append(row, body);
          ul.append(li);
        }
        wrap.append(head, ul);
        blocks.push(wrap);
      }
      groupsEl.replaceChildren(...blocks);
    },
  };
}

const mainCol = $('#main-column');
const mountInTab = (mounted, tab) => { mainCol.lastElementChild.dataset.tab = tab; return mounted; };
const components = [
  mountInTab(mountData(mainCol, { title: 'Verdict & verification' }), 'now'),
  mountInTab(mountNow(mainCol), 'now'),
  mountInTab(mountFindingsBoard(mainCol), 'now'),
  mountInTab(mountDecisions(mainCol, { onDecide: input => command('decide', input) }), 'now'),
  mountInTab(mountArtifacts(mainCol), 'now'),
  mountInTab(mountControls(mainCol, { onControl: action => command('sessionControl', { action }) }), 'now'),
  mountInTab(mountTodos(mainCol, { onToggle: (todo, done) => command('upsertTodo', { id: todo.id, state: done ? 'done' : 'pending' }) }), 'tasks'),
  mountInTab(mountTimeline(mainCol), 'activity'),
];

function renderSync() {
  if (!shown || viewProblem) return;
  const sync = syncState(syncStatus, { stale: shown.stale === true });
  $('#open-status').textContent = shown.stale ? 'Showing the copy saved on this device; refreshing…' : sync.text;
  $('#open-status').hidden = !$('#open-status').textContent;
  $('#open-status').dataset.sync = sync.kind;
  markZeroRecords(mainCol, zeroRecordState(syncStatus?.extensions?.history ?? null));
}

function render(snapshot) {
  shown = snapshot; viewProblem = false;
  const view = snapshot.value;
  for (const component of components) component.update(view);
  renderSync();
  const waiting = view.decisions.filter(item => item.decision === null).length;
  $('#needs-count').hidden = waiting === 0; $('#needs-count').textContent = String(waiting);
  $('#needs-count').setAttribute('aria-label', `${waiting} waiting for you`);
  if (view.session?.title && !params.title) { $('#page-title').textContent = view.session.title; document.title = view.session.title; }
  if (view.session?.goal && !params.goal) { $('#page-goal').textContent = view.session.goal; $('#page-goal').hidden = false; }
}

const TABS = ['now', 'tasks', 'activity', 'chat'];
function route({ focus = false } = {}) {
  const hash = decodeURIComponent(location.hash.slice(1));
  const target = hash && !TABS.includes(hash) ? document.getElementById(hash) : null;
  const tab = TABS.includes(hash) ? hash : target?.closest('[data-tab]')?.dataset.tab ?? 'now';
  document.body.dataset.view = tab;
  for (const link of document.querySelectorAll('.tabs a')) link.setAttribute('aria-current', link.dataset.view === tab ? 'page' : 'false');
  if (focus && tab === 'chat') chat?.focus?.();
}
window.addEventListener('hashchange', () => route({ focus: true }));

async function mountChat() {
  if (params.chat === false) return;
  const column = $('#chat-column');
  const card = document.createElement('section');
  card.className = 'sc-card'; card.id = 'chat'; card.dataset.tab = 'chat'; card.setAttribute('aria-labelledby', 'chat-title');
  card.innerHTML = '<header class="sc-card-head"><h2 id="chat-title">Review discussion</h2><p class="sc-card-meta">Reaches the reviewer at its next step.</p></header><div class="sc-card-body"><div id="chat-mount"></div></div>';
  column.append(card);
  try {
    chat = await mountConnectedAgentChat({ runtime: window.tendril, session, container: $('#chat-mount'), title: params.title || 'Review chat', layout: 'embedded', consentMode: 'auto', autoSendVoice: true, voiceOutput: 'browser' });
  } catch (error) {
    chat = mountFallbackChat($('#chat-mount'), error);
  }
}

function mountFallbackChat(container, cause) {
  const wrap = document.createElement('div'); wrap.className = 'fallback-chat';
  wrap.innerHTML = '<p class="status-line" role="status"></p><ol aria-live="polite" aria-label="Messages"></ol><form><label class="skip" for="fallback-text">Message</label><textarea id="fallback-text" rows="1" maxlength="8000" placeholder="Discuss a finding or steer the review…"></textarea><button class="sc-button sc-primary" type="submit">Send</button></form>';
  container.append(wrap);
  wrap.querySelector('[role=status]').textContent = `Voice unavailable (${cause?.message ?? 'not loaded'}); text chat still reaches the agent.`;
  const list = wrap.querySelector('ol'), text = wrap.querySelector('textarea');
  wrap.querySelector('form').addEventListener('submit', event => {
    event.preventDefault();
    const value = text.value.trim(); if (!value) return;
    void command('agentMessage', { channel: 'chat', to: [], text: value }).then(() => { text.value = ''; void refresh(); });
  });
  text.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); wrap.querySelector('form').requestSubmit(); } });
  const refresh = async () => {
    const feed = (await session.query('agentFeed', null)).value;
    const mine = session.identity.publicKey;
    list.replaceChildren(...feed.messages.slice(-200).map(message => {
      const li = document.createElement('li'); li.dataset.role = message.author === mine ? 'user' : 'agent';
      li.textContent = message.text;
      const meta = document.createElement('small');
      meta.textContent = message.author === mine ? ({ delivered: 'Delivered', seen: 'Seen', thinking: 'Working on it', answered: 'Answered' }[messageDelivery(message, feed)] ?? '') : 'Reviewer';
      li.append(meta);
      return li;
    }));
    list.scrollTop = list.scrollHeight;
  };
  const stop = new AbortController();
  void (async () => { try { await refresh(); for await (const _ of session.changes({ signal: stop.signal })) await refresh(); } catch { /* closed */ } })();
  return { focus: () => text.focus(), close: () => stop.abort() };
}

const PRESENCE_TEXT = { online: 'Agent live', busy: 'Agent reviewing', offline: 'Agent offline', stopped: 'Agent paused', unknown: 'Standby' };
function watchPresence() {
  presence = watchAgentsPresence(session, { onChange(map) {
    const states = Object.entries(map).filter(([key]) => key !== session.identity.publicKey).map(([, value]) => value.state);
    const state = states.includes('busy') ? 'busy' : states.includes('online') ? 'online' : states.includes('stopped') ? 'stopped' : states.includes('offline') ? 'offline' : 'unknown';
    $('#agent-presence').dataset.state = state; $('#agent-presence').textContent = PRESENCE_TEXT[state];
  } });
}

async function connect() {
  try {
    attachment = await openBrowserOwner({ workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
      onRetry: ({ delayMs }) => { $('#connection').textContent = `Retrying in ${Math.ceil(delayMs / 1000)} s`; } });
    session = attachment.session;
    syncStatus = session.status ?? null;
    window.tendril.application.install(createApplicationBackend(session));
    window.tendril.signals.install(session.signals);
    window.tendril.transport.install(session);
    session.onStatus(status => {
      const syncChanged = syncState(status).kind !== syncState(syncStatus).kind || (status.extensions?.history ?? null) !== (syncStatus?.extensions?.history ?? null);
      syncStatus = status;
      if (syncChanged) renderSync();
      // Reached: the host (`online`) or a device linked directly (`connectedPeers`)
      const reached = status.online === true || status.connectedPeers > 0;
      const state = status.canAuthor ? (reached ? 'online' : 'offline') : 'unknown';
      $('#connection').dataset.state = state;
      $('#connection').textContent = !status.canAuthor ? 'Not admitted yet' : reached ? 'Synced live' : 'Saved on this device';
    });
    devices = mountDevices({ root: $('#devices'), session, pageUrl: configuration.page_url, storage, configuration, onAttention: () => { const box = document.querySelector('#devices')?.closest('details'); if (box) { box.open = true; box.scrollIntoView({ block: 'center', behavior: 'smooth' }); } } });
    pageForks = mountPageForks({ root: $('#forks'), session, configuration });
    live = createLiveView(session, deriveSessionView, { persistKey: viewKey, storage: liveViewStorage(profileId), onError: error => { viewProblem = true; $('#open-status').hidden = false; $('#open-status').textContent = `View not current: ${error.message}.`; } });
    live.subscribe(render);
    watchPresence();
    await mountChat();
    route();
    try { await live.ready({ timeoutMs: 30_000 }); } catch { /* onError explains */ }
    window.tendril.ready();
  } catch (error) {
    viewProblem = true; $('#open-status').hidden = false;
    $('#open-status').textContent = `This device could not open its local copy: ${error.message}.`;
  }
}

route();
closeTicker = tickRelativeTimes();
void persistedSnapshot(viewKey, profileId).then(saved => { if (saved && !live?.snapshot) render(saved); });
let shutDown = false;
function shutdown() { if (shutDown) return; shutDown = true; closeTicker?.(); chat?.close?.(); presence?.close?.(); live?.close(); devices?.close(); pageForks?.close(); void attachment?.detach().catch(() => {}); }
window.addEventListener('pagehide', event => { if (event.persisted) void attachment?.suspend().catch(() => {}); else shutdown(); });
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().catch(() => {}); });
window.tendril?.local?.onClose?.(shutdown);
void connect();
