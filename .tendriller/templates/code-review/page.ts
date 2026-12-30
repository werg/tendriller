import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import type { LogReadView } from '@chronolog/peer-session';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { createPageView } from '@tendriller/kit/helpers/page-view';
import { syncState, zeroRecordState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { mountDevices } from '@tendriller/kit/helpers/devices-view';
import { messageDelivery, watchAgentsPresence, type AgentFeed, type AgentLiveState } from '@tendriller/kit/helpers/agent-requests';
import {
  mountArtifacts, mountControls, mountData, mountDecisions, mountNow, mountTimeline, mountTodos, markZeroRecords, tickRelativeTimes,
  type SessionComponent, type SessionView,
} from '@tendriller/kit/ui/session-components';
import { deriveSessionView } from './domain.ts';

interface ReviewSnapshot {
  value: SessionView;
  stale?: boolean;
}

interface ReviewBucket {
  key: string;
  label: string;
  match: (point: SessionView['points'][number]) => boolean;
}

interface ChatHandle {
  focus?: () => void;
  close?: () => void;
}

type BrowserAttachment = Awaited<ReturnType<typeof openBrowserOwner>>;
type BrowserSession = BrowserAttachment['session'];
type SyncStatus = BrowserSession['status'];

// Tokens first, so nothing paints unstyled; the configured accent replaces theme-color below.
const design = adoptTokens(document);

const $ = (selector: string): HTMLElement => pageElement(selector);
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = (configuration.params ?? {}) as { title?: string; goal?: string; accent?: string; chat?: boolean };
const accentColor = [params.accent, configuration.theme_color].find(
  (c): c is string => typeof c === 'string' && /^#[0-9a-f]{3,8}$/iu.test(c.trim()),
);
if (accentColor) design.setAccent(accentColor.trim());
const profileId = browserProfileId(configuration.applicationId);
const { storage } = openPageStorage({ profileId });

if (params.title) { $('#page-title').textContent = params.title; document.title = params.title; }
$('#page-goal').textContent = params.goal ?? ''; $('#page-goal').hidden = !params.goal;
if (params.chat === false) $('#chat-tab').hidden = true;

let session: BrowserSession | undefined;
let attachment: BrowserAttachment | undefined;
let live: ReturnType<typeof createPageView<SessionView>>['live'] | undefined;
let devices: ReturnType<typeof mountDevices> | undefined;
let pageForks: ReturnType<typeof mountPageForks> | undefined;
let chat: ChatHandle | undefined;
let presence: ReturnType<typeof watchAgentsPresence> | undefined;
let closeTicker: (() => void) | undefined;
let sending: Promise<unknown> = Promise.resolve();
let syncStatus: SyncStatus | null = null;
let shown: ReviewSnapshot | null = null;
let viewProblem = false;

const command = (name: string, input: Record<string, unknown>): Promise<unknown> => {
  if (!session) return Promise.reject(Error('This device is still opening its local copy.'));
  const active = session;
  const run = sending.then(() => active.command(name, input, { operationId: `${name}-${crypto.randomUUID()}` }));
  sending = run.catch(() => {});
  return run;
};

/** Severity-grouped findings board driven directly by `view.points` and `point.meta.{severity,file}`. */
function mountFindingsBoard(container: HTMLElement): SessionComponent {
  const card = document.createElement('section');
  card.className = 'sc-card sc-card-findings';
  card.id = 'findings';
  card.setAttribute('aria-labelledby', 'findings-title');
  card.innerHTML = '<header class="sc-card-head"><h2 id="findings-title">Findings &amp; review notes</h2><p class="sc-card-meta" id="findings-meta"></p></header><div class="sc-card-body"><div class="rv-groups" id="findings-groups"></div><p class="sc-empty" data-empty="No findings recorded yet.">No findings recorded yet.</p></div>';
  container.append(card);
  const groupsEl = card.querySelector('#findings-groups') as HTMLElement;
  const metaEl = card.querySelector('#findings-meta') as HTMLElement;
  const emptyEl = card.querySelector('.sc-empty') as HTMLElement;
  let lastKey = '';
  const BUCKETS: ReviewBucket[] = [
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
      const p0Bucket = BUCKETS[0]!;
      const p1Bucket = BUCKETS[1]!;
      const p0Count = points.filter(p0Bucket.match).length;
      const p1Count = points.filter(p => !p0Bucket.match(p) && p1Bucket.match(p)).length;
      metaEl.textContent = points.length
        ? `${points.length} total${p0Count ? ` · ${p0Count} P0` : ''}${p1Count ? ` · ${p1Count} P1` : ''}`
        : '';
      const assigned = new Set<string>();
      const blocks: HTMLElement[] = [];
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
const mountInTab = (mounted: SessionComponent, tab: string): SessionComponent => {
  (mainCol.lastElementChild as HTMLElement).dataset.tab = tab;
  return mounted;
};
const components: SessionComponent[] = [
  mountInTab(mountData(mainCol, { title: 'Verdict & verification' }), 'now'),
  mountInTab(mountNow(mainCol), 'now'),
  mountInTab(mountFindingsBoard(mainCol), 'now'),
  mountInTab(mountDecisions(mainCol, {
    onDecide: ({ ref, decision, note }) =>
      command('agentDecide', { ...ref, decision, ...(note ? { note } : {}) }),
  }), 'now'),
  mountInTab(mountArtifacts(mainCol), 'now'),
  mountInTab(mountControls(mainCol, { onControl: (action: string) => command('sessionControl', { action }) }), 'now'),
  mountInTab(mountTodos(mainCol, { onToggle: (todo: { id: string }, done: boolean) => command('upsertTodo', { id: todo.id, state: done ? 'done' : 'pending' }) }), 'tasks'),
  mountInTab(mountTimeline(mainCol), 'activity'),
];

function renderSync(): void {
  if (!shown || viewProblem) return;
  const sync = syncState(syncStatus, { stale: shown.stale === true });
  $('#open-status').textContent = shown.stale ? 'Showing the copy saved on this device; refreshing…' : sync.text;
  $('#open-status').hidden = !$('#open-status').textContent;
  $('#open-status').dataset.sync = sync.kind;
  markZeroRecords(mainCol, zeroRecordState(syncStatus?.extensions?.history ?? null));
}

function render(snapshot: ReviewSnapshot): void {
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
function route({ focus = false }: { focus?: boolean } = {}): void {
  const hash = decodeURIComponent(location.hash.slice(1));
  const target = hash && !TABS.includes(hash) ? document.getElementById(hash) : null;
  const tab = TABS.includes(hash) ? hash : (target?.closest('[data-tab]') as HTMLElement | null)?.dataset.tab ?? 'now';
  document.body.dataset.view = tab;
  for (const link of document.querySelectorAll<HTMLElement>('.tabs a')) {
    link.setAttribute('aria-current', link.dataset.view === tab ? 'page' : 'false');
  }
  if (focus && tab === 'chat') chat?.focus?.();
}
window.addEventListener('hashchange', () => route({ focus: true }));

async function mountChat(): Promise<void> {
  if (params.chat === false) return;
  const column = $('#chat-column');
  const card = document.createElement('section');
  card.className = 'sc-card'; card.id = 'chat'; card.dataset.tab = 'chat'; card.setAttribute('aria-labelledby', 'chat-title');
  card.innerHTML = '<header class="sc-card-head"><h2 id="chat-title">Review discussion</h2><p class="sc-card-meta">Reaches the reviewer at its next step.</p></header><div class="sc-card-body"><div id="chat-mount"></div></div>';
  column.append(card);
  try {
    if (!window.tendril.chat) throw new Error('chat runtime unavailable');
    chat = window.tendril.chat.mount($('#chat-mount'), { title: params.title || 'Review chat' });
  } catch (error) {
    chat = mountFallbackChat($('#chat-mount'), error);
  }
}

function mountFallbackChat(container: HTMLElement, cause: unknown): ChatHandle {
  const wrap = document.createElement('div'); wrap.className = 'fallback-chat';
  wrap.innerHTML = '<p class="status-line" role="status"></p><ol aria-live="polite" aria-label="Messages"></ol><form><label class="skip" for="fallback-text">Message</label><textarea id="fallback-text" rows="1" maxlength="8000" placeholder="Discuss a finding or steer the review…"></textarea><button class="sc-button sc-primary" type="submit">Send</button></form>';
  container.append(wrap);
  const causeMessage = cause instanceof Error ? cause.message : 'unavailable';
  (wrap.querySelector('[role=status]') as HTMLElement).textContent = `The page chat is not loaded (${causeMessage}); this text chat still reaches the reviewer.`;
  const list = wrap.querySelector('ol') as HTMLOListElement;
  const text = wrap.querySelector('textarea') as HTMLTextAreaElement;
  const form = wrap.querySelector('form') as HTMLFormElement;
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = text.value.trim(); if (!value) return;
    void command('agentMessage', { channel: 'chat', to: [], text: value }).then(() => { text.value = ''; void refresh(); });
  });
  text.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); } });
  const deliveryLabels: Record<string, string> = { delivered: 'Delivered', seen: 'Seen', thinking: 'Working on it', answered: 'Answered' };
  const refresh = async (): Promise<void> => {
    if (!session) return;
    const feed = ((await session.query('agentFeed', null)) as { value: AgentFeed }).value;
    const mine = (session.identity as { publicKey?: string }).publicKey ?? '';
    list.replaceChildren(...feed.messages.slice(-200).map(message => {
      const li = document.createElement('li'); li.dataset.role = message.author === mine ? 'user' : 'agent';
      li.textContent = message.text;
      const meta = document.createElement('small');
      meta.textContent = message.author === mine ? (deliveryLabels[messageDelivery(message, feed)] ?? '') : 'Reviewer';
      li.append(meta);
      return li;
    }));
    list.scrollTop = list.scrollHeight;
  };
  const stop = new AbortController();
  void (async () => { try { await refresh(); for await (const _ of session!.changes({ signal: stop.signal })) await refresh(); } catch { /* closed */ } })();
  return { focus: () => text.focus(), close: () => stop.abort() };
}

const PRESENCE_TEXT: Record<string, string> = { online: 'Agent live', busy: 'Agent reviewing', offline: 'Agent offline', stopped: 'Agent paused', unknown: 'Standby' };
function watchPresence(): void {
  if (!session) return;
  const active = session;
  presence = watchAgentsPresence(active, {
    onChange(map: Record<string, AgentLiveState>) {
      window.tendril?.agents?.reportLiveStatus?.(map);
      const states = Object.entries(map).filter(([key]) => key !== active.identity.publicKey).map(([, value]) => value.state);
      const state = states.includes('busy') ? 'busy' : states.includes('online') ? 'online' : states.includes('stopped') ? 'stopped' : states.includes('offline') ? 'offline' : 'unknown';
      $('#agent-presence').dataset.state = state; $('#agent-presence').textContent = PRESENCE_TEXT[state] ?? 'Standby';
    },
  });
}

async function connect(): Promise<void> {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url), profileId, applicationId: configuration.applicationId, configuration, timeoutMs: 30_000,
      onRetry: ({ delayMs }) => { $('#connection').textContent = `Retrying in ${Math.ceil(delayMs / 1000)} s`; },
    });
    session = attachment.session;
    syncStatus = session.status ?? null;
    window.tendril.application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0]);
    window.tendril.signals.install(session.signals as unknown as Parameters<typeof window.tendril.signals.install>[0]);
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
    devices = mountDevices({
      root: $('#devices'), session, pageUrl: configuration.page_url, storage, configuration,
      onAttention: () => { const box = document.querySelector('#devices')?.closest('details'); if (box) { box.open = true; box.scrollIntoView({ block: 'center', behavior: 'smooth' }); } },
    });
    pageForks = mountPageForks({ root: $('#forks'), session, configuration });
    live = pageView.attach(session as unknown as Parameters<typeof pageView.attach>[0]);
    watchPresence();
    await mountChat();
    route();
    try { await live.ready({ timeoutMs: 30_000 }); } catch { /* onError explains */ }
    window.tendril.ready();
  } catch (error) {
    viewProblem = true; $('#open-status').hidden = false;
    $('#open-status').textContent = `This device could not open its local copy: ${error instanceof Error ? error.message : String(error)}.`;
  }
}

route();
closeTicker = tickRelativeTimes();
// The first paint, before the Worker opens: from the picture this device kept or the page's signers published
const pageView = createPageView(profileId, deriveSessionView as unknown as (view: LogReadView) => Promise<ReviewSnapshot['value']>, {
  render,
  onError: error => { viewProblem = true; $('#open-status').hidden = false; $('#open-status').textContent = `View not current: ${error instanceof Error ? error.message : String(error)}.`; },
});
live = pageView.live;
let shutDown = false;
function shutdown(): void {
  if (shutDown) return;
  shutDown = true;
  closeTicker?.(); chat?.close?.(); presence?.close?.(); live?.close(); devices?.close(); pageForks?.close();
  void attachment?.detach().catch(() => {});
}
window.addEventListener('pagehide', event => { if (event.persisted) void attachment?.suspend().catch(() => {}); else shutdown(); });
window.addEventListener('pageshow', event => { if (event.persisted) void attachment?.resume().catch(() => {}); });
window.tendril?.local?.onClose?.(shutdown);
void connect();
