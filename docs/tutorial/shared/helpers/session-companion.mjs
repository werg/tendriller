// Session companion pages: one page per agentic session (a Claude Code, Codex or other agent
// conversation) that shows what the agent is doing and lets the person steer it.
//
// One `chronolog:sqlite` topic (`session`) holds what the agent publishes (status, todos,
// key points, a timeline, chart series, artifacts, decision requests) and what people decide
// (approvals and answers). Chat and remote-control messages reuse the agent request pipe
// (`agent/message`, `agent/receipt` in agent-requests.mjs), so every delivery bridge and the
// Claude Code hooks see page messages the same way.
//
// The module is browser-safe. `createCompanion(session)` is the tiny agent-side API:
//   const c = createCompanion(session);
//   await c.status('Running tests');            await c.todos.set([{ id: 'a', title: 'Write tests' }]);
//   await c.metrics.push('cpu', 42);            await c.chart.series('tests', 'passed', [[Date.now(), 12]]);
//   await c.notes.keyPoint('Chose SQLite');     await c.log.event('Build passed', { kind: 'milestone' });
import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { agentRequestTopics, readAgentFeed } from './agent-requests.mjs';
import { RETAINED_FEED_REDUCER_SOURCE } from './retained-feed.mjs';

export const SESSION_TOPIC = 'session';
export const PHASES = Object.freeze(['starting', 'working', 'waiting', 'blocked', 'paused', 'done', 'ended']);
export const TODO_STATES = Object.freeze(['pending', 'active', 'done', 'blocked', 'skipped']);
export const POINT_KINDS = Object.freeze(['decision', 'finding', 'risk', 'question', 'note']);
export const EVENT_KINDS = Object.freeze(['info', 'milestone', 'tool', 'test', 'commit', 'warning', 'error', 'user']);
export const ARTIFACT_KINDS = Object.freeze(['link', 'pr', 'commit', 'file', 'doc', 'preview', 'screenshot', 'build']);
export const CHART_KINDS = Object.freeze(['line', 'area', 'bar']);
export const CONTROL_ACTIONS = Object.freeze(['pause', 'resume', 'stop', 'status']);
/** Bounds the reducer enforces; the agent-side API respects them before signing. */
export const LIMITS = Object.freeze({ todos: 500, points: 200, events: 1000, charts: 32, seriesPerChart: 8, pointsPerSeries: 1000, artifacts: 200, decisions: 200, data: 64 });

/**
 * The deterministic reducer, pinned in `$reducers` and run in QuickJS-NG on every replica.
 * Topic state is only `{ dbRoot }`; each op touches the SQLite pages it changes.
 * Every writer may publish progress. Only a non-agent member may decide a request, so an
 * agent can never approve its own request (`ctx.can('agent')`).
 */
export const SESSION_REDUCER_SOURCE = String.raw`
import { withDb } from 'chronolog/sqlite-helpers';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS todos (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, estimate REAL NOT NULL, note TEXT, position INTEGER NOT NULL, created_ts INTEGER NOT NULL, done_ts INTEGER, removed_ts INTEGER, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS points (id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL, ts INTEGER NOT NULL, author TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS events (op TEXT PRIMARY KEY NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, detail TEXT, url TEXT, author TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS events_ts ON events (ts)',
  'CREATE TABLE IF NOT EXISTS charts (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS series (chart TEXT NOT NULL, name TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, op TEXT NOT NULL, PRIMARY KEY (chart, name, x, op))',
  'CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, url TEXT, note TEXT, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, options TEXT NOT NULL, requested_by TEXT NOT NULL, requested_ts INTEGER NOT NULL, decision TEXT, note TEXT, decided_by TEXT, decided_ts INTEGER)',
  'CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS item_meta (kind TEXT NOT NULL, id TEXT NOT NULL, meta TEXT NOT NULL, PRIMARY KEY (kind, id))',
];
const LIMITS = { todos: 500, points: 200, events: 1000, charts: 32, seriesPerChart: 8, pointsPerSeries: 1000, artifacts: 200, decisions: 200, data: 64 };
const PHASES = ['starting', 'working', 'waiting', 'blocked', 'paused', 'done', 'ended'];
const TODO_STATES = ['pending', 'active', 'done', 'blocked', 'skipped'];
const POINT_KINDS = ['decision', 'finding', 'risk', 'question', 'note'];
const EVENT_KINDS = ['info', 'milestone', 'tool', 'test', 'commit', 'warning', 'error', 'user'];
const ARTIFACT_KINDS = ['link', 'pr', 'commit', 'file', 'doc', 'preview', 'screenshot', 'build'];
const CHART_KINDS = ['line', 'area', 'bar'];

class Reject { constructor(code) { this.code = code; } }
const reject = code => { throw new Reject(code); };
const text = (value, max, code) => {
  if (typeof value !== 'string') reject(code);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) reject(code);
  return trimmed;
};
const optional = (value, max, code) => value === undefined || value === null || value === '' ? null : text(value, max, code);
const id = (value, code = 'invalid_id') => { const v = text(value, 128, code); if (!/^[A-Za-z0-9._:-]+$/.test(v)) reject(code); return v; };
const oneOf = (value, list, fallback, code) => value === undefined ? fallback : list.includes(value) ? value : reject(code);
const finite = (value, code) => (typeof value === 'number' && Number.isFinite(value)) ? value : reject(code);
const url = value => {
  if (value === undefined || value === null || value === '') return null;
  const v = text(value, 2000, 'invalid_url');
  if (!/^(https?:\/\/|\/|#)/.test(v)) reject('invalid_url');
  return v;
};
const count = (db, sql, params) => Number(db.query(sql, params || []).rows[0][0]);

function setMeta(db, key, value, tx) {
  db.exec('INSERT OR REPLACE INTO meta (key, value, author, ts) VALUES (?, ?, ?, ?)', [key, JSON.stringify(value), tx.author, Number(tx.authorTimestampMs)], { mode: 'admin' });
}

function setItemMeta(db, kind, itemId, metaValue) {
  if (metaValue === undefined) return;
  db.exec('CREATE TABLE IF NOT EXISTS item_meta (kind TEXT NOT NULL, id TEXT NOT NULL, meta TEXT NOT NULL, PRIMARY KEY (kind, id))', [], { mode: 'admin' });
  if (metaValue === null || metaValue === '') {
    db.exec('DELETE FROM item_meta WHERE kind = ? AND id = ?', [kind, itemId], { mode: 'admin' });
    return;
  }
  let parsed = metaValue;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { reject('invalid_meta'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reject('invalid_meta');
  const encoded = JSON.stringify(parsed);
  if (encoded.length > 4096) reject('invalid_meta');
  db.exec('INSERT OR REPLACE INTO item_meta (kind, id, meta) VALUES (?, ?, ?)', [kind, itemId, encoded], { mode: 'admin' });
}

function upsertTodo(db, item, tx, position) {
  const todoId = id(item.id);
  const now = Number(tx.authorTimestampMs);
  const prior = db.query('SELECT title, state, estimate, note, position, done_ts FROM todos WHERE id = ?', [todoId]).rows[0];
  const title = item.title === undefined && prior ? String(prior[0]) : text(item.title, 300, 'invalid_todo');
  const state = item.state === undefined ? (prior ? String(prior[1]) : 'pending') : oneOf(item.state, TODO_STATES, 'pending', 'invalid_todo_state');
  const estimate = item.estimate === undefined ? (prior ? Number(prior[2]) : 1) : finite(item.estimate, 'invalid_estimate');
  if (estimate < 0 || estimate > 1000) reject('invalid_estimate');
  const note = item.note === undefined ? (prior ? prior[3] : null) : optional(item.note, 1000, 'invalid_note');
  const pos = position ?? (prior ? Number(prior[4]) : count(db, 'SELECT COUNT(*) FROM todos', []));
  if (!prior && count(db, 'SELECT COUNT(*) FROM todos', []) >= LIMITS.todos) reject('too_many_todos');
  const finished = state === 'done' || state === 'skipped';
  const doneTs = finished ? (prior && prior[5] !== null && prior[5] !== undefined ? Number(prior[5]) : now) : null;
  db.exec('INSERT INTO todos (id, title, state, estimate, note, position, created_ts, done_ts, removed_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET title = excluded.title, state = excluded.state, estimate = excluded.estimate, note = excluded.note, position = excluded.position, done_ts = excluded.done_ts, removed_ts = NULL, updated_ts = excluded.updated_ts',
    [todoId, title, state, estimate, note, pos, now, doneTs, now], { mode: 'admin' });
  setItemMeta(db, 'todo', todoId, item.meta);
}

function trimEvents(db) {
  const excess = count(db, 'SELECT COUNT(*) FROM events', []) - LIMITS.events;
  if (excess > 0) db.exec('DELETE FROM events WHERE op IN (SELECT op FROM events ORDER BY ts, op LIMIT ?)', [excess], { mode: 'admin' });
}

const actions = {
  setStatus(db, input, tx) {
    const value = {
      text: text(input.text, 280, 'invalid_status'),
      phase: oneOf(input.phase, PHASES, 'working', 'invalid_phase'),
      detail: optional(input.detail, 2000, 'invalid_detail'),
      progress: input.progress === undefined || input.progress === null ? null : finite(input.progress, 'invalid_progress'),
    };
    if (value.progress !== null && (value.progress < 0 || value.progress > 1)) reject('invalid_progress');
    setMeta(db, 'status', value, tx);
  },
  setSession(db, input, tx) {
    const prior = db.query('SELECT value FROM meta WHERE key = ?', ['session']).rows[0];
    const current = prior ? JSON.parse(String(prior[0])) : {};
    const next = { ...current };
    if (input.title !== undefined) next.title = text(input.title, 200, 'invalid_title');
    if (input.goal !== undefined) next.goal = optional(input.goal, 2000, 'invalid_goal');
    if (input.state !== undefined) next.state = oneOf(input.state, ['active', 'paused', 'ended'], 'active', 'invalid_state');
    if (input.host !== undefined) next.host = optional(input.host, 64, 'invalid_host');
    if (input.repo !== undefined) next.repo = optional(input.repo, 300, 'invalid_repo');
    setMeta(db, 'session', next, tx);
  },
  setTodos(db, input, tx) {
    if (!Array.isArray(input.items) || input.items.length > LIMITS.todos) reject('invalid_todos');
    const seen = new Set();
    input.items.forEach((item, index) => { if (!item || typeof item !== 'object') reject('invalid_todo'); seen.add(id(item.id)); upsertTodo(db, item, tx, index); });
    // Items a full list no longer names leave the plan but stay in the burn-down history.
    const now = Number(tx.authorTimestampMs);
    for (const row of db.query('SELECT id FROM todos WHERE removed_ts IS NULL', []).rows) {
      if (!seen.has(String(row[0]))) db.exec('UPDATE todos SET removed_ts = ?, updated_ts = ? WHERE id = ?', [now, now, String(row[0])], { mode: 'admin' });
    }
  },
  upsertTodo(db, input, tx) { upsertTodo(db, input, tx); },
  removeTodo(db, input, tx) {
    const now = Number(tx.authorTimestampMs);
    db.exec('UPDATE todos SET removed_ts = ?, updated_ts = ? WHERE id = ?', [now, now, id(input.id)], { mode: 'admin' });
  },
  addPoint(db, input, tx) {
    const pointId = id(input.id);
    if (!count(db, 'SELECT COUNT(*) FROM points WHERE id = ?', [pointId]) && count(db, 'SELECT COUNT(*) FROM points', []) >= LIMITS.points) reject('too_many_points');
    db.exec('INSERT OR REPLACE INTO points (id, text, kind, ts, author) VALUES (?, ?, ?, ?, ?)',
      [pointId, text(input.text, 600, 'invalid_point'), oneOf(input.kind, POINT_KINDS, 'note', 'invalid_kind'), Number(tx.authorTimestampMs), tx.author], { mode: 'admin' });
    setItemMeta(db, 'point', pointId, input.meta);
  },
  removePoint(db, input) {
    const pointId = id(input.id);
    db.exec('DELETE FROM points WHERE id = ?', [pointId], { mode: 'admin' });
    setItemMeta(db, 'point', pointId, null);
  },
  logEvent(db, input, tx) {
    db.exec('INSERT OR REPLACE INTO events (op, ts, kind, text, detail, url, author) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [tx.opId, Number(tx.authorTimestampMs), oneOf(input.kind, EVENT_KINDS, 'info', 'invalid_kind'), text(input.text, 500, 'invalid_event'),
        optional(input.detail, 4000, 'invalid_detail'), url(input.url), tx.author], { mode: 'admin' });
    setItemMeta(db, 'event', tx.opId, input.meta);
    trimEvents(db);
  },
  pushSeries(db, input, tx) {
    const chart = id(input.chart, 'invalid_chart');
    const known = count(db, 'SELECT COUNT(*) FROM charts WHERE id = ?', [chart]);
    if (!known && count(db, 'SELECT COUNT(*) FROM charts', []) >= LIMITS.charts) reject('too_many_charts');
    const prior = db.query('SELECT title, kind, unit FROM charts WHERE id = ?', [chart]).rows[0];
    const title = input.title === undefined ? (prior ? String(prior[0]) : chart) : text(input.title, 120, 'invalid_title');
    const kind = input.kind === undefined ? (prior ? String(prior[1]) : 'line') : oneOf(input.kind, CHART_KINDS, 'line', 'invalid_kind');
    const unit = input.unit === undefined ? (prior ? String(prior[2]) : '') : (input.unit === '' ? '' : text(input.unit, 24, 'invalid_unit'));
    db.exec('INSERT OR REPLACE INTO charts (id, title, kind, unit, ts) VALUES (?, ?, ?, ?, ?)', [chart, title, kind, unit, Number(tx.authorTimestampMs)], { mode: 'admin' });
    const series = input.series;
    if (!Array.isArray(series) || series.length < 1 || series.length > LIMITS.seriesPerChart) reject('invalid_series');
    for (const entry of series) {
      if (!entry || typeof entry !== 'object') reject('invalid_series');
      const seriesName = id(entry.name, 'invalid_series');
      if (!count(db, 'SELECT COUNT(*) FROM series WHERE chart = ? AND name = ?', [chart, seriesName])
        && count(db, 'SELECT COUNT(DISTINCT name) FROM series WHERE chart = ?', [chart]) >= LIMITS.seriesPerChart) reject('too_many_series');
      const points = entry.points;
      if (!Array.isArray(points) || points.length < 1 || points.length > 500) reject('invalid_points');
      for (const point of points) {
        if (!Array.isArray(point) || point.length !== 2) reject('invalid_points');
        db.exec('INSERT OR REPLACE INTO series (chart, name, x, y, op) VALUES (?, ?, ?, ?, ?)', [chart, seriesName, finite(point[0], 'invalid_points'), finite(point[1], 'invalid_points'), tx.opId], { mode: 'admin' });
      }
      const excess = count(db, 'SELECT COUNT(*) FROM series WHERE chart = ? AND name = ?', [chart, seriesName]) - LIMITS.pointsPerSeries;
      if (excess > 0) db.exec('DELETE FROM series WHERE rowid IN (SELECT rowid FROM series WHERE chart = ? AND name = ? ORDER BY x, op LIMIT ?)', [chart, seriesName, excess], { mode: 'admin' });
    }
  },
  removeChart(db, input) {
    const chart = id(input.chart, 'invalid_chart');
    db.exec('DELETE FROM series WHERE chart = ?', [chart], { mode: 'admin' });
    db.exec('DELETE FROM charts WHERE id = ?', [chart], { mode: 'admin' });
  },
  addArtifact(db, input, tx) {
    const artifactId = id(input.id);
    if (!count(db, 'SELECT COUNT(*) FROM artifacts WHERE id = ?', [artifactId]) && count(db, 'SELECT COUNT(*) FROM artifacts', []) >= LIMITS.artifacts) reject('too_many_artifacts');
    db.exec('INSERT OR REPLACE INTO artifacts (id, title, kind, url, note, ts) VALUES (?, ?, ?, ?, ?, ?)',
      [artifactId, text(input.title, 200, 'invalid_artifact'), oneOf(input.kind, ARTIFACT_KINDS, 'link', 'invalid_kind'), url(input.url), optional(input.note, 1000, 'invalid_note'), Number(tx.authorTimestampMs)], { mode: 'admin' });
    setItemMeta(db, 'artifact', artifactId, input.meta);
  },
  removeArtifact(db, input) {
    const artifactId = id(input.id);
    db.exec('DELETE FROM artifacts WHERE id = ?', [artifactId], { mode: 'admin' });
    setItemMeta(db, 'artifact', artifactId, null);
  },
  setData(db, input, tx) {
    db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)', [], { mode: 'admin' });
    const key = id(input.key, 'invalid_key');
    if (key.length > 64) reject('invalid_key');
    let parsed;
    if (typeof input.json === 'string') {
      try { parsed = JSON.parse(input.json); } catch { reject('invalid_data'); }
    } else if (input.value !== undefined) {
      parsed = input.value;
    } else {
      reject('invalid_data');
    }
    const encoded = JSON.stringify(parsed);
    if (encoded === undefined || encoded.length > 16384) reject('invalid_data');
    if (!count(db, 'SELECT COUNT(*) FROM data WHERE key = ?', [key]) && count(db, 'SELECT COUNT(*) FROM data', []) >= LIMITS.data) reject('too_many_data');
    db.exec('INSERT OR REPLACE INTO data (key, value, author, ts) VALUES (?, ?, ?, ?)', [key, encoded, tx.author, Number(tx.authorTimestampMs)], { mode: 'admin' });
  },
  deleteData(db, input) {
    db.exec('CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)', [], { mode: 'admin' });
    db.exec('DELETE FROM data WHERE key = ?', [id(input.key, 'invalid_key')], { mode: 'admin' });
  },
  requestDecision(db, input, tx) {
    const decisionId = id(input.id);
    if (count(db, 'SELECT COUNT(*) FROM decisions WHERE id = ?', [decisionId])) reject('decision_exists');
    if (count(db, 'SELECT COUNT(*) FROM decisions', []) >= LIMITS.decisions) reject('too_many_decisions');
    const kind = oneOf(input.kind, ['approval', 'question'], 'approval', 'invalid_kind');
    const options = input.options === undefined ? (kind === 'approval' ? ['approve', 'deny'] : []) : input.options;
    if (!Array.isArray(options) || options.length > 8) reject('invalid_options');
    const clean = options.map(option => text(option, 80, 'invalid_options'));
    db.exec('INSERT INTO decisions (id, kind, title, detail, options, requested_by, requested_ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [decisionId, kind, text(input.title, 300, 'invalid_title'), optional(input.detail, 4000, 'invalid_detail'), JSON.stringify(clean), tx.author, Number(tx.authorTimestampMs)], { mode: 'admin' });
  },
  decide(db, input, tx, ctx) {
    if (ctx.can('agent', tx.author)) reject('agent_cannot_decide');
    const decisionId = id(input.id);
    const row = db.query('SELECT kind, options, decision FROM decisions WHERE id = ?', [decisionId]).rows[0];
    if (!row) reject('unknown_decision');
    // The earliest decision in canonical order wins; a later one is rejected, never merged.
    if (row[2] !== null && row[2] !== undefined) reject('already_decided');
    const options = JSON.parse(String(row[1]));
    const decision = text(input.decision, 2000, 'invalid_decision');
    if (String(row[0]) === 'approval' && !options.includes(decision)) reject('invalid_decision');
    db.exec('UPDATE decisions SET decision = ?, note = ?, decided_by = ?, decided_ts = ? WHERE id = ?',
      [decision, optional(input.note, 2000, 'invalid_note'), tx.author, Number(tx.authorTimestampMs), decisionId], { mode: 'admin' });
  },
};

const ROWS = {
  todos: 'SELECT id, title, state, estimate, note, position, created_ts, done_ts, removed_ts, updated_ts FROM todos ORDER BY position, created_ts, id',
  points: 'SELECT id, text, kind, ts, author FROM points ORDER BY ts, id',
  events: 'SELECT op, ts, kind, text, detail, url, author FROM events ORDER BY ts DESC, op DESC LIMIT 300',
  charts: 'SELECT id, title, kind, unit, ts FROM charts ORDER BY id',
  series: 'SELECT chart, name, x, y FROM series ORDER BY chart, name, x',
  artifacts: 'SELECT id, title, kind, url, note, ts FROM artifacts ORDER BY ts DESC, id',
  decisions: 'SELECT id, kind, title, detail, options, requested_by, requested_ts, decision, note, decided_by, decided_ts FROM decisions ORDER BY requested_ts, id',
  meta: 'SELECT key, value, author, ts FROM meta',
  data: 'SELECT key, value, author, ts FROM data ORDER BY key',
  itemMeta: 'SELECT kind, id, meta FROM item_meta',
};

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const input = tx.payload;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'invalid_input' };
    const run = Object.prototype.hasOwnProperty.call(actions, input.action) ? actions[input.action] : null;
    if (!run) return { ok: false, code: 'unknown_action' };
    const cur = state && typeof state === 'object' ? state : {};
    try {
      const dbRoot = withDb(cur.dbRoot ?? null, db => {
        if (!cur.dbRoot) for (const statement of SCHEMA) db.exec(statement, [], { mode: 'admin' });
        run(db, input, tx, ctx);
        return db.commit();
      });
      return { ok: true, state: { dbRoot }, events: [{ topic: 'session.changed', payload: { action: input.action } }] };
    } catch (error) {
      if (error instanceof Reject) return { ok: false, code: error.code };
      throw error;
    }
  },

  query(state) {
    const dbRoot = state && typeof state === 'object' ? state.dbRoot : null;
    if (!dbRoot) return { todos: [], points: [], events: [], charts: [], series: [], artifacts: [], decisions: [], meta: [], data: [], itemMeta: [] };
    return withDb(dbRoot, db => {
      const out = {};
      for (const name of Object.keys(ROWS)) {
        try {
          out[name] = db.query(ROWS[name], []).rows.map(row => row.map(value => value === undefined ? null : value));
        } catch {
          out[name] = [];
        }
      }
      return out;
    });
  },

  describe() {
    return {
      id: 'session-companion',
      version: '1',
      commands: [
        { name: 'setStatus', description: 'Say what the agent is doing now' },
        { name: 'setTodos', description: 'Replace the task list; omitted tasks leave the plan' },
        { name: 'upsertTodo', description: 'Add or change one task' },
        { name: 'addPoint', description: 'Record a key point' },
        { name: 'logEvent', description: 'Add a timeline event' },
        { name: 'pushSeries', description: 'Append chart or metric points' },
        { name: 'addArtifact', description: 'Link an artifact' },
        { name: 'requestDecision', description: 'Ask for an approval or an answer' },
        { name: 'decide', description: 'Approve, deny or answer a request (people only)' },
      ],
      queries: [{ name: 'sessionView', description: 'The whole companion page from one coherent snapshot', input: { type: 'null' } }],
    };
  },
};
`.trimStart();

/** `$reducers` imports and topic bindings: the session topic plus the agent request pipe. */
export const SESSION_EVENT_REDUCER_SOURCE = RETAINED_FEED_REDUCER_SOURCE;

export const sessionImports = Object.freeze({ 'app/session': SESSION_REDUCER_SOURCE, 'app/session-events': SESSION_EVENT_REDUCER_SOURCE });
export const sessionTopics = Object.freeze({
  [SESSION_TOPIC]: Object.freeze({ module: 'app/session' }),
  ...Object.fromEntries(agentRequestTopics.map(name => [name, Object.freeze({ module: 'app/session-events', config: Object.freeze({ eventTopic: name }) })])),
});

const str = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const idSchema = { type: 'string', minLength: 1, maxLength: 128 };
const metaSchema = str(0, 4096);
const todoItem = {
  type: 'object',
  properties: { id: idSchema, title: str(1, 300), state: { type: 'string', enum: [...TODO_STATES] }, estimate: { type: 'number', minimum: 0, maximum: 1000 }, note: str(0, 1000), meta: metaSchema },
  required: ['id'],
  additionalProperties: false,
};
const sessionCommand = (action, description, properties, required = []) => defineCommand({
  description,
  input: { type: 'object', properties, required, additionalProperties: false },
  prepare: input => [{ topic: SESSION_TOPIC, input: { action, ...input } }],
});

export const sessionCommands = Object.freeze({
  setStatus: sessionCommand('setStatus', 'Say what the agent is doing now.', { text: str(1, 280), phase: { type: 'string', enum: [...PHASES] }, detail: str(0, 2000), progress: { type: 'number', minimum: 0, maximum: 1 } }, ['text']),
  setSession: sessionCommand('setSession', 'Set the session title, goal, host, repo or state.', { title: str(1, 200), goal: str(0, 2000), state: { type: 'string', enum: ['active', 'paused', 'ended'] }, host: str(0, 64), repo: str(0, 300) }),
  setTodos: sessionCommand('setTodos', 'Replace the task list; tasks it no longer names leave the plan but stay in the burn-down.', { items: { type: 'array', maxItems: LIMITS.todos, items: todoItem } }, ['items']),
  upsertTodo: sessionCommand('upsertTodo', 'Add or change one task.', todoItem.properties, ['id']),
  removeTodo: sessionCommand('removeTodo', 'Take a task out of the plan.', { id: idSchema }, ['id']),
  addPoint: sessionCommand('addPoint', 'Record a key point.', { id: idSchema, text: str(1, 600), kind: { type: 'string', enum: [...POINT_KINDS] }, meta: metaSchema }, ['id', 'text']),
  removePoint: sessionCommand('removePoint', 'Remove a key point.', { id: idSchema }, ['id']),
  logEvent: sessionCommand('logEvent', 'Add a timeline event.', { text: str(1, 500), kind: { type: 'string', enum: [...EVENT_KINDS] }, detail: str(0, 4000), url: str(0, 2000), meta: metaSchema }, ['text']),
  pushSeries: sessionCommand('pushSeries', 'Append points to a chart or machine metric series.', {
    chart: idSchema, title: str(1, 120), kind: { type: 'string', enum: [...CHART_KINDS] }, unit: str(0, 24),
    series: { type: 'array', minItems: 1, maxItems: LIMITS.seriesPerChart, items: { type: 'object', properties: { name: idSchema, points: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' } } } }, required: ['name', 'points'], additionalProperties: false } },
  }, ['chart', 'series']),
  removeChart: sessionCommand('removeChart', 'Remove a chart and its points.', { chart: idSchema }, ['chart']),
  addArtifact: sessionCommand('addArtifact', 'Link an artifact (PR, commit, file, preview).', { id: idSchema, title: str(1, 200), kind: { type: 'string', enum: [...ARTIFACT_KINDS] }, url: str(0, 2000), note: str(0, 1000), meta: metaSchema }, ['id', 'title']),
  removeArtifact: sessionCommand('removeArtifact', 'Remove an artifact link.', { id: idSchema }, ['id']),
  setData: sessionCommand('setData', 'Store a structured JSON value for custom template views (e.g. verdict, checks, coverage).', { key: { type: 'string', minLength: 1, maxLength: 64 }, json: str(1, 16384) }, ['key', 'json']),
  deleteData: sessionCommand('deleteData', 'Remove a structured data entry.', { key: { type: 'string', minLength: 1, maxLength: 64 } }, ['key']),
  requestDecision: sessionCommand('requestDecision', 'Ask the person for an approval or an answer.', { id: idSchema, kind: { type: 'string', enum: ['approval', 'question'] }, title: str(1, 300), detail: str(0, 4000), options: { type: 'array', maxItems: 8, items: str(1, 80) } }, ['id', 'title']),
  // One operation records the decision and tells the agent through the request pipe, so a
  // bridge or hook that watches chat messages wakes for decisions too.
  decide: defineCommand({
    description: 'Approve, deny or answer a request. Agents cannot decide.',
    input: { type: 'object', properties: { id: idSchema, decision: str(1, 2000), note: str(0, 2000), title: str(0, 300) }, required: ['id', 'decision'], additionalProperties: false },
    prepare: ({ title, ...input }) => [
      { topic: SESSION_TOPIC, input: { action: 'decide', ...input } },
      { topic: 'agent/message', input: { channel: 'chat', to: [], text: decisionText({ title, ...input }).slice(0, 8000), data: JSON.stringify({ kind: 'decision', id: input.id, decision: input.decision }) } },
    ],
  }),
  // A remote-control quick action is a chat message with structured data the agent reads.
  sessionControl: defineCommand({
    description: 'Ask the agent to pause, resume, stop or report its status.',
    input: { type: 'object', properties: { action: { type: 'string', enum: [...CONTROL_ACTIONS] }, note: str(0, 2000) }, required: ['action'], additionalProperties: false },
    prepare: ({ action, note }) => [{ topic: 'agent/message', input: { channel: 'chat', to: [], text: controlText(action, note), data: JSON.stringify({ kind: 'control', action }) } }],
  }),
});

export function decisionText({ id, decision, note, title }) {
  const subject = title ? `“${title}”` : `request ${id}`;
  return `${/^approve$/i.test(decision) ? 'Approved' : /^deny$/i.test(decision) ? 'Denied' : 'Answered'} ${subject}${/^(approve|deny)$/i.test(decision) ? '' : `: ${decision}`}${note ? ` — ${note}` : ''}`;
}
export function controlText(action, note) {
  const base = { pause: 'Please pause after the current step and wait for me.', resume: 'Please resume the work.', stop: 'Please stop: finish the current step safely, then end the work.', status: 'What are you doing right now?' }[action];
  return note ? `${base} ${note}`.slice(0, 8000) : base;
}

const parseMeta = rows => Object.fromEntries(rows.map(([key, value, author, ts]) => {
  try { return [key, { ...JSON.parse(String(value)), author: String(author), at: Number(ts) }]; } catch { return [key, null]; }
}));

/** Remaining and total planned work over time, from the task rows (estimates default to 1). */
export function burndown(todos) {
  const changes = [];
  for (const todo of todos) {
    changes.push([todo.createdAt, todo.estimate, 0]);
    const end = todo.removedAt ?? null;
    if (todo.doneAt !== null && (end === null || todo.doneAt <= end)) changes.push([todo.doneAt, -todo.estimate, 0]);
    else if (end !== null) changes.push([end, -todo.estimate, -todo.estimate]);
  }
  changes.sort((a, b) => a[0] - b[0]);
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
const round = value => Math.round(value * 1000) / 1000;

/** Shape the reducer's rows into the companion page model. Pure; usable in tests and on the agent side. */
export function shapeSessionView(raw) {
  const meta = parseMeta(raw.meta ?? []);
  const itemMeta = new Map();
  for (const [kind, itemId, encoded] of raw.itemMeta ?? []) {
    try { itemMeta.set(`${kind}:${itemId}`, JSON.parse(String(encoded))); } catch { /* ignore */ }
  }
  const data = {};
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
    decisions: (raw.decisions ?? []).map(([id, kind, title, detail, options, by, ts, decision, note, decidedBy, decidedTs]) => ({
      id: String(id), kind: String(kind), title: String(title), detail: detail === null ? null : String(detail), options: JSON.parse(String(options)),
      requestedBy: String(by), requestedAt: Number(ts), decision: decision === null ? null : String(decision), note: note === null ? null : String(note),
      decidedBy: decidedBy === null ? null : String(decidedBy), decidedAt: decidedTs === null ? null : Number(decidedTs),
    })),
    data,
    dataMeta,
  };
}

/** The whole companion page from one coherent materialized snapshot. */
export async function deriveSessionView(view) {
  // A fresh device can read a coherent snapshot before this topic materializes.
  // Only an absent topic is empty; a query failure still reaches the error UI.
  return shapeSessionView((await view.query(SESSION_TOPIC, null)) ?? {});
}

export const sessionQueries = Object.freeze({
  sessionView: defineQuery({
    description: 'Read status, tasks, burn-down, key points, timeline, charts, artifacts and decisions from one coherent snapshot.',
    input: { type: 'null' },
    read: deriveSessionView,
  }),
});

/**
 * Messages from people the agent has not answered yet, oldest first: chat messages that
 * name no other agent and carry no reply from `selfPublicKey`. Each keeps its full
 * `{ author, operationId }` reference for receipts and replies.
 */
export function pendingMessages(feed, { selfPublicKey }) {
  const answered = new Set();
  for (const message of feed.messages ?? []) {
    if (message.author === selfPublicKey && message.inReplyTo) answered.add(`${message.inReplyTo.author}:${message.inReplyTo.operationId}`);
  }
  for (const [key, receipts] of Object.entries(feed.receipts ?? {})) {
    if (receipts.some(receipt => receipt.author === selfPublicKey && receipt.state === 'done')) answered.add(key);
  }
  return (feed.messages ?? []).filter(message => message.author !== selfPublicKey
    && (message.to.length === 0 || message.to.includes('*') || message.to.includes(selfPublicKey))
    && !answered.has(`${message.author}:${message.operationId}`))
    .map(message => {
      let data = null;
      try { data = message.data ? JSON.parse(message.data) : null; } catch { data = null; }
      return { author: message.author, operationId: message.operationId, atMs: message.atMs, text: message.text, kind: data?.kind ?? 'chat', ...(data?.action ? { action: data.action } : {}), ...(data?.id ? { decision: { id: data.id, decision: data.decision } } : {}) };
    });
}

const slugId = (prefix = 'x') => `${prefix}-${globalThis.crypto.randomUUID().slice(0, 12)}`;
const operation = name => `${name}-${globalThis.crypto.randomUUID()}`;

/**
 * The agent-side API over any session that runs this domain: an attached page session
 * (`tendril` attach, `attachPage`) or an `ApplicationSession`. Every call signs one
 * operation with a fresh operation ID and resolves once it is stored locally.
 * `metrics.push` batches points and writes at most one operation per `flushMs`.
 */
export function createCompanion(session, { flushMs = 5_000, now = () => Date.now() } = {}) {
  const submit = (name, input, options = {}) => session.command(name, input, { operationId: options.operationId ?? operation(name) });
  const buffered = new Map(); // chart -> { meta, series: Map<name, points[]> }
  let timer = null, flushing = Promise.resolve();
  const flush = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    const batches = [...buffered.entries()];
    buffered.clear();
    const run = flushing.then(async () => {
      for (const [chart, { meta, series }] of batches) {
        await submit('pushSeries', { chart, ...meta, series: [...series].map(([name, points]) => ({ name, points })) });
      }
    });
    flushing = run.catch(() => {});
    return run;
  };
  const enqueue = (chart, meta, name, points) => {
    const entry = buffered.get(chart) ?? { meta: {}, series: new Map() };
    Object.assign(entry.meta, meta);
    const list = entry.series.get(name) ?? [];
    list.push(...points);
    entry.series.set(name, list.slice(-500));
    buffered.set(chart, entry);
    if (!timer && flushMs > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, flushMs);
    if (flushMs <= 0) return flush();
    return Promise.resolve();
  };
  const encodeMeta = meta => meta === undefined ? undefined : (meta === null ? '' : typeof meta === 'string' ? meta : JSON.stringify(meta));
  return Object.freeze({
    status: (text, { phase, detail, progress } = {}) => submit('setStatus', { text, ...(phase ? { phase } : {}), ...(detail ? { detail } : {}), ...(progress === undefined ? {} : { progress }) }),
    session: input => submit('setSession', input),
    todos: Object.freeze({
      set: items => submit('setTodos', { items: items.map((item, index) => typeof item === 'string' ? { id: `t${index + 1}`, title: item } : { ...item, ...(item.meta !== undefined ? { meta: encodeMeta(item.meta) } : {}) }) }),
      add: (title, { id = slugId('t'), estimate, note, state, meta } = {}) => submit('upsertTodo', { id, title, ...(estimate === undefined ? {} : { estimate }), ...(note ? { note } : {}), ...(state ? { state } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }).then(op => ({ id, op })),
      update: (id, patch) => submit('upsertTodo', { id, ...patch, ...(patch?.meta !== undefined ? { meta: encodeMeta(patch.meta) } : {}) }),
      start: id => submit('upsertTodo', { id, state: 'active' }),
      done: id => submit('upsertTodo', { id, state: 'done' }),
      remove: id => submit('removeTodo', { id }),
    }),
    notes: Object.freeze({
      keyPoint: (text, { kind = 'note', id = slugId('p'), meta } = {}) => submit('addPoint', { id, text, kind, ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
      remove: id => submit('removePoint', { id }),
    }),
    log: Object.freeze({
      event: (text, { kind = 'info', detail, url, meta } = {}) => submit('logEvent', { text, kind, ...(detail ? { detail } : {}), ...(url ? { url } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
    }),
    data: Object.freeze({
      set: (key, value) => submit('setData', { key, json: JSON.stringify(value) }),
      delete: key => submit('deleteData', { key }),
    }),
    metrics: Object.freeze({
      // One chart per metric (`machine.<name>`), so each keeps its own unit.
      push: (name, value, { at = now(), unit, group = 'machine' } = {}) => enqueue(`${group}.${name}`, { title: name, kind: 'line', ...(unit === undefined ? {} : { unit }) }, name, [[at, value]]),
      flush,
    }),
    chart: Object.freeze({
      series: (chart, name, points, { title, kind, unit } = {}) => submit('pushSeries', { chart, ...(title ? { title } : {}), ...(kind ? { kind } : {}), ...(unit === undefined ? {} : { unit }), series: [{ name, points }] }),
      remove: chart => submit('removeChart', { chart }),
    }),
    artifact: (title, { url, kind = 'link', note, id = slugId('a'), meta } = {}) => submit('addArtifact', { id, title, kind, ...(url ? { url } : {}), ...(note ? { note } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
    ask: (title, { options, detail, id = slugId('q') } = {}) => submit('requestDecision', { id, kind: 'question', title, ...(options ? { options } : {}), ...(detail ? { detail } : {}) }).then(op => ({ id, op })),
    approval: (title, { detail, options, id = slugId('d') } = {}) => submit('requestDecision', { id, kind: 'approval', title, ...(options ? { options } : {}), ...(detail ? { detail } : {}) }).then(op => ({ id, op })),
    async view() { return (await session.query('sessionView', null)).value; },
    async inbox() {
      const feed = (await session.query('agentFeed', null)).value;
      return pendingMessages(feed, { selfPublicKey: session.identity.publicKey });
    },
    /** Answer one page message: a durable reply whose `inReplyTo` names the whole original reference. */
    reply: (message, text) => submit('agentMessage', { channel: 'chat', to: [], text, inReplyTo: { author: message.author, operationId: message.operationId } }),
    receipt: (message, state = 'seen', runId = 'session') => submit('agentReceipt', { messageAuthor: message.author, messageOperationId: message.operationId, runId, state }),
    say: text => submit('agentMessage', { channel: 'chat', to: [], text, expectReply: false }),
  });
}

export { readAgentFeed };
