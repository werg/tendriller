// Components for session companion pages. Each `mount*` takes a container and returns
// `{ update(view, context) }`; feed it the coherent `sessionView` snapshot
// (shared/helpers/session-companion.mjs) and it renders only when its own slice changed, so
// focus, scroll and unsent drafts survive updates. Actions are injected callbacks; the
// components never create sessions or sign operations themselves.
import { formatValue, renderBurndown, renderChart, renderSparkline, CHART_STYLE } from './charts.mjs';

export const COMPONENTS = Object.freeze(['now', 'controls', 'decisions', 'todos', 'burndown', 'points', 'timeline', 'metrics', 'charts', 'artifacts', 'chat']);

const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
};
// A component's zero-record line. It keeps its own text (`data-empty`) for `markZeroRecords`.
const emptyNote = text => { const node = el('p', text, 'sc-empty'); node.dataset.empty = text; return node; };
const button = (text, onClick, className = 'sc-button') => {
  const node = el('button', text, className); node.type = 'button';
  node.addEventListener('click', onClick); return node;
};
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(at, now = Date.now()) {
  if (!Number.isFinite(at)) return '';
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), 'hour');
  return relative.format(Math.round(seconds / 86400), 'day');
}
const timeEl = at => { const node = el('time', ago(at)); node.dateTime = new Date(at).toISOString(); node.title = new Date(at).toLocaleString(); node.dataset.at = String(at); return node; };
/** Only http(s) and in-page links become anchors; anything else renders as text. */
const safeHref = value => { try { const url = new URL(value, location.href); return ['http:', 'https:'].includes(url.protocol) ? url.href : null; } catch { return null; } };

function section(container, { id, title, hint }) {
  const node = el('section', undefined, `sc-card sc-card-${id}`);
  node.id = id; node.setAttribute('aria-labelledby', `${id}-title`);
  const head = el('header', undefined, 'sc-card-head');
  const h = el('h2', title); h.id = `${id}-title`;
  head.append(h);
  const meta = el('p', hint ?? '', 'sc-card-meta'); head.append(meta);
  const body = el('div', undefined, 'sc-card-body');
  node.append(head, body);
  container.append(node);
  return { node, body, meta, setHidden: hidden => { node.hidden = hidden; } };
}
/** Re-render `render` only when `key(view)` changes; keep the focused control's id focused. */
function keyed(render) {
  let last;
  return (signature, ...args) => {
    if (signature === last) return false;
    last = signature;
    const focused = document.activeElement?.id;
    render(...args);
    if (focused && document.activeElement?.id !== focused) document.getElementById(focused)?.focus({ preventScroll: true });
    return true;
  };
}

const PHASE_LABELS = { starting: 'Starting', working: 'Working', waiting: 'Waiting for you', blocked: 'Blocked', paused: 'Paused', done: 'Done', ended: 'Session ended' };
/** What is happening now: status text, phase, progress and freshness. */
export function mountNow(container) {
  const card = section(container, { id: 'now', title: 'Now' });
    const phase = el('span', '', 'sc-phase'), text = el('p', '', 'sc-now-text'), detail = el('p', '', 'sc-now-detail');
  const bar = el('div', undefined, 'sc-progress'), fill = el('span');
  bar.append(fill); bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Session progress');
  bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100');
  const progressText = el('p', '', 'sc-progress-text');
  card.body.append(phase, text, detail, bar, progressText);
  card.body.setAttribute('aria-live', 'polite');
  const render = keyed(view => {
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
    card.meta.replaceChildren(...(status?.at ? [document.createTextNode('Updated '), timeEl(status.at)] : []));
  });
  return { update: view => render(JSON.stringify([view.status, view.session?.state, view.progress]), view) };
}

/** Remote-control quick actions. `onControl(action)` signs a `sessionControl` message. */
export function mountControls(container, { onControl, onConfirm = message => window.confirm(message) }) {
  const card = section(container, { id: 'controls', title: 'Steer the agent', hint: 'Each button sends a chat message the agent reads at its next step.' });
  const row = el('div', undefined, 'sc-actions');
  const status = el('p', '', 'sc-action-status'); status.setAttribute('role', 'status');
  const send = async (action, label) => {
    try { status.textContent = `Sending “${label}”…`; await onControl(action); status.textContent = `Sent “${label}”. It reaches the agent at its next step.`; }
    catch (error) { status.textContent = `Not sent: ${error.message}`; }
  };
  const ask = button('What are you doing?', () => void send('status', 'What are you doing?'));
  const pause = button('Pause', () => void send(paused ? 'resume' : 'pause', paused ? 'Resume' : 'Pause'));
  const stop = button('Stop', () => { if (onConfirm('Ask the agent to stop after its current step?')) void send('stop', 'Stop'); }, 'sc-button sc-danger');
  row.append(ask, pause, stop);
  card.body.append(row, status);
  let paused = false;
  return { update(view) {
    paused = view.status?.phase === 'paused' || view.session?.state === 'paused';
    pause.textContent = paused ? 'Resume' : 'Pause';
    const ended = view.session?.state === 'ended';
    for (const node of [ask, pause, stop]) node.disabled = ended;
  } };
}

/** Approvals and questions the agent asked. People decide; agents cannot (the reducer refuses). */
export function mountDecisions(container, { onDecide }) {
  const card = section(container, { id: 'decisions', title: 'Needs you' });
  const drafts = new Map(), sending = new Set();
  const list = el('ul', undefined, 'sc-decisions'); card.body.append(list);
  const empty = emptyNote('Nothing is waiting for you.'); card.body.append(empty);
  const decide = async (item, decision, note, status) => {
    sending.add(item.id); status.textContent = 'Sending…';
    try { await onDecide({ id: item.id, decision, ...(note ? { note } : {}), title: item.title }); drafts.delete(item.id); status.textContent = 'Sent. Saved on this device; the agent sees it at its next step.'; }
    catch (error) { status.textContent = `Not sent: ${error.message}`; }
    finally { sending.delete(item.id); }
  };
  const render = keyed(view => {
    const open = view.decisions.filter(item => item.decision === null);
    const decided = view.decisions.filter(item => item.decision !== null).slice(-3).reverse();
    card.meta.textContent = open.length ? `${open.length} waiting` : '';
    empty.hidden = open.length > 0 || decided.length > 0;
    list.replaceChildren(...[...open, ...decided].map(item => {
      const li = el('li', undefined, `sc-decision${item.decision === null ? '' : ' sc-decided'}`); li.id = `decision-${item.id}`;
      li.append(el('span', item.kind === 'approval' ? 'Approval' : 'Question', 'sc-badge'), el('h3', item.title));
      if (item.detail) li.append(el('p', item.detail, 'sc-detail'));
      const status = el('p', '', 'sc-action-status'); status.setAttribute('role', 'status');
      if (item.decision !== null) {
        li.append(el('p', `${/^approve$/i.test(item.decision) ? 'Approved' : /^deny$/i.test(item.decision) ? 'Denied' : `Answered: ${item.decision}`}${item.note ? ` — ${item.note}` : ''}`, 'sc-outcome'));
        return li;
      }
      const label = el('label', item.kind === 'approval' ? 'Note (optional)' : 'Your answer');
      const input = el('textarea'); input.id = `decision-input-${item.id}`; input.rows = 2; input.maxLength = 2000;
      input.value = drafts.get(item.id) ?? ''; input.addEventListener('input', () => drafts.set(item.id, input.value));
      label.htmlFor = input.id;
      const actions = el('div', undefined, 'sc-actions');
      const options = item.options.length ? item.options : [];
      for (const option of options) {
        const primary = /^approve$/i.test(option);
        actions.append(button(option === 'approve' ? 'Approve' : option === 'deny' ? 'Deny' : option, () => void decide(item, option, input.value.trim(), status),
          `sc-button${primary ? ' sc-primary' : /^deny$/i.test(option) ? ' sc-danger' : ''}`));
      }
      if (item.kind === 'question') actions.append(button('Send answer', () => { const value = input.value.trim(); if (value) void decide(item, value, '', status); else input.focus(); }, 'sc-button sc-primary'));
      li.append(label, input, actions, status);
      return li;
    }));
  });
  return { update: view => { card.setHidden(false); render(JSON.stringify(view.decisions), view); } };
}

const TODO_LABELS = { pending: 'To do', active: 'In progress', done: 'Done', blocked: 'Blocked', skipped: 'Skipped' };
/** The task list; people may tick a task done (or undo) from the page. */
export function mountTodos(container, { onToggle }) {
  const card = section(container, { id: 'todos', title: 'Tasks' });
  const list = el('ol', undefined, 'sc-todos'); card.body.append(list);
  const empty = emptyNote('No tasks yet.'); card.body.append(empty);
  const render = keyed(view => {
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
      return li;
    }));
  });
  return { update: view => render(JSON.stringify([view.todos, view.progress]), view) };
}

export function mountBurndown(container) {
  const card = section(container, { id: 'burndown', title: 'Burn-down' });
  let width = 0;
  const render = keyed(view => { card.body.replaceChildren(renderBurndown(view.burndown, { width: card.body.clientWidth || 600 })); });
  let lastView;
  new ResizeObserver(() => { if (lastView && Math.abs(card.body.clientWidth - width) > 24) { width = card.body.clientWidth; render(JSON.stringify([lastView.burndown, width]), lastView); } }).observe(card.body);
  return { update: view => { lastView = view; card.setHidden(view.burndown.length < 1); width = card.body.clientWidth; render(JSON.stringify([view.burndown, width]), view); } };
}

const POINT_LABELS = { decision: 'Decision', finding: 'Finding', risk: 'Risk', question: 'Open question', note: 'Note' };
export function mountPoints(container) {
  const card = section(container, { id: 'points', title: 'Key points' });
  const list = el('ul', undefined, 'sc-points'); card.body.append(list);
  const empty = emptyNote('No key points yet.'); card.body.append(empty);
  const render = keyed(view => {
    empty.hidden = view.points.length > 0;
    list.replaceChildren(...view.points.map(point => {
      const li = el('li', undefined, 'sc-point'); li.dataset.kind = point.kind;
      li.append(el('span', POINT_LABELS[point.kind] ?? point.kind, 'sc-badge'), el('p', point.text));
      return li;
    }));
  });
  return { update: view => render(JSON.stringify(view.points), view) };
}

const EVENT_LABELS = { info: 'Update', milestone: 'Milestone', tool: 'Tool', test: 'Tests', commit: 'Commit', warning: 'Warning', error: 'Error', user: 'You' };
export function mountTimeline(container, { limit = 60 } = {}) {
  const card = section(container, { id: 'timeline', title: 'Timeline' });
  const list = el('ol', undefined, 'sc-timeline'); card.body.append(list);
  const empty = emptyNote('No activity yet.'); card.body.append(empty);
  const more = button('Show older', () => { shown += limit; render(JSON.stringify([lastView.events, shown]), lastView); });
  card.body.append(more);
  let shown = limit, lastView;
  const render = keyed(view => {
    empty.hidden = view.events.length > 0;
    more.hidden = view.events.length <= shown;
    list.replaceChildren(...view.events.slice(0, shown).map(event => {
      const li = el('li', undefined, 'sc-event'); li.dataset.kind = event.kind;
      const head = el('div', undefined, 'sc-event-head');
      head.append(el('span', EVENT_LABELS[event.kind] ?? event.kind, 'sc-badge'), timeEl(event.at));
      const href = event.url && safeHref(event.url);
      const body = href ? Object.assign(el('a', event.text), { href, rel: 'noopener noreferrer', target: '_blank' }) : el('p', event.text);
      li.append(head, body);
      if (event.detail) { const d = el('details'); d.append(el('summary', 'Details'), el('pre', event.detail)); li.append(d); }
      return li;
    }));
  });
  return { update: view => { lastView = view; render(JSON.stringify([view.events, shown]), view); } };
}

/** Machine monitoring: every `machine.<metric>` chart as a tile with its value, unit and trend. */
export function mountMetrics(container, { prefix = 'machine.' } = {}) {
  const card = section(container, { id: 'metrics', title: 'Machine' });
  const grid = el('div', undefined, 'sc-metrics'); card.body.append(grid);
  const render = keyed(view => {
    const metrics = view.charts.filter(item => item.id.startsWith(prefix));
    card.setHidden(!metrics.length);
    if (!metrics.length) return;
    card.meta.replaceChildren(document.createTextNode('Updated '), timeEl(Math.max(...metrics.map(item => item.updatedAt))));
    grid.replaceChildren(...metrics.map((metric, index) => {
      const points = Object.values(metric.series)[0] ?? [];
      const tile = el('div', undefined, 'sc-metric');
      const latest = points.at(-1)?.[1];
      tile.append(el('p', metric.title, 'sc-metric-name'), el('p', latest === undefined ? '—' : formatValue(latest, metric.unit), 'sc-metric-value'),
        renderSparkline(points.slice(-120), { color: `var(--series-${(index % 8) + 1})` }));
      const values = points.map(p => p[1]);
      if (values.length) tile.append(el('p', `min ${formatValue(Math.min(...values), metric.unit)} · max ${formatValue(Math.max(...values), metric.unit)}`, 'sc-metric-range'));
      return tile;
    }));
  });
  return { update: view => render(JSON.stringify(view.charts.filter(item => item.id.startsWith(prefix))), view) };
}

/** Every chart except the machine one, each with legend, readout and data table. */
export function mountCharts(container, { excludePrefix = 'machine.' } = {}) {
  const card = section(container, { id: 'charts', title: 'Charts' });
  let lastView, width = 0;
  const render = keyed(view => {
    const charts = view.charts.filter(chart => !chart.id.startsWith(excludePrefix));
    card.setHidden(charts.length === 0);
    card.body.replaceChildren(...charts.map(chart => {
      const block = el('div', undefined, 'sc-chart');
      block.append(el('h3', chart.title));
      block.append(renderChart({ title: chart.title, kind: chart.kind, unit: chart.unit, width: card.body.clientWidth || 600,
        series: Object.entries(chart.series).map(([name, points]) => ({ name, points })) }));
      return block;
    }));
  });
  new ResizeObserver(() => { if (lastView && Math.abs(card.body.clientWidth - width) > 24) { width = card.body.clientWidth; render(JSON.stringify([lastView.charts, width]), lastView); } }).observe(card.body);
  return { update: view => { lastView = view; width = card.body.clientWidth; render(JSON.stringify([view.charts, width]), view); } };
}

const ARTIFACT_LABELS = { link: 'Link', pr: 'Pull request', commit: 'Commit', file: 'File', doc: 'Document', preview: 'Preview', screenshot: 'Screenshot', build: 'Build' };
export function mountArtifacts(container) {
  const card = section(container, { id: 'artifacts', title: 'Artifacts' });
  const list = el('ul', undefined, 'sc-artifacts'); card.body.append(list);
  const empty = emptyNote('No artifacts yet.'); card.body.append(empty);
  const render = keyed(view => {
    empty.hidden = view.artifacts.length > 0;
    list.replaceChildren(...view.artifacts.map(item => {
      const li = el('li', undefined, 'sc-artifact');
      const href = item.url && safeHref(item.url);
      li.append(el('span', ARTIFACT_LABELS[item.kind] ?? item.kind, 'sc-badge'));
      li.append(href ? Object.assign(el('a', item.title), { href, rel: 'noopener noreferrer', target: '_blank' }) : el('strong', item.title));
      if (item.note) li.append(el('p', item.note, 'sc-detail'));
      return li;
    }));
  });
  return { update: view => render(JSON.stringify(view.artifacts), view) };
}

/**
 * Set every component's zero-record line from `zeroRecordState(history)`
 * (shared/helpers/persisted-view.mjs): its own text ("No tasks yet.") only when the state is
 * `empty` (this device is current), otherwise the joining, syncing or offline text, so a first
 * visit never claims a session is empty while its history is still arriving.
 */
export function markZeroRecords(root, zero) {
  for (const node of root.querySelectorAll('.sc-empty[data-empty]')) {
    const text = !zero || zero.kind === 'empty' ? node.dataset.empty : zero.text;
    if (node.textContent !== text) node.textContent = text;
    node.dataset.state = zero?.kind ?? 'empty';
  }
}

/** Refresh relative times (“2 minutes ago”) without re-rendering. */
export function tickRelativeTimes(root = document) {
  const timer = setInterval(() => { for (const node of root.querySelectorAll('time[data-at]')) node.textContent = ago(Number(node.dataset.at)); }, 30_000);
  return () => clearInterval(timer);
}

export const SESSION_STYLE = String.raw`
.sc-card{background:var(--surface-1);border:1px solid var(--border);border-radius:16px;padding:16px 18px;min-width:0}
.sc-card[hidden]{display:none!important}
.sc-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px}
.sc-card-head h2{font-size:1rem;margin:0;letter-spacing:.01em}.sc-card-meta{margin:0;color:var(--text-secondary);font-size:.85rem;text-align:right}
.sc-card-now{background:linear-gradient(135deg,var(--hero-a),var(--hero-b));border-color:transparent}
.sc-phase{display:inline-block;font-size:.78rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;padding:3px 10px;border-radius:999px;background:var(--chip);color:var(--chip-text)}
.sc-phase[data-phase=waiting],.sc-phase[data-phase=blocked]{background:var(--warn-bg);color:var(--warn-text)}
.sc-phase[data-phase=done],.sc-phase[data-phase=ended]{background:var(--ok-bg);color:var(--ok-text)}
.sc-now-text{font-size:1.45rem;line-height:1.25;font-weight:650;margin:10px 0 4px;overflow-wrap:anywhere}.sc-now-detail{margin:0 0 8px;color:var(--text-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.sc-progress{height:8px;border-radius:999px;background:var(--track);overflow:hidden;margin-top:10px}.sc-progress span{display:block;height:100%;background:var(--accent);border-radius:999px;transition:width .4s}
.sc-progress-text{margin:6px 0 0;color:var(--text-secondary);font-size:.85rem}
.sc-actions{display:flex;flex-wrap:wrap;gap:8px}.sc-button{font:inherit;font-size:.95rem;min-height:44px;padding:8px 14px;border-radius:12px;border:1px solid var(--border-strong);background:var(--surface-2);color:var(--text-primary);cursor:pointer}
.sc-button:hover{border-color:var(--accent)}.sc-button:disabled{opacity:.5;cursor:default}.sc-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}.sc-danger{color:var(--danger);border-color:var(--danger)}
.sc-action-status{margin:8px 0 0;color:var(--text-secondary);font-size:.85rem;min-height:1.2em}
.sc-empty{color:var(--text-secondary);margin:4px 0}.sc-empty[hidden]{display:none}
.sc-badge{display:inline-block;font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--text-secondary);margin-right:8px}
.sc-decisions,.sc-points,.sc-timeline,.sc-artifacts,.sc-todos{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.sc-decision{border:1px solid var(--warn-border);background:var(--warn-soft);border-radius:12px;padding:12px}.sc-decision h3{margin:4px 0;font-size:1.05rem;overflow-wrap:anywhere}
.sc-decision.sc-decided{border-color:var(--border);background:transparent;opacity:.85}.sc-outcome{margin:6px 0 0;font-weight:600}
.sc-decision label{display:block;font-size:.85rem;color:var(--text-secondary);margin:8px 0 4px}
.sc-decision textarea{box-sizing:border-box;width:100%;font:inherit;padding:8px 10px;border-radius:10px;border:1px solid var(--border-strong);background:var(--surface-1);color:var(--text-primary);margin-bottom:8px}
.sc-detail{margin:4px 0 0;color:var(--text-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.sc-todo{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:4px 10px;padding:6px 0;border-bottom:1px solid var(--grid)}
.sc-todo:last-child{border-bottom:0}.sc-todo input{width:20px;height:20px;margin:0;accent-color:var(--accent)}
.sc-todo label{display:flex;gap:8px;align-items:baseline;min-width:0;cursor:pointer}.sc-todo-title{overflow-wrap:anywhere}
.sc-todo[data-state=done] .sc-todo-title,.sc-todo[data-state=skipped] .sc-todo-title{color:var(--text-secondary);text-decoration:line-through}
.sc-todo[data-state=active] .sc-todo-state{color:var(--accent);font-weight:700}
.sc-todo[data-state=blocked] .sc-todo-state{color:var(--warn-text)}
.sc-todo-state,.sc-todo-estimate{font-size:.8rem;color:var(--text-secondary);white-space:nowrap}.sc-todo .sc-detail{grid-column:2/-1}
.sc-point{border-left:3px solid var(--accent);padding:2px 0 2px 12px}.sc-point p{margin:2px 0 0;overflow-wrap:anywhere}
.sc-point[data-kind=risk]{border-color:var(--danger)}.sc-point[data-kind=question]{border-color:var(--warn-border)}.sc-point[data-kind=decision]{border-color:var(--series-7)}
.sc-event{position:relative;padding:0 0 0 18px}.sc-event::before{content:"";position:absolute;left:3px;top:6px;width:8px;height:8px;border-radius:50%;background:var(--text-secondary)}
.sc-event[data-kind=milestone]::before{background:var(--accent)}.sc-event[data-kind=error]::before{background:var(--danger)}.sc-event[data-kind=warning]::before{background:var(--warn-border)}
.sc-event-head{display:flex;gap:8px;align-items:baseline;font-size:.8rem;color:var(--text-secondary)}.sc-event p,.sc-event a{margin:2px 0 0;display:block;overflow-wrap:anywhere}
.sc-event pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.82rem;background:var(--surface-2);padding:8px;border-radius:8px}
.sc-metrics{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.sc-metric{border:1px solid var(--border);border-radius:12px;padding:10px 12px;background:var(--surface-2)}.sc-metric p{margin:0}
.sc-metric-name{font-size:.8rem;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.05em}.sc-metric-value{font-size:1.5rem;font-weight:700;font-variant-numeric:tabular-nums}
.sc-metric-range{font-size:.75rem;color:var(--text-secondary)}.sc-chart+.sc-chart{margin-top:18px}.sc-chart h3{font-size:.95rem;margin:0 0 6px}
.sc-artifact a,.sc-artifact strong{overflow-wrap:anywhere}
${CHART_STYLE}`;
