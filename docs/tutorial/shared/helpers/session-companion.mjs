import { pinApplicationInterface } from './pinned-interface.mjs';
import sessionViewsSource from './programs/session-views.source.mjs';
import { shapeSessionView, burndown } from './programs/session-views.mjs';
export { shapeSessionView, burndown };
// Session companion pages: one page per agentic session (a Claude Code, Codex or other agent
// conversation) that shows what the agent is doing and lets the person steer it.
//
// One `chronolog:sqlite` topic (`session`) holds what the agent publishes (status, todos,
// key points, a timeline, chart series, artifacts). Chat, asks (approvals and questions for
// people), their answers and remote-control messages are the page's one conversation (the agent
// pipe in agent-requests.mjs), so every delivery bridge and the Claude Code hooks see page
// messages the same way.
//
// The module is browser-safe. `createCompanion(session)` is the tiny agent-side API:
//   const c = createCompanion(session);
//   await c.status('Running tests');            await c.todos.set([{ id: 'a', title: 'Write tests' }]);
//   await c.metrics.push('cpu', 42);            await c.chart.series('tests', 'passed', [[Date.now(), 12]]);
//   await c.notes.keyPoint('Chose SQLite');     await c.log.event('Build passed', { kind: 'milestone' });
import { createTopicReader, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { readAgentFeed as readPipeAgentFeed, agentRequestCommands, askItems, askPeople, sameAuthor } from './agent-requests.mjs';
import { agentPipe } from './agent-pipe.mjs';

export const SESSION_TOPIC = 'session';
const sessionPipe = agentPipe({ module: 'app/session-agent', topic: SESSION_TOPIC });
export const PHASES = Object.freeze(['starting', 'working', 'waiting', 'blocked', 'paused', 'done', 'ended']);
export const TODO_STATES = Object.freeze(['pending', 'active', 'done', 'blocked', 'skipped']);
export const POINT_KINDS = Object.freeze(['decision', 'finding', 'risk', 'question', 'note']);
export const EVENT_KINDS = Object.freeze(['info', 'milestone', 'tool', 'test', 'commit', 'warning', 'error', 'user']);
export const ARTIFACT_KINDS = Object.freeze(['link', 'pr', 'commit', 'file', 'doc', 'preview', 'screenshot', 'build']);
export const CHART_KINDS = Object.freeze(['line', 'area', 'bar']);
export const CONTROL_ACTIONS = Object.freeze(['pause', 'resume', 'stop', 'status']);
/** Bounds the reducer enforces; the agent-side API respects them before signing. */
export const LIMITS = Object.freeze({ todos: 500, points: 200, events: 1000, charts: 32, seriesPerChart: 8, pointsPerSeries: 1000, artifacts: 200, data: 64 });

/**
 * The deterministic reducer, bound on the page log and run in QuickJS-NG on every replica.
 * Topic state is only `{ dbRoot }`; each op touches the SQLite pages it changes.
 * Every writer may publish progress. Asks and their decisions live in the conversation (the
 * agent pipe), where only a person may decide.
 */
const sessionProgramSource = String.raw`
import agentProgram from 'app/session-agent';
const PIPE_COMMANDS = ${JSON.stringify(Object.keys(agentRequestCommands))};
import { appendEvents } from 'tendriller/retained-feed';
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
  'CREATE TABLE IF NOT EXISTS data (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS item_meta (kind TEXT NOT NULL, id TEXT NOT NULL, meta TEXT NOT NULL, PRIMARY KEY (kind, id))',
];
const LIMITS = { todos: 500, points: 200, events: 1000, charts: 32, seriesPerChart: 8, pointsPerSeries: 1000, artifacts: 200, data: 64 };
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
};

const ROWS = {
  todos: 'SELECT id, title, state, estimate, note, position, created_ts, done_ts, removed_ts, updated_ts FROM todos ORDER BY position, created_ts, id',
  points: 'SELECT id, text, kind, ts, author FROM points ORDER BY ts, id',
  events: 'SELECT op, ts, kind, text, detail, url, author FROM events ORDER BY ts DESC, op DESC LIMIT 300',
  charts: 'SELECT id, title, kind, unit, ts FROM charts ORDER BY id',
  series: 'SELECT chart, name, x, y FROM series ORDER BY chart, name, x',
  artifacts: 'SELECT id, title, kind, url, note, ts FROM artifacts ORDER BY ts DESC, id',
  meta: 'SELECT key, value, author, ts FROM meta',
  data: 'SELECT key, value, author, ts FROM data ORDER BY key',
  itemMeta: 'SELECT kind, id, meta FROM item_meta',
};

const implementation = {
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
    if (!dbRoot) return { todos: [], points: [], events: [], charts: [], series: [], artifacts: [], meta: [], data: [], itemMeta: [] };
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
      ],
      queries: [{ name: 'sessionView', description: 'The whole companion page from one coherent snapshot', input: { type: 'null' } }],
    };
  },
};
${sessionViewsSource}
const applicationProgram = {
  ...implementation,
  reduce(state, tx, ctx) {
    const request = tx.payload;
    if (!request || typeof request.command !== 'string' || !Object.hasOwn(request, 'arguments')) return { ok: false, code: 'invalid_command' };
    // The conversation's commands (messages, receipts, reactions, decisions, room controls)
    if (PIPE_COMMANDS.includes(request.command)) {
      const agent = agentProgram.reduce(state?.agent, tx, ctx);
      return agent.ok ? { ...agent, state: { ...state, agent: agent.state } } : agent;
    }
    const payload = { ...request.arguments, action: request.command };
    if (payload.action === 'sessionControl') {
      if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
      const action = request.arguments.action;
      const text = { pause: 'Please pause after the current step and wait for me.', resume: 'Please resume the work.', stop: 'Please stop: finish the current step safely, then end the work.', status: 'What are you doing right now?' }[action];
      if (!text) return { ok: false, code: 'invalid_control' };
      const agent = appendEvents(state?.agent, tx, ctx, [{ topic: 'agent/message', payload: { channel: 'chat', to: [], text: (text + (payload.note ? ' ' + payload.note : '')).slice(0, 8000), data: JSON.stringify({ kind: 'control', action }) } }]);
      return agent.ok ? { ...agent, state: { ...state, agent: agent.state } } : agent;
    }
    const result = implementation.reduce(state, { ...tx, payload }, ctx);
    if (result.ok) result.state = { ...result.state, agent: state?.agent ?? null };
    return result;
  },
  query(state, request, ctx) {
    if (['agentFeed', 'feed', 'forkResources'].includes(request?.query)) return agentProgram.query(state?.agent, request, ctx);
    const result = implementation.query(state);
    if (request == null) return result;
    return request.query === 'sessionView' ? Program.shapeSessionView(result) : ctx.reject('UNKNOWN_QUERY');
  },
};
`.trimStart();

/** A bounded string schema, as the application schema language states it (`type` stays the literal). @param {number} minLength @param {number} maxLength @returns {{ type: 'string', minLength: number, maxLength: number }} */
const str = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
const idSchema = /** @type {const} */ ({ type: 'string', minLength: 1, maxLength: 128 });
const metaSchema = str(0, 4096);
const todoItem = {
  type: /** @type {const} */ ('object'),
  properties: { id: idSchema, title: str(1, 300), state: { type: /** @type {const} */ ('string'), enum: [...TODO_STATES] }, estimate: { type: /** @type {const} */ ('number'), minimum: 0, maximum: 1000 }, note: str(0, 1000), meta: metaSchema },
  required: ['id'],
  additionalProperties: false,
};
/** @typedef {import('@chronolog/peer-session/browser').ApplicationInputSchema} InputSchema */
/**
 * @param {string} action
 * @param {string} description
 * @param {Readonly<Record<string, InputSchema>>} properties
 * @param {readonly string[]} [required]
 */
const sessionCommand = (action, description, properties, required = []) => defineCommand({
  description,
  input: { type: 'object', properties, required, additionalProperties: false },
  topic: SESSION_TOPIC, command: action,
});

export const sessionCommands = Object.freeze({
  ...sessionPipe.commands,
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
  // A remote-control quick action is a chat message with structured data the agent reads.
  sessionControl: defineCommand({
    description: 'Ask the agent to pause, resume, stop or report its status.',
    input: { type: 'object', properties: { action: { type: 'string', enum: [...CONTROL_ACTIONS] }, note: str(0, 2000) }, required: ['action'], additionalProperties: false },
    topic: SESSION_TOPIC, command: 'sessionControl',
  }),
});

/**
 * @param {'pause' | 'resume' | 'stop' | 'status'} action
 * @param {string} [note]
 */
export function controlText(action, note) {
  const base = { pause: 'Please pause after the current step and wait for me.', resume: 'Please resume the work.', stop: 'Please stop: finish the current step safely, then end the work.', status: 'What are you doing right now?' }[action];
  return note ? `${base} ${note}`.slice(0, 8000) : base;
}

/** The whole companion page from one coherent materialized snapshot. */
const dashboardQueries = ['sessionView', 'agentFeed'].map(query => ({
  topic: SESSION_TOPIC, key: query, input: { query, arguments: null },
}));
/**
 * The companion page model: the `sessionView` rows as `shapeSessionView` shapes them, with the
 * conversation's asks as `decisions`.
 * @typedef {{ severity?: unknown, file?: unknown, [key: string]: unknown }} SessionItemMeta
 * @typedef {{ id: string, title: string, state: string, estimate: number, note: string | null, position: number, createdAt: number, doneAt: number | null, removedAt: number | null, updatedAt: number, meta?: SessionItemMeta }} SessionTodo
 * @typedef {{ id: string, text: string, kind: string, at: number, author: string, meta?: SessionItemMeta }} SessionPoint
 * @typedef {{ id: string, at: number, kind: string, text: string, detail: string | null, url: string | null, author: string, meta?: SessionItemMeta }} SessionEvent
 * @typedef {{ id: string, title: string, kind: string, unit: string, updatedAt: number, series: Record<string, [number, number][]> }} SessionChart
 * @typedef {{ id: string, title: string, kind: string, url: string | null, note: string | null, at: number, meta?: SessionItemMeta }} SessionArtifact
 * @typedef {{ id: string, ref: { readonly messageAuthor: string, readonly messageOperationId: string }, kind: string, title: string, detail: string | null, options: readonly string[], decision: string | null, note: string | null }} SessionDecision
 * @typedef {{ text?: string, phase?: string, detail?: string | null, progress?: number | null, author: string, at: number }} SessionStatus
 * @typedef {object} SessionView
 * @property {{ title?: string, goal?: string | null, state?: string, host?: string | null, author: string, at: number } | null} session
 * @property {SessionStatus | null} status
 * @property {SessionTodo[]} todos
 * @property {{ done: number, total: number, points: number, totalPoints: number }} progress
 * @property {{ at: number, remaining: number, scope: number }[]} burndown
 * @property {SessionPoint[]} points
 * @property {SessionEvent[]} events
 * @property {SessionChart[]} charts
 * @property {SessionArtifact[]} artifacts
 * @property {SessionDecision[]} decisions
 * @property {Record<string, unknown>} data
 * @property {Record<string, { author: string, at: number }>} dataMeta
 */
/**
 * @param {unknown} result The `sessionView` answer.
 * @param {unknown} feed The `agentFeed` answer.
 * @returns {SessionView}
 */
const dashboard = (result, feed) => ({ .../** @type {Omit<SessionView, 'decisions'>} */ (result ?? shapeSessionView({})), decisions: askItems(/** @type {Parameters<typeof askItems>[0]} */ (feed)) });

/** A captured view or a session, asked by topic. @typedef {{ query(topic: string, input: { query: string, arguments: null }): unknown }} SessionQueryView */

/** @param {SessionQueryView} view */
export async function deriveSessionView(view) {
  const [summary, feed] = dashboardQueries;
  return dashboard(await view.query(summary.topic, summary.input), await view.query(feed.topic, feed.input));
}

/** One bounded reader per attachment. Both dashboard queries see the same pinned revision. */
export function createSessionReader() {
  const reader = /** @type {ReturnType<typeof createTopicReader<SessionView>>} */ (createTopicReader({
    queries: () => dashboardQueries,
    assemble: (_, values) => dashboard(values.get('sessionView'), values.get('agentFeed')),
  }));
  return (/** @type {SessionQueryView & Partial<Pick<import('@chronolog/peer-session/browser').TopicReaderView, 'stateRoot' | 'bindingsRoot' | 'authorityRoot' | 'topics' | 'topicSource' | 'queryMany'>>} */ view) => view.stateRoot && typeof view.topicSource === 'function'
    ? reader.derive(/** @type {Parameters<typeof reader.derive>[0]} */ (/** @type {unknown} */ (view))) : deriveSessionView(view);
}

export const sessionQueries = Object.freeze({
  ...sessionPipe.queries,
  sessionView: defineQuery({
    description: 'Read status, tasks, burn-down, key points, timeline, charts and artifacts from one coherent snapshot.',
    input: { type: 'null' },
    topic: SESSION_TOPIC, query: 'sessionView',
  }),
});

export const SESSION_REDUCER_SOURCE = pinApplicationInterface(sessionProgramSource, { topic: SESSION_TOPIC, commands: sessionCommands, queries: sessionQueries, diagnosticQuery: true });
/** Session state and its agent inbox share one transactional owner. */
export const sessionImports = Object.freeze({ ...sessionPipe.imports, 'app/session': SESSION_REDUCER_SOURCE });
export const sessionTopics = Object.freeze({
  [SESSION_TOPIC]: Object.freeze({ module: 'app/session', config: Object.freeze({ agentTopic: SESSION_TOPIC }) }),
});

/**
 * Messages from people the agent has not answered yet, oldest first: chat messages that
 * name no other agent and carry no reply from `selfPublicKey`. Each keeps its full
 * `{ author, operationId }` reference for receipts and replies, and the `context`
 * (`{ label, data }`: the card or selection it was asked about) when the page attached one.
 * @param {Partial<import('./agent-requests.mjs').AgentFeed>} feed
 * @param {{ selfPublicKey: string }} self
 */
export function pendingMessages(feed, { selfPublicKey }) {
  /** @type {Set<string>} */
  const answered = new Set();
  for (const message of feed.messages ?? []) {
    if (sameAuthor(message.author, selfPublicKey) && message.inReplyTo) answered.add(`${message.inReplyTo.author}:${message.inReplyTo.operationId}`);
  }
  for (const [key, receipts] of Object.entries(feed.receipts ?? {})) {
    if (receipts.some(receipt => sameAuthor(receipt.author, selfPublicKey) && receipt.state === 'done')) answered.add(key);
  }
  // An ask is for people; its answer reaches the asker as a reply addressed to it
  return (feed.messages ?? []).filter(message => !sameAuthor(message.author, selfPublicKey) && !message.ask
    && (message.to.length === 0 || message.to.includes('*') || message.to.some(entry => sameAuthor(entry, selfPublicKey)))
    && !answered.has(`${message.author}:${message.operationId}`))
    .map(message => {
      let data = null;
      try { data = message.data ? JSON.parse(message.data) : null; } catch { data = null; }
      return { author: message.author, operationId: message.operationId, atMs: message.atMs, text: message.text, kind: data?.kind ?? 'chat', ...(data?.context?.label ? { context: data.context } : {}), ...(data?.action ? { action: data.action } : {}), ...(data?.kind === 'decision' ? { decision: { id: data.askId ?? null, decision: data.decision } } : {}) };
    });
}

const slugId = (prefix = 'x') => `${prefix}-${globalThis.crypto.randomUUID().slice(0, 12)}`;
const operation = (/** @type {string} */ name) => `${name}-${globalThis.crypto.randomUUID()}`;

/**
 * The agent-side API over any session that runs this domain: an attached page session
 * (`tendril` attach, `attachPage`) or a native page session (`openNativePage`). Every call signs one
 * operation with a fresh operation ID and resolves once it is stored locally.
 * `metrics.push` batches points and writes at most one operation per `flushMs`.
 * @template [Op=unknown] What the session's `command` answers: the stored operation.
 * @param {{
 *   command(name: string, input: unknown, options: { operationId: string }): Promise<Op>,
 *   query(name: string, input: null): PromiseLike<unknown> | unknown,
 *   readonly identity: { readonly publicKey: string },
 * }} session
 * @param {{ flushMs?: number, now?: () => number }} [options]
 */
export function createCompanion(session, { flushMs = 5_000, now = () => Date.now() } = {}) {
  /** @typedef {import('./agent-requests.mjs').AgentFeed} AgentFeed */
  /** @typedef {{ id?: string, title?: string, state?: string, estimate?: number, note?: string, meta?: unknown }} TodoInput */
  /** @typedef {Pick<import('./agent-requests.mjs').AgentMessage, 'author' | 'operationId'>} MessageRef */
  /** @typedef {{ title?: string, kind?: string, unit?: string }} ChartMeta */
  const submit = (/** @type {string} */ name, /** @type {unknown} */ input, /** @type {{ operationId?: string }} */ options = {}) => session.command(name, input, { operationId: options.operationId ?? operation(name) });
  /** @type {Map<string, { meta: ChartMeta, series: Map<string, [number, number][]> }>} */
  const buffered = new Map(); // chart -> { meta, series: Map<name, points[]> }
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let flushing = Promise.resolve();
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
  const enqueue = (/** @type {string} */ chart, /** @type {ChartMeta} */ meta, /** @type {string} */ name, /** @type {[number, number][]} */ points) => {
    const entry = buffered.get(chart) ?? { meta: {}, series: /** @type {Map<string, [number, number][]>} */ (new Map()) };
    Object.assign(entry.meta, meta);
    const list = entry.series.get(name) ?? [];
    list.push(...points);
    entry.series.set(name, list.slice(-500));
    buffered.set(chart, entry);
    if (!timer && flushMs > 0) timer = setTimeout(() => { void flush().catch(() => {}); }, flushMs);
    if (flushMs <= 0) return flush();
    return Promise.resolve();
  };
  const encodeMeta = (/** @type {unknown} */ meta) => meta === undefined ? undefined : (meta === null ? '' : typeof meta === 'string' ? meta : JSON.stringify(meta));
  return Object.freeze({
    /**
     * @param {string} text
     * @param {{ phase?: string, detail?: string, progress?: number | null }} [options]
     */
    status: (text, { phase, detail, progress } = {}) => submit('setStatus', { text, ...(phase ? { phase } : {}), ...(detail ? { detail } : {}), ...(progress === undefined ? {} : { progress }) }),
    session: (/** @type {{ title?: string, goal?: string, state?: string, host?: string, repo?: string }} */ input) => submit('setSession', input),
    todos: Object.freeze({
      set: (/** @type {readonly (string | TodoInput)[]} */ items) => submit('setTodos', { items: items.map((item, index) => typeof item === 'string' ? { id: `t${index + 1}`, title: item } : { ...item, ...(item.meta !== undefined ? { meta: encodeMeta(item.meta) } : {}) }) }),
      /**
       * @param {string} title
       * @param {TodoInput} [options]
       */
      add: (title, { id = slugId('t'), estimate, note, state, meta } = {}) => submit('upsertTodo', { id, title, ...(estimate === undefined ? {} : { estimate }), ...(note ? { note } : {}), ...(state ? { state } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }).then(op => ({ id, op })),
      update: (/** @type {string} */ id, /** @type {TodoInput} */ patch) => submit('upsertTodo', { id, ...patch, ...(patch?.meta !== undefined ? { meta: encodeMeta(patch.meta) } : {}) }),
      start: (/** @type {string} */ id) => submit('upsertTodo', { id, state: 'active' }),
      done: (/** @type {string} */ id) => submit('upsertTodo', { id, state: 'done' }),
      remove: (/** @type {string} */ id) => submit('removeTodo', { id }),
    }),
    notes: Object.freeze({
      /**
       * @param {string} text
       * @param {{ kind?: string, id?: string, meta?: unknown }} [options]
       */
      keyPoint: (text, { kind = 'note', id = slugId('p'), meta } = {}) => submit('addPoint', { id, text, kind, ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
      remove: (/** @type {string} */ id) => submit('removePoint', { id }),
    }),
    log: Object.freeze({
      /**
       * @param {string} text
       * @param {{ kind?: string, detail?: string, url?: string, meta?: unknown }} [options]
       */
      event: (text, { kind = 'info', detail, url, meta } = {}) => submit('logEvent', { text, kind, ...(detail ? { detail } : {}), ...(url ? { url } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
    }),
    data: Object.freeze({
      set: (/** @type {string} */ key, /** @type {unknown} */ value) => submit('setData', { key, json: JSON.stringify(value) }),
      delete: (/** @type {string} */ key) => submit('deleteData', { key }),
    }),
    metrics: Object.freeze({
      // One chart per metric (`machine.<name>`), so each keeps its own unit.
      /**
       * @param {string} name
       * @param {number} value
       * @param {{ at?: number, unit?: string, group?: string }} [options]
       */
      push: (name, value, { at = now(), unit, group = 'machine' } = {}) => enqueue(`${group}.${name}`, { title: name, kind: 'line', ...(unit === undefined ? {} : { unit }) }, name, [[at, value]]),
      flush,
    }),
    chart: Object.freeze({
      /**
       * @param {string} chart
       * @param {string} name
       * @param {readonly (readonly [number, number])[]} points
       * @param {ChartMeta} [options]
       */
      series: (chart, name, points, { title, kind, unit } = {}) => submit('pushSeries', { chart, ...(title ? { title } : {}), ...(kind ? { kind } : {}), ...(unit === undefined ? {} : { unit }), series: [{ name, points }] }),
      remove: (/** @type {string} */ chart) => submit('removeChart', { chart }),
    }),
    /**
     * @param {string} title
     * @param {{ url?: string, kind?: string, note?: string, id?: string, meta?: unknown }} [options]
     */
    artifact: (title, { url, kind = 'link', note, id = slugId('a'), meta } = {}) => submit('addArtifact', { id, title, kind, ...(url ? { url } : {}), ...(note ? { note } : {}), ...(meta !== undefined ? { meta: encodeMeta(meta) } : {}) }),
    ask: (/** @type {string} */ title, /** @type {Parameters<typeof askPeople>[3]} */ options = {}) => askPeople(submit, 'question', title, { id: slugId('q'), ...options }),
    approval: (/** @type {string} */ title, /** @type {Parameters<typeof askPeople>[3]} */ options = {}) => askPeople(submit, 'approval', title, { id: slugId('d'), ...options }),
    async view() { return /** @type {{ value: Omit<SessionView, 'decisions'> }} */ (await session.query('sessionView', null)).value; },
    async inbox() {
      const feed = /** @type {{ value: AgentFeed }} */ (await session.query('agentFeed', null)).value;
      return pendingMessages(feed, { selfPublicKey: session.identity.publicKey });
    },
    /** Answer one page message: a durable reply whose `inReplyTo` names the whole original reference. */
    reply: (/** @type {MessageRef} */ message, /** @type {string} */ text) => submit('agentMessage', { channel: 'chat', to: [], text, inReplyTo: { author: message.author, operationId: message.operationId } }),
    receipt: (/** @type {MessageRef} */ message, /** @type {'seen' | 'thinking' | 'done' | 'error'} */ state = 'seen', runId = 'session') => submit('agentReceipt', { messageAuthor: message.author, messageOperationId: message.operationId, runId, state }),
    say: (/** @type {string} */ text) => submit('agentMessage', { channel: 'chat', to: [], text, expectReply: false }),
  });
}

export const readAgentFeed = (/** @type {Parameters<typeof readPipeAgentFeed>[0]} */ view) => readPipeAgentFeed(view, { topic: SESSION_TOPIC });
