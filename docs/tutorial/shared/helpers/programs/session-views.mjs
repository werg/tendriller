/** @typedef {import('../session-companion.mjs').SessionView} SessionView */
/** A materialized SQLite row. @typedef {unknown[]} Row */
/** The rows the reducer's query answers, by name. @typedef {Partial<Record<'todos' | 'points' | 'events' | 'charts' | 'series' | 'artifacts' | 'data' | 'itemMeta', Row[]> & { meta: [string, ...unknown[]][] }>} SessionRows */
/** @typedef {import('../session-companion.mjs').SessionItemMeta} SessionItemMeta */

const parseMeta = (/** @type {[string, ...unknown[]][]} */ rows) => Object.fromEntries(rows.map(([key, value, author, ts]) => {
  try { return [key, { ...JSON.parse(String(value)), author: String(author), at: Number(ts) }]; } catch { return [key, null]; }
}));

/**
 * Remaining and total planned work over time, from the task rows (estimates default to 1).
 * @param {readonly { createdAt: number, estimate: number, doneAt: number | null, removedAt?: number | null }[]} todos
 * @returns {SessionView['burndown']}
 */
export function burndown(todos) {
  /** @type {[number, number, number][]} */
  const changes = [];
  for (const todo of todos) {
    changes.push([todo.createdAt, todo.estimate, 0]);
    const end = todo.removedAt ?? null;
    if (todo.doneAt !== null && (end === null || todo.doneAt <= end)) changes.push([todo.doneAt, -todo.estimate, 0]);
    else if (end !== null) changes.push([end, -todo.estimate, -todo.estimate]);
  }
  changes.sort((a, b) => a[0] - b[0]);
  /** @type {any[]} `any`: a cast at the `at(-1)` read would be compiled into the pinned program. */
  const points = [];
  let remaining = 0, scope = 0;
  for (const [at, delta, scopeDelta] of changes) {
    remaining += delta;
    scope += delta > 0 ? delta : scopeDelta;
    const value = { at, remaining: Math.max(0, round(remaining)), scope: Math.max(0, round(scope)) };
    if (points.length && points.at(-1).at === at) points[points.length - 1] = value;
    else points.push(value);
  }
  return points;
}
const round = (/** @type {number} */ value) => Math.round(value * 1000) / 1000;

/**
 * Shape the reducer's rows into the companion page model. Pure; usable in tests and on the agent side.
 * @param {SessionRows} raw
 * @returns {Omit<SessionView, 'decisions'>}
 */
export function shapeSessionView(raw) {
  const meta = parseMeta(raw.meta ?? []);
  /** @type {Map<string, SessionItemMeta>} */
  const itemMeta = new Map();
  for (const [kind, itemId, encoded] of raw.itemMeta ?? []) {
    try { itemMeta.set(`${kind}:${itemId}`, JSON.parse(String(encoded))); } catch { /* ignore */ }
  }
  /** @type {SessionView['data']} */
  const data = {};
  /** @type {SessionView['dataMeta']} */
  const dataMeta = {};
  for (const [key, encoded, author, ts] of raw.data ?? []) {
    try {
      data[String(key)] = JSON.parse(String(encoded));
      dataMeta[String(key)] = { author: String(author), at: Number(ts) };
    } catch { /* ignore */ }
  }
  const todos = (raw.todos ?? []).map(([id, title, state, estimate, note, position, created, done, removed, updated]) => ({
    id: String(id), title: String(title), state: String(state), estimate: Number(estimate), note: note === null ? null : String(note), position: Number(position),
    createdAt: Number(created), doneAt: done === null ? null : Number(done), removedAt: removed === null ? null : Number(removed), updatedAt: Number(updated),
    ...(itemMeta.has(`todo:${id}`) ? { meta: itemMeta.get(`todo:${id}`) } : {}),
  }));
  /** @type {SessionView['charts']} */
  const charts = (raw.charts ?? []).map(([id, title, kind, unit, ts]) => ({ id: String(id), title: String(title), kind: String(kind), unit: String(unit), updatedAt: Number(ts), series: {} }));
  const byChart = new Map(charts.map(chart => [chart.id, chart]));
  for (const [chart, name, x, y] of raw.series ?? []) {
    const target = byChart.get(String(chart));
    if (target) (target.series[String(name)] ??= []).push([Number(x), Number(y)]);
  }
  const plan = todos.filter(todo => todo.removedAt === null);
  const done = plan.filter(todo => todo.state === 'done' || todo.state === 'skipped');
  return {
    session: meta.session ?? null,
    status: meta.status ?? null,
    todos: plan,
    progress: { done: done.length, total: plan.length, points: round(done.reduce((sum, t) => sum + t.estimate, 0)), totalPoints: round(plan.reduce((sum, t) => sum + t.estimate, 0)) },
    burndown: burndown(todos),
    points: (raw.points ?? []).map(([id, text, kind, ts, author]) => ({ id: String(id), text: String(text), kind: String(kind), at: Number(ts), author: String(author), ...(itemMeta.has(`point:${id}`) ? { meta: itemMeta.get(`point:${id}`) } : {}) })),
    events: (raw.events ?? []).map(([op, ts, kind, text, detail, url, author]) => ({ id: String(op), at: Number(ts), kind: String(kind), text: String(text), detail: detail === null ? null : String(detail), url: url === null ? null : String(url), author: String(author), ...(itemMeta.has(`event:${op}`) ? { meta: itemMeta.get(`event:${op}`) } : {}) })),
    charts,
    artifacts: (raw.artifacts ?? []).map(([id, title, kind, url, note, ts]) => ({ id: String(id), title: String(title), kind: String(kind), url: url === null ? null : String(url), note: note === null ? null : String(note), at: Number(ts), ...(itemMeta.has(`artifact:${id}`) ? { meta: itemMeta.get(`artifact:${id}`) } : {}) })),
    data,
    dataMeta,
  };
}

