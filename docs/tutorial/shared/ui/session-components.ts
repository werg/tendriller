// Components for session companion pages. Each `mount*` takes a container and returns
// `{ update(view, context) }`; feed it the coherent `sessionView` snapshot
// (shared/helpers/session-companion.ts) and it renders only when its own slice changed, so
// focus, scroll and unsent drafts survive updates. Actions are injected callbacks; the
// components never create sessions or sign operations themselves.
import type { AskPromptSpec, SessionDecision, SessionItemMeta, SessionTodo, SessionView } from '../helpers/session-companion.ts';
import { formatValue, renderBurndown, renderChart, renderSparkline } from './charts.ts';
import { useStyle } from './foundation.ts';
import { promptInput, promptPick } from './palette.ts';
import type { PaletteItem } from './palette.ts';

export type { SessionView, SessionTodo, SessionDecision, SessionItemMeta, AskPromptSpec };

export interface DecisionOptions {
  onDecide: (input: { ref: SessionDecision['ref']; decision: string; note?: string }) => unknown;
  hideWhenEmpty?: boolean;
}

/** What every `mount*` returns. */
export interface SessionComponent {
  update(view: SessionView): unknown;
}

export const COMPONENTS = Object.freeze(['now', 'data', 'controls', 'decisions', 'todos', 'burndown', 'points', 'timeline', 'metrics', 'charts', 'artifacts', 'chat']);

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string | number | null, className?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
};

// A component's zero-record line. It keeps its own text (`data-empty`) for `markZeroRecords`.
const emptyNote = (text: string) => { const node = el('p', text, 'sc-empty'); node.dataset.empty = text; return node; };

const button = (text: string, onClick: (event: MouseEvent) => unknown, className = 'sc-button') => {
  const node = el('button', text, className); node.type = 'button';
  node.addEventListener('click', onClick); return node;
};

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function ago(at: number, now = Date.now()): string {
  if (!Number.isFinite(at)) return '';
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), 'hour');
  return relative.format(Math.round(seconds / 86400), 'day');
}

const timeEl = (at: number) => {
  const node = el('time', ago(at));
  node.dateTime = new Date(at).toISOString();
  node.title = new Date(at).toLocaleString();
  node.dataset.at = String(at);
  return node;
};

/** Only http(s) and in-page links become anchors; anything else renders as text. */
const safeHref = (value: unknown): string | null => {
  try {
    const url = new URL(String(value), location.href);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
};

const humanizeKey = (key: unknown): string => {
  const t = String(key).replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return t[0] ? t[0].toUpperCase() + t.slice(1) : t;
};

const humanizeOption = (value: unknown): string => {
  const t = String(value).replace(/[-_]+/g, ' ').trim();
  return t[0] ? t[0].toUpperCase() + t.slice(1) : t;
};

/** A readable rendering of any JSON value: never raw JSON in front of a person. */
function friendly(value: unknown, depth = 0): HTMLElement {
  if (value === null || value === undefined || value === '') return el('span', '—', 'sc-muted');
  if (typeof value === 'boolean') return el('span', value ? 'Yes' : 'No');
  if (typeof value === 'number') return el('span', formatValue(value));
  if (typeof value !== 'object') {
    const href = /^https?:\/\//.test(String(value)) ? safeHref(value) : null;
    if (href) {
      const a = el('a', String(value).replace(/^https?:\/\//, ''));
      a.href = href; a.target = '_blank'; a.rel = 'noopener';
      return a;
    }
    return el('span', String(value));
  }
  if (depth > 2) return el('span', Array.isArray(value) ? `${value.length} items` : `${Object.keys(value).length} fields`, 'sc-muted');
  if (Array.isArray(value)) {
    if (value.every(item => item === null || typeof item !== 'object')) return el('span', value.map(item => (item === true ? 'Yes' : item === false ? 'No' : String(item ?? '—'))).join(' · '));
    const ul = el('ul', undefined, 'sc-data-list');
    for (const item of value.slice(0, 50)) { const li = el('li'); li.append(friendly(item, depth + 1)); ul.append(li); }
    return ul;
  }
  const dl = el('dl', undefined, depth ? 'sc-kv sc-kv-nested' : 'sc-kv');
  for (const [k, v] of Object.entries(value)) { const dd = el('dd'); dd.append(friendly(v, depth + 1)); dl.append(el('dt', humanizeKey(k)), dd); }
  return dl;
}

function severityTone(raw: unknown): 'crit' | 'warn' | 'ok' | 'neutral' {
  const s = String(raw ?? '').trim().toLowerCase();
  if (/^(p0|blocker|critical|fail|failed|error)$/.test(s)) return 'crit';
  if (/^(p1|high|warn|warning|changes_requested)$/.test(s)) return 'warn';
  if (/^(p2|medium|ok|pass|passed|approved|low|info)$/.test(s)) return 'ok';
  return 'neutral';
}

function appendMetaChips(container: Element, meta: SessionItemMeta): void {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return;
  const chips: HTMLElement[] = [];
  if (meta.severity !== undefined && meta.severity !== '') {
    const chip = el('span', String(meta.severity).toUpperCase(), 'sc-chip sc-chip-sev');
    chip.dataset.tone = severityTone(meta.severity);
    chips.push(chip);
  }
  if (meta.file !== undefined && meta.file !== '') {
    chips.push(el('code', String(meta.file), 'sc-chip sc-chip-file'));
  }
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'severity' || k === 'file' || v === null || v === undefined || v === '') continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      chips.push(el('span', `${humanizeKey(k)}: ${typeof v === 'boolean' ? (v ? 'yes' : 'no') : v}`, 'sc-chip'));
    }
  }
  if (!chips.length) return;
  const row = el('div', undefined, 'sc-meta-row');
  row.append(...chips);
  container.append(row);
}

function section(container: Element, { id, title, hint }: { id: string; title: string; hint?: string }) {
  const node = el('section', undefined, `sc-card sc-card-${id}`);
  node.id = id; node.setAttribute('aria-labelledby', `${id}-title`);
  const head = el('header', undefined, 'sc-card-head');
  const h = el('h2', title); h.id = `${id}-title`;
  head.append(h);
  const meta = el('p', hint ?? '', 'sc-card-meta'); head.append(meta);
  const body = el('div', undefined, 'sc-card-body');
  node.append(head, body);
  container.append(node);
  return { node, body, meta, setHidden: (hidden: boolean) => { node.hidden = hidden; } };
}

/** Re-render `render` only when `key(view)` changes; keep the focused control's id focused. */
function keyed<A extends unknown[]>(render: (...args: A) => void) {
  let last: string | undefined;
  return (signature: string, ...args: A): boolean => {
    if (signature === last) return false;
    last = signature;
    const focused = document.activeElement?.id;
    render(...args);
    if (focused && document.activeElement?.id !== focused) document.getElementById(focused)?.focus({ preventScroll: true });
    return true;
  };
}

const PHASE_LABELS: Record<string, string> = {
  starting: 'Starting', working: 'Working', waiting: 'Waiting for you',
  blocked: 'Blocked', paused: 'Paused', done: 'Done', ended: 'Session ended',
};

/** What is happening now: status text, phase, progress and freshness. */
export function mountNow(container: Element): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'now', title: 'Now' });
  const phase = el('span', '', 'sc-phase'), text = el('p', '', 'sc-now-text'), detail = el('p', '', 'sc-now-detail');
  const bar = el('div', undefined, 'sc-progress'), fill = el('span');
  bar.append(fill); bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Session progress');
  bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
  const progressText = el('p', '', 'sc-progress-text');
  card.body.append(phase, text, detail, bar, progressText);
  card.body.setAttribute('aria-live', 'polite');
  const render = keyed((view: SessionView) => {
    const status = view.status;
    const ended = view.session?.state === 'ended';
    const key = ended ? 'ended' : status?.phase ?? 'starting';
    phase.textContent = PHASE_LABELS[key] ?? key; phase.dataset.phase = key;
    text.textContent = status?.text ?? 'Waiting for the agent’s first update.';
    detail.textContent = status?.detail ?? ''; detail.hidden = !status?.detail;
    const fraction = status?.progress ?? (view.progress.totalPoints ? view.progress.points / view.progress.totalPoints : null);
    bar.hidden = fraction === null; fill.style.width = `${Math.round((fraction ?? 0) * 100)}%`;
    bar.setAttribute('aria-valuenow', String(Math.round((fraction ?? 0) * 100)));
    progressText.textContent = view.progress.total ? `${view.progress.done} of ${view.progress.total} tasks done` : '';
    progressText.hidden = !progressText.textContent;
    card.meta.replaceChildren(...(status?.at ? [document.createTextNode('Updated '), timeEl(status.at)] : []));
  });
  return { update: view => render(JSON.stringify([view.status, view.session?.state, view.progress]), view) };
}

/** Structured domain JSON written via `tendril session data set <key> <json>`. Hidden when empty. */
export function mountData(container: Element, { title = 'Summary & checks' }: { title?: string } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'data', title });
  const grid = el('div', undefined, 'sc-data-stack');
  card.body.append(grid);
  const renderCheckItem = (input: unknown) => {
    const item = typeof input === 'object' && input !== null
      ? (input as { status?: unknown; pass?: unknown; name?: unknown; label?: unknown; detail?: unknown; duration?: unknown })
      : undefined;
    const row = el('div', undefined, 'sc-check-pill');
    const raw = item?.status ?? (item?.pass === true ? 'pass' : item?.pass === false ? 'fail' : 'info');
    const norm = String(raw).toLowerCase();
    const tone = /^(pass|passed|ok|green|done|true)$/.test(norm) ? 'ok'
      : /^(fail|failed|error|red|blocked|false)$/.test(norm) ? 'crit'
      : /^(warn|warning|pending|running|skip|skipped)$/.test(norm) ? 'warn' : 'neutral';
    row.dataset.tone = tone;
    row.append(el('span', tone === 'ok' ? '✓' : tone === 'crit' ? '✕' : '•', 'sc-check-mark'));
    row.append(el('span', String(item?.name ?? item?.label ?? 'Check'), 'sc-check-name'));
    if (item?.detail || item?.duration) row.append(el('span', String(item.detail ?? item.duration), 'sc-check-detail'));
    return row;
  };
  const render = keyed((view: SessionView) => {
    const data = view.data ?? {};
    const keys = Object.keys(data);
    card.setHidden(keys.length === 0);
    if (!keys.length) return;
    const nodes: HTMLElement[] = [];
    if (data.verdict && typeof data.verdict === 'object') {
      const v = data.verdict as Record<string, unknown>;
      const statusText = String(v.label ?? v.status ?? 'Status').replace(/_/g, ' ');
      const tone = severityTone(v.tone ?? v.status);
      const box = el('div', undefined, 'sc-verdict');
      box.dataset.tone = tone;
      const head = el('div', undefined, 'sc-verdict-head');
      head.append(el('span', statusText, 'sc-verdict-badge'));
      if (v.scope || v.branch || v.sha) head.append(el('code', String(v.scope ?? v.branch ?? v.sha), 'sc-chip sc-chip-file'));
      box.append(head);
      if (v.summary) box.append(el('p', String(v.summary), 'sc-verdict-summary'));
      const stats = Object.entries(v).filter(([k, val]) => !['status', 'label', 'tone', 'summary', 'scope', 'branch', 'sha'].includes(k) && (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'));
      if (stats.length) {
        const metaRow = el('div', undefined, 'sc-meta-row');
        for (const [k, val] of stats) metaRow.append(el('span', `${humanizeKey(k)}: ${typeof val === 'boolean' ? (val ? 'yes' : 'no') : val}`, 'sc-chip'));
        box.append(metaRow);
      }
      nodes.push(box);
    }
    if (Array.isArray(data.checks) && data.checks.length) {
      const wrap = el('div', undefined, 'sc-checks-grid');
      for (const item of data.checks) wrap.append(renderCheckItem(item));
      nodes.push(wrap);
    }
    const others = keys.filter(k => k !== 'verdict' && k !== 'checks');
    for (const key of others) {
      const value = data[key];
      const block = el('div', undefined, 'sc-data-block');
      block.append(el('h3', humanizeKey(key), 'sc-data-key'));
      if (Array.isArray(value) && value.length && value.every(item => item && typeof item === 'object' && ('pass' in item || 'status' in item))) {
        const wrap = el('div', undefined, 'sc-checks-grid');
        for (const item of value) wrap.append(renderCheckItem(item));
        block.append(wrap);
      } else {
        const wrap = el('div', undefined, 'sc-detail');
        wrap.append(friendly(value));
        block.append(wrap);
      }
      nodes.push(block);
    }
    grid.replaceChildren(...nodes);
  });
  return { update: view => render(JSON.stringify(view.data ?? {}), view) };
}

/** Remote-control quick actions. `onControl(action)` signs a `sessionControl` message. */
export function mountControls(
  container: Element,
  { onControl, onConfirm }: { onControl: (action: string) => unknown; onConfirm?: (message: string) => unknown },
): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'controls', title: 'Steer the agent', hint: 'Reaches the agent at its next step.' });
  const row = el('div', undefined, 'sc-actions');
  const status = el('p', '', 'sc-action-status'); status.setAttribute('role', 'status');
  const send = async (action: string, label: string) => {
    try { status.textContent = `Sending “${label}”…`; await onControl(action); status.textContent = `Sent “${label}”. It reaches the agent at its next step.`; }
    catch (error) { status.textContent = `Not sent: ${error instanceof Error ? error.message : String(error)}`; }
  };
  let paused = false;
  const ask = button('What are you doing?', () => void send('status', 'What are you doing?'));
  const pause = button('Pause', () => void send(paused ? 'resume' : 'pause', paused ? 'Resume' : 'Pause'));
  // Stop asks in place (no browser dialog): “Stop after this step?” with Yes / Keep going.
  const confirmRow = el('div', undefined, 'sc-confirm'); confirmRow.hidden = true; confirmRow.setAttribute('role', 'group'); confirmRow.setAttribute('aria-label', 'Confirm stop');
  const closeConfirm = () => { confirmRow.hidden = true; stop.hidden = false; stop.focus(); };
  const yes = button('Yes, stop', () => { confirmRow.hidden = true; stop.hidden = false; void send('stop', 'Stop'); }, 'sc-button sc-danger-solid');
  confirmRow.append(el('span', 'Stop after this step?', 'sc-confirm-q'), yes, button('Keep going', closeConfirm));
  const stop = button('Stop', () => {
    if (onConfirm) { if (onConfirm('Ask the agent to stop after its current step?')) void send('stop', 'Stop'); return; }
    stop.hidden = true; confirmRow.hidden = false; yes.focus();
  }, 'sc-button sc-danger');
  confirmRow.addEventListener('keydown', event => { if (event.key === 'Escape') closeConfirm(); });
  row.append(ask, pause, stop, confirmRow);
  card.body.append(row, status);
  return {
    update(view: SessionView) {
      paused = view.status?.phase === 'paused' || view.session?.state === 'paused';
      pause.textContent = paused ? 'Resume' : 'Pause';
      const ended = view.session?.state === 'ended';
      for (const node of [ask, pause, stop]) node.disabled = ended;
    },
  };
}

/**
 * Approvals and questions asked in the conversation (`askItems(feed)` as `view.decisions`). People
 * decide with `agentDecide` (`onDecide({ ref, decision, note })`); agents cannot (the reducer refuses).
 * Supports rich `data.prompt` specs (`mode: 'input' | 'pick'`, single or multi-select) via `promptInput`/`promptPick`.
 */
export function mountDecisions(container: Element, { onDecide, hideWhenEmpty = true }: DecisionOptions): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'decisions', title: 'Needs you' });
  const drafts = new Map<string, string>();
  const multiSelected = new Map<string, Set<string>>();
  const sending = new Set<string>();
  const list = el('ul', undefined, 'sc-decisions'); card.body.append(list);
  const empty = emptyNote('Nothing is waiting for you.'); card.body.append(empty);
  const normalizePromptChoices = (raw: readonly (string | PaletteItem)[]): PaletteItem[] =>
    raw.map(entry => typeof entry === 'string' ? { id: entry, title: humanizeOption(entry) } : { ...entry, title: entry.title || entry.id });
  const decide = async (item: SessionDecision, decision: string, note: string, status: Element) => {
    sending.add(item.id); status.textContent = 'Sending…';
    try {
      await onDecide({ ref: item.ref, decision, ...(note ? { note } : {}) });
      drafts.delete(item.id);
      multiSelected.delete(item.id);
      status.textContent = 'Sent. The answer reaches the agent as a reply to its ask.';
    }
    catch (error) { status.textContent = `Not sent: ${error instanceof Error ? error.message : String(error)}`; }
    finally { sending.delete(item.id); }
  };
  const render = keyed((view: SessionView) => {
    const open = view.decisions.filter(item => item.decision === null);
    const openIds = new Set(open.map(item => item.id));
    for (const id of multiSelected.keys()) if (!openIds.has(id)) multiSelected.delete(id);
    const decided = view.decisions.filter(item => item.decision !== null).slice(-3).reverse();
    card.setHidden(hideWhenEmpty && open.length === 0 && decided.length === 0);
    card.meta.textContent = open.length ? `${open.length} waiting` : '';
    empty.hidden = open.length > 0 || decided.length > 0;
    list.replaceChildren(...[...open, ...decided].map(item => {
      const li = el('li', undefined, `sc-decision${item.decision === null ? '' : ' sc-decided'}`); li.id = `decision-${item.id}`;
      li.append(el('span', item.kind === 'approval' ? 'Approval' : 'Question', 'sc-badge'), el('h3', item.title));
      if (item.detail) li.append(el('p', item.detail, 'sc-detail'));
      const status = el('p', '', 'sc-action-status'); status.setAttribute('role', 'status');
      if (item.decision !== null) {
        li.append(el('p', `${/^approve$/i.test(item.decision) ? 'Approved' : /^deny$/i.test(item.decision) ? 'Denied' : `Answered: ${humanizeOption(item.decision)}`}${item.note ? ` — ${item.note}` : ''}`, 'sc-outcome'));
        return li;
      }
      const prompt = item.prompt ?? null;
      const input = el('textarea'); input.id = `decision-input-${item.id}`; input.rows = 2; input.maxLength = 2000;
      const initialDraft = drafts.get(item.id) ?? (prompt?.mode === 'input' ? (prompt.defaultValue ?? '') : '');
      input.value = initialDraft;
      input.addEventListener('input', () => drafts.set(item.id, input.value));
      const options = item.options.length ? item.options : [];
      const actions = el('div', undefined, 'sc-actions');
      if (item.kind === 'approval') {
        // Approve / Deny first; a note is one click away (and stays open once it has text).
        for (const option of options) {
          const primary = /^approve$/i.test(option);
          actions.append(button(humanizeOption(option), () => void decide(item, option, input.value.trim(), status),
            `sc-button${primary ? ' sc-primary' : /^deny$/i.test(option) ? ' sc-danger' : ''}`));
        }
        if (prompt?.mode === 'pick') {
          const pickChoices = normalizePromptChoices(prompt.items?.length ? prompt.items : options);
          actions.append(button('Open picker…', async () => {
            const picked = await promptPick({
              title: item.title,
              subtitle: item.detail ?? undefined,
              placeholder: prompt.placeholder,
              confirm: prompt.confirm,
              multiple: false,
              items: pickChoices,
            });
            if (picked !== null && options.includes(picked)) void decide(item, picked, input.value.trim(), status);
          }, 'sc-button'));
        }
        const note = el('details', undefined, 'sc-note'); note.open = Boolean(input.value);
        const summary = el('summary', 'Add a note for the agent');
        input.placeholder = prompt?.placeholder ?? 'For example: “staging first”';
        input.setAttribute('aria-label', 'Note for the agent (optional)');
        note.append(summary, input);
        li.append(actions, note, status);
        return li;
      }
      // Interactive promptPick (single or multi-select)
      if (prompt?.mode === 'pick') {
        const pickChoices = normalizePromptChoices(prompt.items?.length ? prompt.items : options);
        if (prompt.multiple) {
          const existingChosen = multiSelected.get(item.id);
          const chosen: Set<string> = existingChosen ?? new Set(pickChoices.filter(entry => entry.selected).map(entry => entry.id));
          if (!existingChosen) multiSelected.set(item.id, chosen);
          const picks = el('div', undefined, 'sc-actions sc-picks');
          picks.setAttribute('aria-label', 'Select one or more choices');
          const confirmBtn = button(`${prompt.confirm ?? 'Confirm selected'} (${chosen.size})`, () => {
            const ordered = pickChoices.filter(entry => chosen.has(entry.id)).map(entry => entry.id);
            if (ordered.length > 0) void decide(item, ordered.join(', ').slice(0, 2000), '', status);
          }, 'sc-button sc-primary');
          confirmBtn.disabled = chosen.size === 0;
          const syncMultiUi = () => {
            confirmBtn.textContent = `${prompt.confirm ?? 'Confirm selected'} (${chosen.size})`;
            confirmBtn.disabled = chosen.size === 0;
          };
          for (const entry of pickChoices.slice(0, 6)) {
            const chip = button(chosen.has(entry.id) ? `✓ ${entry.title}` : entry.title, () => {
              if (chosen.has(entry.id)) chosen.delete(entry.id);
              else chosen.add(entry.id);
              chip.setAttribute('aria-pressed', String(chosen.has(entry.id)));
              chip.textContent = chosen.has(entry.id) ? `✓ ${entry.title}` : entry.title;
              syncMultiUi();
            }, 'sc-button sc-pick');
            chip.setAttribute('aria-pressed', String(chosen.has(entry.id)));
            if (entry.subtitle) chip.title = entry.subtitle;
            picks.append(chip);
          }
          if (pickChoices.length > 0) li.append(picks);
          if (pickChoices.length > 6) {
            li.append(el('p', `Showing 6 of ${pickChoices.length} choices — open picker to search all.`, 'sc-pick-hint'));
          }
          const openPickerBtn = button('Open picker…', async () => {
            const picked = await promptPick({
              title: item.title,
              subtitle: item.detail ?? undefined,
              placeholder: prompt.placeholder,
              confirm: prompt.confirm,
              multiple: true,
              items: pickChoices.map(entry => ({ ...entry, selected: chosen.has(entry.id) })),
            });
            if (picked && picked.length > 0) void decide(item, picked.join(', ').slice(0, 2000), '', status);
          }, pickChoices.length > 6 || chosen.size === 0 ? 'sc-button sc-primary' : 'sc-button');
          actions.append(openPickerBtn, confirmBtn);
          li.append(actions, status);
          return li;
        }
        // Single-select promptPick
        if (pickChoices.length > 0) {
          const picks = el('div', undefined, 'sc-actions sc-picks');
          picks.setAttribute('aria-label', 'Suggested answers');
          for (const entry of pickChoices.slice(0, 6)) {
            const chip = button(entry.title, () => void decide(item, entry.id, '', status), 'sc-button sc-pick');
            if (entry.subtitle) chip.title = entry.subtitle;
            picks.append(chip);
          }
          li.append(picks);
          if (pickChoices.length > 6) {
            li.append(el('p', `Showing 6 of ${pickChoices.length} choices — open picker to search all.`, 'sc-pick-hint'));
          }
        }
        actions.append(button('Open picker…', async () => {
          const picked = await promptPick({
            title: item.title,
            subtitle: item.detail ?? undefined,
            placeholder: prompt.placeholder,
            confirm: prompt.confirm,
            multiple: false,
            items: pickChoices,
          });
          if (picked !== null && picked.trim()) void decide(item, picked.trim().slice(0, 2000), '', status);
        }, 'sc-button sc-primary'));
        const label = el('label', 'Or write your own answer'); label.htmlFor = input.id;
        input.placeholder = prompt.placeholder ?? 'Type an answer…';
        const sendAnswer = button(prompt.confirm ?? 'Send answer', () => { const value = input.value.trim(); if (value) void decide(item, value, '', status); else input.focus(); }, 'sc-button');
        input.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendAnswer.click(); } });
        actions.append(sendAnswer);
        li.append(label, input, actions, status);
        return li;
      }
      // A question: the agent's suggested answers send in one tap; or write your own (with modal input when `prompt.mode === 'input'`).
      if (options.length) {
        const picks = el('div', undefined, 'sc-actions sc-picks'); picks.setAttribute('aria-label', 'Suggested answers');
        for (const option of options) picks.append(button(humanizeOption(option), () => void decide(item, option, '', status), 'sc-button sc-pick'));
        li.append(picks);
      }
      const label = el('label', options.length ? 'Or write your own answer' : 'Your answer'); label.htmlFor = input.id;
      input.placeholder = prompt?.placeholder ?? 'Type an answer…';
      const sendAnswer = button(prompt?.confirm ?? 'Send answer', () => { const value = input.value.trim(); if (value) void decide(item, value, '', status); else input.focus(); }, 'sc-button sc-primary');
      input.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendAnswer.click(); } });
      actions.append(sendAnswer);
      if (prompt?.mode === 'input') {
        actions.append(button('Answer…', async () => {
          const value = await promptInput({
            title: item.title,
            subtitle: item.detail ?? undefined,
            placeholder: prompt.placeholder,
            value: input.value || prompt.defaultValue || '',
            confirm: prompt.confirm,
          });
          if (value !== null && value.trim()) void decide(item, value.trim().slice(0, 2000), '', status);
        }, 'sc-button'));
      }
      li.append(label, input, actions, status);
      return li;
    }));
  });
  return { update: view => { render(JSON.stringify(view.decisions), view); } };
}

const TODO_LABELS: Record<string, string> = { pending: 'To do', active: 'In progress', done: 'Done', blocked: 'Blocked', skipped: 'Skipped' };

/** The task list; people may tick a task done (or undo) from the page. */
export function mountTodos(
  container: Element,
  { onToggle }: { onToggle: (todo: SessionTodo, done: boolean) => Promise<unknown> },
): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'todos', title: 'Tasks' });
  const list = el('ol', undefined, 'sc-todos'); card.body.append(list);
  const empty = emptyNote('No tasks yet.'); card.body.append(empty);
  const render = keyed((view: SessionView) => {
    card.meta.textContent = view.progress.total ? `${view.progress.done} of ${view.progress.total} done` : '';
    empty.hidden = view.todos.length > 0;
    list.replaceChildren(...view.todos.map(todo => {
      const li = el('li', undefined, 'sc-todo'); li.dataset.state = todo.state; li.id = `todo-${todo.id}`;
      const box = el('input'); box.type = 'checkbox'; box.id = `todo-box-${todo.id}`; box.checked = todo.state === 'done' || todo.state === 'skipped';
      box.addEventListener('change', () => void onToggle(todo, box.checked).catch(() => { box.checked = !box.checked; }));
      const label = el('label'); label.htmlFor = box.id;
      // The checkbox and the state text already carry the state; no separate status glyph.
      label.append(el('span', todo.title, 'sc-todo-title'));
      const state = el('span', `${TODO_LABELS[todo.state] ?? todo.state}${todo.estimate !== 1 ? ` · ${formatValue(todo.estimate)} pt` : ''}`, 'sc-todo-state');
      li.append(box, label, state);
      if (todo.note) li.append(el('p', todo.note, 'sc-detail'));
      if (todo.meta) appendMetaChips(li, todo.meta);
      return li;
    }));
  });
  return { update: view => render(JSON.stringify([view.todos, view.progress]), view) };
}

export function mountBurndown(container: Element): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'burndown', title: 'Burn-down' });
  let width = 0;
  const render = keyed((view: SessionView) => { card.body.replaceChildren(renderBurndown(view.burndown, { width: card.body.clientWidth || 600 })); });
  let lastView: SessionView | undefined;
  new ResizeObserver(() => { if (lastView && Math.abs(card.body.clientWidth - width) > 24) { width = card.body.clientWidth; render(JSON.stringify([lastView.burndown, width]), lastView); } }).observe(card.body);
  return { update: view => { lastView = view; card.setHidden(view.burndown.length < 1); width = card.body.clientWidth; render(JSON.stringify([view.burndown, width]), view); } };
}

const POINT_LABELS: Record<string, string> = { decision: 'Decision', finding: 'Finding', risk: 'Risk', question: 'Open question', note: 'Note' };

export function mountPoints(container: Element, { hideWhenEmpty = true }: { hideWhenEmpty?: boolean } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'points', title: 'Key points' });
  const list = el('ul', undefined, 'sc-points'); card.body.append(list);
  const empty = emptyNote('No key points yet.'); card.body.append(empty);
  const render = keyed((view: SessionView) => {
    card.setHidden(hideWhenEmpty && view.points.length === 0);
    card.meta.textContent = view.points.length ? `${view.points.length}` : '';
    empty.hidden = view.points.length > 0;
    list.replaceChildren(...view.points.map(point => {
      const li = el('li', undefined, 'sc-point'); li.dataset.kind = point.kind;
      const head = el('div', undefined, 'sc-point-head');
      head.append(el('span', POINT_LABELS[point.kind] ?? point.kind, 'sc-badge'));
      if (point.meta?.severity) {
        const sev = el('span', String(point.meta.severity).toUpperCase(), 'sc-chip sc-chip-sev');
        sev.dataset.tone = severityTone(point.meta.severity);
        head.append(sev);
      }
      if (point.meta?.file) head.append(el('code', String(point.meta.file), 'sc-chip sc-chip-file'));
      li.append(head, el('p', point.text));
      if (point.meta) {
        const rest = Object.fromEntries(Object.entries(point.meta).filter(([k]) => k !== 'severity' && k !== 'file'));
        if (Object.keys(rest).length) appendMetaChips(li, rest);
      }
      return li;
    }));
  });
  return { update: view => render(JSON.stringify(view.points), view) };
}

const EVENT_LABELS: Record<string, string> = {
  info: 'Update', milestone: 'Milestone', tool: 'Tool', test: 'Tests',
  commit: 'Commit', warning: 'Warning', error: 'Error', user: 'You',
};

export function mountTimeline(container: Element, { limit = 60 }: { limit?: number } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'timeline', title: 'Timeline' });
  const list = el('ol', undefined, 'sc-timeline'); card.body.append(list);
  const empty = emptyNote('No activity yet.'); card.body.append(empty);
  let shown = limit;
  let lastView: SessionView | undefined;
  // The button appears only once a view with more events has rendered.
  const more = button('Show older', () => { shown += limit; const view = lastView!; render(JSON.stringify([view.events, shown]), view); });
  card.body.append(more);
  const render = keyed((view: SessionView) => {
    card.meta.textContent = view.events.length ? `${view.events.length} events` : '';
    empty.hidden = view.events.length > 0;
    more.hidden = view.events.length <= shown;
    list.replaceChildren(...view.events.slice(0, shown).map(event => {
      const li = el('li', undefined, 'sc-event'); li.dataset.kind = event.kind;
      const head = el('div', undefined, 'sc-event-head');
      head.append(el('span', EVENT_LABELS[event.kind] ?? event.kind, 'sc-badge'), timeEl(event.at));
      const href = event.url && safeHref(event.url);
      const body = href ? Object.assign(el('a', event.text), { href, rel: 'noopener noreferrer', target: '_blank' }) : el('p', event.text);
      li.append(head, body);
      if (event.meta) appendMetaChips(li, event.meta);
      if (event.detail) { const d = el('details'); d.append(el('summary', 'Details'), el('pre', event.detail)); li.append(d); }
      return li;
    }));
  });
  return { update: view => { lastView = view; render(JSON.stringify([view.events, shown]), view); } };
}

/** Machine monitoring: every `machine.<metric>` chart as a tile with its value, unit and trend. */
export function mountMetrics(container: Element, { prefix = 'machine.' }: { prefix?: string } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'metrics', title: 'Machine' });
  const grid = el('div', undefined, 'sc-metrics'); card.body.append(grid);
  const render = keyed((view: SessionView) => {
    const metrics = view.charts.filter(item => item.id.startsWith(prefix));
    card.setHidden(!metrics.length);
    if (!metrics.length) return;
    card.meta.replaceChildren(document.createTextNode('Updated '), timeEl(Math.max(...metrics.map(item => item.updatedAt))));
    grid.replaceChildren(...metrics.map((metric, index) => {
      const points = Object.values(metric.series)[0] ?? [];
      const tile = el('div', undefined, 'sc-metric');
      const latest = points.at(-1)?.[1];
      tile.append(
        el('p', metric.title, 'sc-metric-name'),
        el('p', latest === undefined ? '—' : formatValue(latest, metric.unit), 'sc-metric-value'),
        renderSparkline(points.slice(-120), { color: `var(--ds-series-${(index % 8) + 1})` }),
      );
      const values = points.map(p => p[1]);
      if (values.length) tile.append(el('p', `min ${formatValue(Math.min(...values), metric.unit)} · max ${formatValue(Math.max(...values), metric.unit)}`, 'sc-metric-range'));
      return tile;
    }));
  });
  return { update: view => render(JSON.stringify(view.charts.filter(item => item.id.startsWith(prefix))), view) };
}

/** Every chart except the machine one, each with legend, readout and data table. */
export function mountCharts(container: Element, { excludePrefix = 'machine.' }: { excludePrefix?: string } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'charts', title: 'Charts' });
  let lastView: SessionView | undefined;
  let width = 0;
  const render = keyed((view: SessionView) => {
    const charts = view.charts.filter(chart => !chart.id.startsWith(excludePrefix));
    card.setHidden(charts.length === 0);
    card.body.replaceChildren(...charts.map(chart => {
      const block = el('div', undefined, 'sc-chart');
      block.append(el('h3', chart.title));
      block.append(renderChart({
        title: chart.title, kind: chart.kind, unit: chart.unit, width: card.body.clientWidth || 600,
        series: Object.entries(chart.series).map(([name, points]) => ({ name, points })),
      }));
      return block;
    }));
  });
  new ResizeObserver(() => { if (lastView && Math.abs(card.body.clientWidth - width) > 24) { width = card.body.clientWidth; render(JSON.stringify([lastView.charts, width]), lastView); } }).observe(card.body);
  return { update: view => { lastView = view; width = card.body.clientWidth; render(JSON.stringify([view.charts, width]), view); } };
}

const ARTIFACT_LABELS: Record<string, string> = {
  link: 'Link', pr: 'Pull request', commit: 'Commit', file: 'File',
  doc: 'Document', preview: 'Preview', screenshot: 'Screenshot', build: 'Build',
};

export function mountArtifacts(container: Element, { hideWhenEmpty = true }: { hideWhenEmpty?: boolean } = {}): SessionComponent {
  ensureStyle();
  const card = section(container, { id: 'artifacts', title: 'Artifacts' });
  const list = el('ul', undefined, 'sc-artifacts'); card.body.append(list);
  const empty = emptyNote('No artifacts yet.'); card.body.append(empty);
  const render = keyed((view: SessionView) => {
    card.setHidden(hideWhenEmpty && view.artifacts.length === 0);
    card.meta.textContent = view.artifacts.length ? `${view.artifacts.length}` : '';
    empty.hidden = view.artifacts.length > 0;
    list.replaceChildren(...view.artifacts.map(item => {
      const li = el('li', undefined, 'sc-artifact');
      const row = el('div', undefined, 'sc-artifact-head');
      const href = item.url && safeHref(item.url);
      row.append(el('span', ARTIFACT_LABELS[item.kind] ?? item.kind, 'sc-badge'));
      row.append(href ? Object.assign(el('a', item.title), { href, rel: 'noopener noreferrer', target: '_blank' }) : el('strong', item.title));
      li.append(row);
      if (item.note) li.append(el('p', item.note, 'sc-detail'));
      if (item.meta) appendMetaChips(li, item.meta);
      return li;
    }));
  });
  return { update: view => render(JSON.stringify(view.artifacts), view) };
}

/**
 * Set every component's zero-record line from `zeroRecordState(history)`
 * (shared/helpers/persisted-view.ts): its own text ("No tasks yet.") only when the state is
 * `empty` (this device is current), otherwise the joining, syncing or offline text, so a first
 * visit never claims a session is empty while its history is still arriving.
 */
export function markZeroRecords(root: ParentNode, zero: { kind: string; text: string } | null | undefined): void {
  for (const node of root.querySelectorAll<HTMLElement>('.sc-empty[data-empty]')) {
    const text = !zero || zero.kind === 'empty' ? node.dataset.empty : zero.text;
    if (node.textContent !== text) node.textContent = text ?? null;
    node.dataset.state = zero?.kind ?? 'empty';
  }
}

/** Refresh relative times (“2 minutes ago”) without re-rendering. */
export function tickRelativeTimes(root: ParentNode = document): () => void {
  const timer = setInterval(() => { for (const node of root.querySelectorAll<HTMLElement>('time[data-at]')) node.textContent = ago(Number(node.dataset.at)); }, 30_000);
  return () => clearInterval(timer);
}

const STYLE = String.raw`
.sc-card{background:var(--ds-surface);border:1px solid var(--ds-line);border-radius:var(--ds-r-lg);padding:1.1rem 1.25rem;min-width:0;box-shadow:var(--ds-sheen),var(--ds-shadow-sm)}
.sc-card[hidden]{display:none!important}
.sc-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:.85rem}
.sc-card-head h2{font-size:.96rem;font-weight:650;letter-spacing:-.015em;color:var(--ds-ink);margin:0}
.sc-card-meta{margin:0;color:var(--ds-faint);font-size:.8rem;text-align:right;font-variant-numeric:tabular-nums}
.sc-card-now{background:radial-gradient(480px 180px at 94% 0%,color-mix(in srgb,var(--ds-accent) 12%,transparent),transparent 72%),linear-gradient(180deg,var(--ds-accent-soft),var(--ds-surface) 72%);border-color:color-mix(in srgb,var(--ds-accent) 26%,var(--ds-line));position:relative}
.sc-card-now .sc-card-head{margin-bottom:10px}
.sc-phase{display:inline-flex;align-items:center;gap:6px;font-size:.76rem;font-weight:620;padding:3px 10px;border-radius:999px;background:var(--ds-accent-soft);color:var(--ds-accent-ink);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ds-accent) 20%,transparent)}
.sc-phase[data-phase=waiting],.sc-phase[data-phase=blocked]{background:var(--ds-warn-soft);color:var(--ds-warn)}
.sc-phase[data-phase=done],.sc-phase[data-phase=ended]{background:var(--ds-ok-soft);color:var(--ds-ok)}
.sc-now-text{font-size:1.5rem;line-height:1.25;font-weight:650;letter-spacing:-.03em;margin:12px 0 6px;overflow-wrap:anywhere}
.sc-now-detail{margin:0 0 10px;color:var(--ds-muted);white-space:pre-wrap;overflow-wrap:anywhere;font-size:.95rem;line-height:1.5}
.sc-progress{height:6px;border-radius:999px;background:var(--ds-surface-3);overflow:hidden;margin-top:12px}.sc-progress span{display:block;height:100%;background:var(--ds-accent);border-radius:999px;transition:width .4s ease}
.sc-progress-text{margin:7px 0 0;color:var(--ds-muted);font-size:.82rem;font-variant-numeric:tabular-nums}
.sc-actions{display:flex;flex-wrap:wrap;gap:8px}
.sc-muted{color:var(--ds-muted)}
.sc-kv-nested{grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:4px 10px;padding:6px 0 0}
.sc-confirm{display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 4px 4px 12px;border-radius:12px;background:color-mix(in srgb,var(--ds-danger) 9%,var(--ds-surface));border:1px solid color-mix(in srgb,var(--ds-danger) 35%,var(--ds-line))}
.sc-confirm-q{font-weight:650;font-size:.9rem}
.sc-danger-solid{background:var(--ds-danger)!important;border-color:var(--ds-danger)!important;color:#fff!important}
.sc-note{margin-top:10px}.sc-note summary{cursor:pointer;font-size:.86rem;font-weight:600;color:var(--ds-muted)}.sc-note summary:hover{color:var(--ds-ink)}.sc-note textarea{margin-top:6px}
.sc-decision>.sc-actions{margin-top:10px}.sc-picks{margin:10px 0 2px}.sc-button.sc-pick{border-radius:999px;background:var(--ds-accent-soft);color:var(--ds-accent-ink);border-color:transparent}
.sc-button.sc-pick[aria-pressed="true"]{background:var(--ds-accent);color:var(--ds-on-accent);box-shadow:none}
.sc-pick-hint{margin:6px 0 0;font-size:.78rem;color:var(--ds-muted)}
.sc-button{font:inherit;font-size:.88rem;font-weight:560;min-height:var(--ds-tap);padding:.45rem .95rem;border-radius:var(--ds-r-sm);border:0;background:var(--ds-surface);color:var(--ds-ink);box-shadow:inset 0 0 0 1px var(--ds-line-strong),var(--ds-shadow-sm);cursor:pointer;transition:box-shadow .15s,background .15s,transform .1s}
.sc-button:hover:not(:disabled){background:var(--ds-surface-2)}
.sc-button:active:not(:disabled){transform:scale(.98)}
.sc-button:disabled{opacity:.48;cursor:default}
.sc-primary{background:var(--ds-accent);color:var(--ds-on-accent);box-shadow:0 1px 2px color-mix(in srgb,var(--ds-accent) 35%,transparent)}.sc-primary:hover:not(:disabled){background:var(--ds-accent-hover)}
.sc-danger{color:var(--ds-danger);background:var(--ds-danger-soft);box-shadow:none}.sc-danger:hover:not(:disabled){background:var(--ds-danger);color:#fff}
.sc-action-status{margin:8px 0 0;color:var(--ds-muted);font-size:.84rem;min-height:1.1em}
.sc-empty{color:var(--ds-muted);margin:4px 0;font-size:.92rem}.sc-empty[hidden]{display:none}
.sc-badge{display:inline-flex;align-items:center;font-size:.72rem;font-weight:600;color:var(--ds-muted);background:var(--ds-surface-2);padding:1px 7px;border-radius:var(--ds-r-xs);margin-right:6px}
.sc-meta-row{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center}
.sc-chip{display:inline-flex;align-items:center;font-size:.74rem;font-weight:540;padding:1px 7px;border-radius:var(--ds-r-xs);background:var(--ds-surface-2);color:var(--ds-muted)}
.sc-chip-file{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.74rem;color:var(--ds-ink);max-width:100%;overflow-wrap:anywhere}
.sc-chip-sev[data-tone=crit]{background:color-mix(in srgb,var(--ds-danger) 14%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-danger) 35%,var(--ds-line));color:var(--ds-danger)}
.sc-chip-sev[data-tone=warn]{background:var(--ds-warn-soft);border-color:var(--ds-warn-line);color:var(--ds-warn)}
.sc-chip-sev[data-tone=ok]{background:var(--ds-ok-soft);border-color:color-mix(in srgb,var(--ds-ok) 28%,var(--ds-line));color:var(--ds-ok)}
.sc-data-stack{display:grid;gap:12px}
.sc-verdict{border-radius:12px;padding:14px 16px;border:1px solid var(--ds-line);background:var(--ds-surface-2)}
.sc-verdict[data-tone=ok]{background:var(--ds-ok-soft);border-color:color-mix(in srgb,var(--ds-ok) 28%,var(--ds-line))}
.sc-verdict[data-tone=warn]{background:var(--ds-warn-soft);border-color:var(--ds-warn-line)}
.sc-verdict[data-tone=crit]{background:color-mix(in srgb,var(--ds-danger) 10%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-danger) 40%,var(--ds-line))}
.sc-verdict-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.sc-verdict-badge{font-size:.9rem;font-weight:650;letter-spacing:-.01em;color:var(--ds-ink)}
.sc-verdict[data-tone=ok] .sc-verdict-badge{color:var(--ds-ok)}
.sc-verdict[data-tone=warn] .sc-verdict-badge{color:var(--ds-warn)}
.sc-verdict[data-tone=crit] .sc-verdict-badge{color:var(--ds-danger)}
.sc-verdict-summary{margin:6px 0 0;font-size:.95rem;line-height:1.45;color:var(--ds-ink)}
.sc-checks-grid{display:flex;flex-wrap:wrap;gap:8px}
.sc-check-pill{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:10px;border:1px solid var(--ds-line);background:var(--ds-surface-2);font-size:.84rem;font-weight:600}
.sc-check-pill[data-tone=ok]{background:var(--ds-ok-soft);border-color:color-mix(in srgb,var(--ds-ok) 25%,var(--ds-line));color:var(--ds-ok)}
.sc-check-pill[data-tone=crit]{background:color-mix(in srgb,var(--ds-danger) 11%,var(--ds-surface));border-color:color-mix(in srgb,var(--ds-danger) 35%,var(--ds-line));color:var(--ds-danger)}
.sc-check-pill[data-tone=warn]{background:var(--ds-warn-soft);border-color:var(--ds-warn-line);color:var(--ds-warn)}
.sc-check-detail{font-weight:450;opacity:.82;font-size:.78rem}
.sc-data-block{border-top:1px solid var(--ds-line);padding-top:10px}.sc-data-block:first-child{border-top:0;padding-top:0}
.sc-data-key{margin:0 0 6px;font-size:.8rem;font-weight:560;color:var(--ds-muted)}
.sc-kv{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px 14px;margin:0}
.sc-kv dt{font-size:.78rem;color:var(--ds-muted)}
.sc-kv dd{margin:2px 0 0;font-weight:600;font-size:.9rem;overflow-wrap:anywhere}
.sc-data-list{margin:0;padding-left:18px;display:grid;gap:4px;font-size:.92rem}
.sc-decisions,.sc-points,.sc-timeline,.sc-artifacts,.sc-todos{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.sc-decision{border:1px solid var(--ds-warn-line);background:color-mix(in srgb,var(--ds-warn) 5%,var(--ds-surface));border-radius:var(--ds-r);padding:14px;box-shadow:inset 3px 0 0 var(--ds-warn)}.sc-decision h3{margin:6px 0 4px;font-size:1.02rem;line-height:1.3;overflow-wrap:anywhere}
.sc-decision.sc-decided{border-color:var(--ds-line);background:var(--ds-surface-2);box-shadow:none;opacity:.86}.sc-outcome{margin:6px 0 0;font-weight:600;font-size:.9rem}
.sc-decision label{display:block;font-size:.82rem;font-weight:600;color:var(--ds-muted);margin:10px 0 4px}
.sc-decision textarea{box-sizing:border-box;width:100%;font:inherit;padding:9px 11px;border-radius:10px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);margin-bottom:10px}
.sc-detail{margin:4px 0 0;color:var(--ds-muted);white-space:pre-wrap;overflow-wrap:anywhere;font-size:.9rem}
.sc-todo{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:4px 10px;padding:8px 0;border-bottom:1px solid var(--ds-line)}
.sc-todo:last-child{border-bottom:0}.sc-todo input{width:19px;height:19px;margin:0;accent-color:var(--ds-accent);cursor:pointer}
.sc-todo label{display:flex;gap:8px;align-items:baseline;min-width:0;cursor:pointer}.sc-todo-title{overflow-wrap:anywhere;font-size:.95rem}
.sc-todo[data-state=done] .sc-todo-title,.sc-todo[data-state=skipped] .sc-todo-title{color:var(--ds-muted);text-decoration:line-through}
.sc-todo[data-state=active] .sc-todo-state{color:var(--ds-accent);font-weight:700}
.sc-todo[data-state=blocked] .sc-todo-state{color:var(--ds-warn)}
.sc-todo-state,.sc-todo-estimate{font-size:.78rem;color:var(--ds-muted);white-space:nowrap}.sc-todo .sc-detail,.sc-todo .sc-meta-row{grid-column:2/-1}
.sc-point{--sc-mark:var(--ds-accent);box-shadow:inset 2px 0 0 var(--sc-mark);background:var(--ds-surface-2);border-radius:var(--ds-r-sm);padding:10px 12px}
.sc-point-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:4px}
.sc-point p{margin:0;overflow-wrap:anywhere;font-size:.94rem;line-height:1.45}
.sc-point[data-kind=risk]{--sc-mark:var(--ds-danger)}.sc-point[data-kind=question]{--sc-mark:var(--ds-warn)}.sc-point[data-kind=decision]{--sc-mark:var(--ds-series-7)}
.sc-event{position:relative;padding:2px 0 6px 20px;border-left:1px solid var(--ds-line);margin-left:5px}
.sc-event:last-child{border-left-color:transparent}
.sc-event::before{content:"";position:absolute;left:-5px;top:7px;width:9px;height:9px;border-radius:50%;background:var(--ds-line-strong);border:2px solid var(--ds-surface)}
.sc-event[data-kind=milestone]::before{background:var(--ds-accent)}.sc-event[data-kind=error]::before{background:var(--ds-danger)}.sc-event[data-kind=warning]::before{background:var(--ds-warn)}.sc-event[data-kind=commit]::before,.sc-event[data-kind=test]::before{background:var(--ds-series-3)}
.sc-event-head{display:flex;gap:8px;align-items:center;font-size:.78rem;color:var(--ds-muted)}.sc-event p,.sc-event a{margin:4px 0 0;display:block;overflow-wrap:anywhere;font-size:.93rem}
.sc-event details{margin-top:6px}.sc-event summary{cursor:pointer;font-size:.82rem;color:var(--ds-muted);font-weight:600}
.sc-event pre{white-space:pre-wrap;overflow-wrap:anywhere;font:.8rem/1.5 var(--ds-mono);background:var(--ds-surface-2);border:0;padding:10px;border-radius:8px;margin:6px 0 0}
.sc-metrics{display:grid;grid-template-columns:repeat(auto-fill,minmax(155px,1fr));gap:10px}
.sc-metric{border-radius:var(--ds-r);padding:12px 14px;background:var(--ds-surface-2)}.sc-metric p{margin:0}
.sc-metric-name{font-size:.8rem;font-weight:540;color:var(--ds-muted)}.sc-metric-value{font-size:1.6rem;font-weight:650;letter-spacing:-.03em;font-variant-numeric:tabular-nums;margin:2px 0}
.sc-metric-range{font-size:.74rem;color:var(--ds-muted);margin-top:2px}.sc-chart+.sc-chart{margin-top:18px}.sc-chart h3{font-size:.92rem;margin:0 0 6px}
.sc-artifact{padding:8px 0;border-bottom:1px solid var(--ds-line)}.sc-artifact:last-child{border-bottom:0;padding-bottom:0}
.sc-artifact-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px}
.sc-artifact a,.sc-artifact strong{overflow-wrap:anywhere;font-size:.95rem;font-weight:600;text-decoration:none}
.sc-artifact a:hover{text-decoration:underline}`;
const ensureStyle = () => useStyle('sc-style', STYLE);
