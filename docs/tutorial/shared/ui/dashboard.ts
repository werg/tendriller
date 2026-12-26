// Full-duplex responsive dashboard shell and glanceable domain widgets.
// Mobile-first (1-col phone -> 2-col tablet -> 3/4-col desktop), zero external deps,
// dark/light adaptive, safe-area and --tendril-utility-height aware.
import type { ApplicationStatus } from '@tendriller/core/application';
import type { WakeLockLease } from '@tendriller/core/contract';
import { askButton, type AskContext } from './ask.ts';
import { useStyle } from './foundation.ts';

export type { ApplicationStatus };
export type Tone = 'ok' | 'warn' | 'alert' | (string & {});
export interface ParticipationStatus {
  phase?: string;
  error?: unknown;
}
/** `true` for the built-in "Ask" button, `false` for none, or your own handler. */
export type AskOption = boolean | ((context: AskContext) => unknown);

export interface DashboardShellOptions {
  title?: string;
  subtitle?: string;
  session?: { readonly status?: ApplicationStatus | null; onStatus?(listener: (status: ApplicationStatus) => void): () => void } | null;
  /** Optional separate participation controller (its phase and error describe reconnecting); never a session property. */
  participation?: { readonly status?: ParticipationStatus | null; onStatus?(listener: (status: ParticipationStatus) => void): () => void } | null;
  runtime?: Partial<Pick<Window['tendril'], 'sensors' | 'on'>> | null;
  keepAwakeToggle?: boolean;
  onRefresh?: (() => unknown) | null;
}

export interface MetricCardOptions<V extends number | string | null = number> {
  title?: string;
  unit?: string;
  format?: (value: V) => string;
  historyLimit?: number;
  staleAfterMs?: number;
  ask?: AskOption;
}

export interface MetricUpdate<V extends number | string | null = number> {
  value?: V;
  delta?: string;
  detail?: string;
  tone?: Tone;
  history?: readonly number[];
  fetchedAtMs?: number;
}

export interface FeedItem {
  title?: string;
  detail?: string;
  badge?: string;
  tone?: Tone;
}

export interface FeedListCardOptions {
  title?: string;
  emptyText?: string;
  maxItems?: number;
  ask?: AskOption;
}

export interface FeedbackCardOptions {
  title?: string;
  prompt?: string;
  choices?: readonly (string | { label: string; value: string })[];
  allowNote?: boolean;
  submitLabel?: string;
  onSubmit?: (feedback: { choice: string | null; note: string }) => unknown;
}

const STYLE = String.raw`
.td-shell{color:var(--ds-ink);font:15px/1.5 var(--ds-font);max-width:80rem;margin:0 auto;padding:1.5rem clamp(.75rem,3vw,1.75rem) calc(5rem + var(--tendril-utility-height,54px));display:flex;flex-direction:column;gap:1.25rem}
.td-shell *{box-sizing:border-box}
.td-header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:.75rem 1rem}
.td-title-wrap{min-width:0}
.td-title{margin:0;font-size:clamp(1.35rem,2.6vw,1.75rem);font-weight:680;line-height:1.15;letter-spacing:-.03em}
.td-subtitle{margin:.2rem 0 0;font-size:.88rem;color:var(--ds-muted)}
.td-pills{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem}
.td-pill{display:inline-flex;align-items:center;gap:.4rem;min-height:1.9rem;padding:.2rem .72rem;border-radius:999px;font-size:.78rem;font-weight:560;color:var(--ds-muted);background:var(--ds-surface);box-shadow:inset 0 0 0 1px var(--ds-line);font-variant-numeric:tabular-nums}
.td-dot{width:.45rem;height:.45rem;border-radius:50%;background:var(--ds-faint);flex:none}
.td-pill[data-tone="ok"] .td-dot{background:var(--ds-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ds-ok) 18%,transparent)}
.td-pill[data-tone="warn"] .td-dot{background:var(--ds-warn)}
.td-pill[data-tone="alert"] .td-dot{background:var(--ds-danger)}
.td-btn{display:inline-flex;align-items:center;gap:.35rem;font:inherit;font-size:.8rem;font-weight:560;color:var(--ds-ink);background:var(--ds-surface);border:0;border-radius:999px;min-height:1.9rem;padding:.2rem .75rem;cursor:pointer;box-shadow:inset 0 0 0 1px var(--ds-line-strong);touch-action:manipulation;transition:background .15s}
.td-btn:hover:not(:disabled){background:var(--ds-surface-2)}
.td-btn.primary,.td-btn[aria-pressed="true"]{background:var(--ds-accent);color:var(--ds-on-accent);box-shadow:none}
.td-btn:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px}
.td-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(17.5rem,100%),1fr));gap:.875rem;align-items:stretch}
.td-card{position:relative;background:var(--ds-surface);border:1px solid var(--ds-line);border-radius:var(--ds-r-lg);padding:1.05rem 1.15rem;display:flex;flex-direction:column;gap:.55rem;min-width:0;box-shadow:var(--ds-sheen),var(--ds-shadow-sm);transition:opacity .2s,border-color .2s,box-shadow .2s,transform .16s var(--ds-ease)}
.td-card:hover{border-color:color-mix(in srgb,var(--ds-accent) 30%,var(--ds-line-strong));box-shadow:var(--ds-sheen),var(--ds-shadow);transform:translateY(-1px)}
.td-card[data-stale="true"]{opacity:.7}
.td-card[data-tone="warn"]{box-shadow:inset 0 3px 0 var(--ds-warn),var(--ds-shadow-sm)}
.td-card[data-tone="alert"]{box-shadow:inset 0 3px 0 var(--ds-danger),var(--ds-shadow-sm)}
.td-card-head{display:flex;align-items:center;justify-content:space-between;gap:.5rem;min-height:1.85rem}
.td-card-title{margin:0;font-size:.85rem;font-weight:560;color:var(--ds-muted);letter-spacing:0}
.td-card-head .ds-ask{margin:-.2rem -.45rem -.2rem 0}
.td-metric-row{display:flex;align-items:baseline;gap:.4rem .5rem;flex-wrap:wrap}
.td-metric-value{font-size:2.25rem;font-weight:650;line-height:1.05;letter-spacing:-.035em;font-variant-numeric:tabular-nums}
.td-metric-unit{font-size:.95rem;font-weight:500;color:var(--ds-muted)}
.td-delta{align-self:center;font-size:.75rem;font-weight:600;padding:.1rem .45rem;border-radius:var(--ds-r-xs);background:var(--ds-ok-soft);color:var(--ds-ok);font-variant-numeric:tabular-nums}
.td-delta[data-sign="down"]{background:var(--ds-danger-soft);color:var(--ds-danger)}
.td-spark{width:100%;height:44px;display:block;overflow:visible;color:var(--ds-accent)}
.td-spark .area{fill:currentColor;opacity:.1;stroke:none}
.td-card-foot{margin-top:auto;display:flex;align-items:center;justify-content:space-between;gap:.5rem;font-size:.76rem;color:var(--ds-faint);padding-top:.25rem}
.td-list{list-style:none;margin:0 -.35rem;padding:0;display:flex;flex-direction:column}
.td-list-item{display:flex;align-items:flex-start;justify-content:space-between;gap:.5rem;padding:.5rem .35rem;border-radius:var(--ds-r-sm);font-size:.87rem}
.td-list-item+.td-list-item{border-top:1px solid var(--ds-line)}
.td-list-item:hover{background:var(--ds-surface-2)}
.td-list-item strong{font-weight:560}
.td-list-item .ds-ask{flex:none;opacity:.7}.td-list-item:hover .ds-ask,.td-list-item:focus-within .ds-ask{opacity:1}
@media(hover:none){.td-list-item .ds-ask{opacity:1}}
.td-badge{display:inline-block;padding:.08rem .5rem;border-radius:999px;font-size:.72rem;font-weight:600;background:var(--ds-surface-2);color:var(--ds-muted);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-line-strong) 50%,transparent)}
.td-badge[data-tone="ok"]{background:var(--ds-ok-soft);color:var(--ds-ok);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-ok) 18%,transparent)}
.td-badge[data-tone="warn"]{background:var(--ds-warn-soft);color:var(--ds-warn);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-warn) 22%,transparent)}
.td-badge[data-tone="alert"]{background:var(--ds-danger-soft);color:var(--ds-danger);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-danger) 20%,transparent)}
.td-chips{display:flex;flex-wrap:wrap;gap:.375rem}
.td-chip{font:inherit;font-size:.84rem;font-weight:560;padding:.35rem .82rem;border-radius:999px;border:0;background:var(--ds-surface);color:var(--ds-ink);box-shadow:inset 0 0 0 1px var(--ds-line-strong),var(--ds-shadow-sm);cursor:pointer;min-height:2.25rem;transition:background .15s,box-shadow .15s}
.td-chip:hover:not(:disabled){background:var(--ds-surface-2);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 40%,var(--ds-line-strong))}
.td-chip[aria-pressed="true"]{background:var(--ds-accent);color:var(--ds-on-accent);box-shadow:0 2px 8px -3px color-mix(in srgb,var(--ds-accent) 55%,transparent)}
.td-note{width:100%;min-height:4rem;padding:.55rem .75rem;border:1px solid var(--ds-line-strong);border-radius:var(--ds-r-sm);background:var(--ds-surface);color:var(--ds-ink);font:inherit;font-size:.9rem;resize:vertical}
.td-note:focus{outline:none;border-color:var(--ds-accent);box-shadow:0 0 0 3px var(--ds-ring)}
@media(max-width:600px){.td-shell{padding-top:1rem}.td-metric-value{font-size:1.9rem}}
`;

const ensureStyles = () => useStyle('tendril-dashboard-style', STYLE);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatAge(fetchedAtMs: number | null | undefined): string {
  if (!fetchedAtMs) return 'Waiting for data…';
  const sec = Math.max(0, Math.round((Date.now() - fetchedAtMs) / 1000));
  if (sec < 5) return 'Updated just now';
  if (sec < 60) return `Updated ${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `Updated ${min}m ago`;
  return `Updated ${Math.round(min / 60)}h ago`;
}

function renderSparklineSvg(values: readonly number[]): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'td-spark');
  svg.setAttribute('viewBox', '0 0 160 40');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (nums.length < 2) return svg;
  const min = Math.min(...nums), max = Math.max(...nums);
  const span = max - min || 1;
  const points = nums.map((v, i) => {
    const x = (i / (nums.length - 1)) * 160;
    const y = 36 - ((v - min) / span) * 30;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const area = document.createElementNS(svgNS, 'polygon');
  area.setAttribute('class', 'area');
  area.setAttribute('points', `0,40 ${points} 160,40`);
  const poly = document.createElementNS(svgNS, 'polyline');
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', 'currentColor');
  poly.setAttribute('stroke-width', '2');
  poly.setAttribute('stroke-linecap', 'round');
  poly.setAttribute('stroke-linejoin', 'round');
  poly.setAttribute('points', points);
  svg.append(area, poly);
  return svg;
}

/**
 * Responsive dashboard shell with connection/agent status pills, refresh trigger,
 * and a multi-column card grid.
 */
export function mountDashboardShell(
  container: Element,
  {
    title = 'Dashboard',
    subtitle = '',
    session = null,
    participation = null,
    runtime = null,
    keepAwakeToggle = false,
    onRefresh = null,
  }: DashboardShellOptions = {},
) {
  ensureStyles();
  const shell = el('div', 'td-shell');
  const header = el('header', 'td-header');
  const titleWrap = el('div', 'td-title-wrap');
  const h1 = el('h1', 'td-title', title);
  const sub = el('p', 'td-subtitle', subtitle);
  sub.hidden = !subtitle;
  titleWrap.append(h1, sub);

  const pills = el('div', 'td-pills');
  const connPill = el('span', 'td-pill');
  const connDot = el('span', 'td-dot');
  const connLabel = el('span', undefined, 'Connecting…');
  connPill.append(connDot, connLabel);

  const agentPill = el('span', 'td-pill');
  const agentDot = el('span', 'td-dot');
  const agentLabel = el('span', undefined, 'Agent ready');
  agentPill.append(agentDot, agentLabel);

  const freshLabel = el('span', 'td-pill', 'Waiting…');
  pills.append(connPill, agentPill, freshLabel);

  if (typeof onRefresh === 'function') {
    const refreshBtn = el('button', 'td-btn', 'Refresh');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', () => { void onRefresh(); });
    pills.append(refreshBtn);
  }
  let wakeLease: WakeLockLease | null = null;
  let offWakeStop = () => {};
  if (keepAwakeToggle && runtime?.sensors?.wakeLock) {
    const awakeBtn = el('button', 'td-btn', 'Keep awake');
    awakeBtn.type = 'button';
    awakeBtn.setAttribute('aria-pressed', 'false');
    const setPressed = (active: boolean) => {
      awakeBtn.setAttribute('aria-pressed', String(active));
      awakeBtn.classList.toggle('primary', active);
      awakeBtn.textContent = active ? 'Awake: On' : 'Keep awake';
    };
    offWakeStop = runtime.on?.('sensors_stopped', () => { wakeLease = null; setPressed(false); }) ?? (() => {});
    awakeBtn.addEventListener('click', () => {
      if (wakeLease) {
        const prev = wakeLease;
        wakeLease = null;
        setPressed(false);
        void prev.release();
        return;
      }
      // Call synchronously inside click handler to preserve user gesture.
      void runtime.sensors?.wakeLock?.({ label: 'Keep dashboard awake', autoReacquire: true }).then(lease => {
        if (!lease.supported) { setPressed(false); return; }
        wakeLease = lease;
        setPressed(true);
      }).catch(() => setPressed(false));
    });
    pills.append(awakeBtn);
  }
  header.append(titleWrap, pills);

  const grid = el('div', 'td-grid');
  shell.append(header, grid);
  container.append(shell);

  const setStatus = (tone: Tone, label: string) => {
    connPill.dataset.tone = tone;
    connLabel.textContent = label;
  };
  const setAgentStatus = (tone: Tone, label: string) => {
    agentPill.dataset.tone = tone;
    agentLabel.textContent = label;
  };
  const setFreshness = (text: string) => {
    freshLabel.textContent = text;
  };

  // The public session says whether it reaches the host (`online`) and how many devices it is linked to
  // directly (`connectedPeers`), not who is there. A separately supplied participation controller adds
  // reconnect phase and error.
  let offParticipation = () => {};
  if (session?.onStatus) {
    let sessionStatus = session.status ?? null, linkStatus = participation?.status ?? null;
    const apply = () => {
      const peers = sessionStatus?.connectedPeers ?? 0;
      if (peers > 0) setStatus('ok', `Live · direct to ${peers} device${peers === 1 ? '' : 's'}`);
      else if (sessionStatus?.online === true) setStatus('ok', 'Live');
      else if (linkStatus?.phase === 'connecting' || linkStatus?.phase === 'recovering') setStatus('warn', 'Reconnecting…');
      else setStatus('alert', linkStatus?.error ? `Offline (${linkStatus.error})` : 'Offline');
    };
    apply();
    const offSession = session.onStatus(status => { sessionStatus = status; apply(); });
    const offLink = participation?.onStatus?.(status => { linkStatus = status; apply(); }) ?? (() => {});
    offParticipation = () => { offSession(); offLink(); };
  }

  return Object.freeze({
    element: shell,
    grid,
    setStatus,
    setAgentStatus,
    setFreshness,
    addCard(node: Element) { grid.append(node); return node; },
    close() { offParticipation(); offWakeStop(); void wakeLease?.release(); wakeLease = null; shell.remove(); },
  });
}

/**
 * Glanceable KPI card: value, delta, sparkline, freshness, and an "Ask" button that opens the page
 * chat about this card (`{ label: title, data: { value, unit, delta, detail, history, updatedAt } }`).
 * `ask: false` drops the button; `ask: context => …` hands the context to your own handler.
 */
export function mountMetricCard<V extends number | string | null = number>(
  container: Element,
  {
    title,
    unit = '',
    format = (v: V) => (typeof v === 'number' ? v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(v ?? '—')),
    historyLimit = 24,
    staleAfterMs = 60_000,
    ask = true,
  }: MetricCardOptions<V> = {},
) {
  ensureStyles();
  const card = el('article', 'td-card');
  const head = el('div', 'td-card-head');
  const titleNode = el('h2', 'td-card-title', title || 'Metric');
  head.append(titleNode);
  let history: number[] = [];
  let latest: MetricUpdate<V> | null = null;
  let fetchedAtMs: number | null = null;
  const context = (): AskContext => ({
    label: title || 'Metric',
    data: {
      value: latest?.value ?? null, unit: unit || undefined, delta: latest?.delta, detail: latest?.detail,
      tone: latest?.tone, history: history.slice(-historyLimit), updatedAt: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null,
    },
  });
  if (ask) head.append(askButton(context, { title: `Ask about ${title || 'this metric'}`, onAsk: typeof ask === 'function' ? ask : null }));
  const row = el('div', 'td-metric-row');
  const valNode = el('span', 'td-metric-value', '—');
  const unitNode = el('span', 'td-metric-unit', unit);
  const deltaNode = el('span', 'td-delta');
  deltaNode.hidden = true;
  row.append(valNode, unitNode, deltaNode);

  const sparkSlot = el('div');
  const detailNode = el('div', 'td-subtitle');
  detailNode.hidden = true;
  const foot = el('div', 'td-card-foot');
  const ageNode = el('span', undefined, 'Waiting for data…');
  foot.append(ageNode);
  card.append(head, row, sparkSlot, detailNode, foot);
  container.append(card);

  const refreshAge = () => {
    ageNode.textContent = formatAge(fetchedAtMs);
    card.dataset.stale = String(Boolean(fetchedAtMs && Date.now() - fetchedAtMs > staleAfterMs));
  };
  const ageTimer = setInterval(refreshAge, 5_000);

  return Object.freeze({
    element: card,
    update(next: MetricUpdate<V> = {}) {
      latest = next;
      if (next.value !== undefined) {
        valNode.textContent = format(next.value);
        if (typeof next.value === 'number' && Number.isFinite(next.value) && !Array.isArray(next.history)) {
          history.push(next.value);
          if (history.length > historyLimit) history = history.slice(-historyLimit);
        }
      }
      if (Array.isArray(next.history)) history = next.history.slice(-historyLimit);
      if (next.delta) {
        deltaNode.textContent = next.delta;
        deltaNode.dataset.sign = String(next.delta).trim().startsWith('-') ? 'down' : 'up';
        deltaNode.hidden = false;
      } else {
        deltaNode.hidden = true;
      }
      if (next.detail) { detailNode.textContent = next.detail; detailNode.hidden = false; }
      else detailNode.hidden = true;
      if (next.tone) card.dataset.tone = next.tone;
      else delete card.dataset.tone;
      fetchedAtMs = next.fetchedAtMs ?? Date.now();
      sparkSlot.replaceChildren(renderSparklineSvg(history));
      refreshAge();
    },
    setError(message: string) {
      card.dataset.tone = 'alert';
      detailNode.textContent = String(message || 'Feed unavailable');
      detailNode.hidden = false;
    },
    close() { clearInterval(ageTimer); card.remove(); },
  });
}

/**
 * Glanceable live list card (alerts, jobs, logs, sensors). Each item gets an "Ask" button that opens
 * the page chat about it (`{ label: "<card>: <item>", data: item }`); `ask` works as on the metric card.
 */
export function mountFeedListCard(
  container: Element,
  {
    title = 'Live activity',
    emptyText = 'No items yet.',
    maxItems = 12,
    ask = true,
  }: FeedListCardOptions = {},
) {
  ensureStyles();
  const card = el('article', 'td-card');
  const head = el('div', 'td-card-head');
  head.append(el('h2', 'td-card-title', title));
  const list = el('ul', 'td-list');
  const empty = el('p', 'td-subtitle', emptyText);
  const foot = el('div', 'td-card-foot');
  const ageNode = el('span', undefined, 'Waiting for data…');
  foot.append(ageNode);
  card.append(head, list, empty, foot);
  container.append(card);

  return Object.freeze({
    element: card,
    update(items: readonly FeedItem[] = [], { fetchedAtMs = Date.now() }: { fetchedAtMs?: number } = {}) {
      list.replaceChildren();
      const slice = items.slice(0, maxItems);
      empty.hidden = slice.length > 0;
      for (const item of slice) {
        const li = el('li', 'td-list-item');
        const body = el('div');
        if (item.badge) {
          const badge = el('span', 'td-badge', item.badge);
          if (item.tone) badge.dataset.tone = item.tone;
          body.append(badge, document.createTextNode(' '));
        }
        body.append(el('strong', undefined, item.title || String(item)));
        if (item.detail) body.append(el('div', 'td-subtitle', item.detail));
        li.append(body);
        if (ask) {
          const label = `${title}: ${item.title || String(item)}`.slice(0, 120);
          li.append(askButton({ label, data: item }, { title: `Ask about ${item.title || 'this item'}`, onAsk: typeof ask === 'function' ? ask : null }));
        }
        list.append(li);
      }
      ageNode.textContent = formatAge(fetchedAtMs);
    },
    close() { card.remove(); },
  });
}

/** 1-tap user-to-agent feedback & decision card (choice chips + optional note). */
export function mountFeedbackCard(
  container: Element,
  {
    title = 'Quick feedback',
    prompt = 'Guide the agent',
    choices = ['Looks good', 'Investigate', 'Pause'],
    allowNote = true,
    submitLabel = 'Send feedback',
    onSubmit,
  }: FeedbackCardOptions = {},
) {
  ensureStyles();
  const card = el('article', 'td-card');
  card.append(el('h2', 'td-card-title', title), el('p', 'td-subtitle', prompt));
  const chips = el('div', 'td-chips');
  let selected: string | null = null;
  let hasSelection = false;
  let submitting = false;
  const chipButtons = choices.map(choice => {
    const label = typeof choice === 'string' ? choice : choice.label;
    const value = typeof choice === 'string' ? choice : choice.value;
    const b = el('button', 'td-chip', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', () => {
      if (submitting) return;
      selected = value;
      hasSelection = true;
      for (const other of chipButtons) other.setAttribute('aria-pressed', String(other === b));
      if (!allowNote && typeof onSubmit === 'function') void submit();
    });
    chips.append(b);
    return b;
  });
  card.append(chips);

  const note = el('textarea', 'td-note');
  note.placeholder = 'Optional note for the agent…';
  note.setAttribute('aria-label', 'Note for the agent');
  note.hidden = !allowNote;
  const foot = el('div', 'td-card-foot');
  const status = el('span');
  status.setAttribute('role', 'status');
  const send = el('button', 'td-btn primary', submitLabel);
  send.type = 'button';
  send.hidden = !allowNote;
  foot.append(status, send);
  card.append(note, foot);
  container.append(card);

  const submit = async () => {
    if (submitting) return;
    if (typeof onSubmit !== 'function') {
      status.textContent = 'Feedback is not connected.';
      return;
    }
    if (!hasSelection && !note.value.trim()) {
      status.textContent = 'Pick a choice or add a note first.';
      return;
    }
    submitting = true;
    send.disabled = true;
    note.disabled = true;
    for (const b of chipButtons) b.disabled = true;
    status.textContent = 'Sending…';
    try {
      await onSubmit({ choice: selected, note: note.value.trim() });
      note.value = '';
      selected = null;
      hasSelection = false;
      for (const b of chipButtons) b.setAttribute('aria-pressed', 'false');
      status.textContent = 'Feedback sent.';
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Failed to send feedback.';
    } finally {
      submitting = false;
      send.disabled = false;
      note.disabled = false;
      for (const b of chipButtons) b.disabled = false;
    }
  };
  send.addEventListener('click', () => { void submit(); });

  return Object.freeze({
    element: card,
    close() { card.remove(); },
  });
}
