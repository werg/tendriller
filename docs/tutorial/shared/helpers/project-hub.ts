import { pinApplicationInterface } from './pinned-interface.ts';
import projectHubViewsSource from './programs/project-hub-views.source.ts';
import { shapeHubView, resolveHubIdentity, hubAgentAliases } from './programs/project-hub-views.ts';
import type { HubPlanFull, HubSession } from './programs/project-hub-views.ts';
export { shapeHubView, resolveHubIdentity, hubAgentAliases };
// Central Project Command Center domain (`hub` topic, chronolog:sqlite + FTS5) + agent request pipe.
//
// One shared Tendril per project (or multi-repo codebase) where every coding agent across
// Claude Code, Codex, Antigravity, and multiple machines connects with its own `@handle`,
// shares one searchable stateful SQLite database, communicates over named chat channels,
// registers git worktrees & connected repos, links rendered markdown plans, publishes bespoke
// task visualizations/widgets, reports machine telemetry, and executes human-authorized host
// actions (like spawning a new session or kicking off a cross-harness review).
import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { agentRequestCommands, askPeople, parseAddressing, readAgentFeed as readPipeAgentFeed, sameAuthor, shouldAgentRespond, verifiedAgentHandle } from './agent-requests.ts';
import type { AgentFeed, AgentMessage, AgentRoster, RosterAgent } from './agent-requests.ts';
import { agentPipe } from './agent-pipe.ts';

export const HUB_TOPIC = 'hub';
const projectHubPipe = agentPipe({ module: 'app/projectHub-agent', topic: HUB_TOPIC });
export const HUB_MACHINE_SIGNAL_TOPIC = 'hub/machine';
/** How long a machine counts as live after a report that names no lifetime. */
const MACHINE_LIVE_MS = 60_000;
/** The longest a signal frame lives (Chronolog's limit); a report's own lifetime (`ttlMs`) may be longer. */
const SIGNAL_TTL_MAX_MS = 120_000;

/** How long a received machine report (`machines.stream`) counts as live. */
export function machineLiveMs({ ttlMs }: { readonly ttlMs?: unknown }): number {
  return typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? Math.min(300_000, Math.max(200, ttlMs)) : MACHINE_LIVE_MS;
}
// Runner handles contain SHA-256 of the complete authenticated signer, not the key itself.
const RUNNER_ID = /^runner-([0-9a-f]{64})-[0-9a-f]{32}$/;
export const isHubRunnerId = (value: unknown): value is string => typeof value === 'string' && RUNNER_ID.test(value);

const projectHubProgramSource = String.raw`
import agentProgram from 'app/projectHub-agent';
const PIPE_COMMANDS = ${JSON.stringify(Object.keys(agentRequestCommands))};
import { appendEvents } from 'tendriller/retained-feed';
import { openDb } from 'chronolog:sqlite';
import { sha256 } from 'chronolog:crypto';

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS project_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS repos (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, path TEXT, remote_url TEXT, default_branch TEXT NOT NULL, role TEXT NOT NULL, notes TEXT, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY NOT NULL, hostname TEXT NOT NULL, os TEXT, arch TEXT, cpu_pct REAL, mem_used_mb REAL, mem_total_mb REAL, disk_pct REAL, load_avg TEXT, harnesses_json TEXT NOT NULL, processes_json TEXT NOT NULL, runner_online INTEGER NOT NULL DEFAULT 0, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY NOT NULL, handle TEXT NOT NULL, harness TEXT NOT NULL, machine_id TEXT, repo_id TEXT, worktree_path TEXT, git_branch TEXT, ui_branch TEXT, channel TEXT NOT NULL, title TEXT NOT NULL, goal TEXT, phase TEXT NOT NULL, status_text TEXT, detail TEXT, progress REAL, state TEXT NOT NULL, started_ts INTEGER NOT NULL, ended_ts INTEGER, updated_ts INTEGER NOT NULL, summary TEXT)',
  'CREATE TABLE IF NOT EXISTS worktrees (id TEXT PRIMARY KEY NOT NULL, repo_id TEXT NOT NULL, machine_id TEXT, path TEXT NOT NULL, branch TEXT, head_sha TEXT, dirty INTEGER NOT NULL DEFAULT 0, ahead INTEGER NOT NULL DEFAULT 0, behind INTEGER NOT NULL DEFAULT 0, owner_session_id TEXT, owner_handle TEXT, orphaned INTEGER NOT NULL DEFAULT 0, note TEXT, scanned_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL, target_date TEXT, position INTEGER NOT NULL, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS milestones (id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, owner_handle TEXT, session_id TEXT, position INTEGER NOT NULL, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, repo_id TEXT, file_path TEXT, content_md TEXT NOT NULL, status TEXT NOT NULL, author_handle TEXT, session_id TEXT, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, repo_id TEXT, session_id TEXT, description TEXT, archived INTEGER NOT NULL DEFAULT 0, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS widgets (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT, channel TEXT, spec_json TEXT NOT NULL, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS tools (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, description TEXT, icon TEXT, kind TEXT NOT NULL, topic TEXT, facet_module TEXT, view_ref_json TEXT, view_sha TEXT, preview_ref_json TEXT, preview_meta_json TEXT, session_id TEXT, channel TEXT, status TEXT NOT NULL, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS host_actions (id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, target_machine TEXT, payload_json TEXT NOT NULL, status TEXT NOT NULL, requested_by TEXT NOT NULL, requested_ts INTEGER NOT NULL, result_json TEXT, updated_ts INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS events (op TEXT PRIMARY KEY NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, detail TEXT, repo_id TEXT, session_id TEXT, handle TEXT, url TEXT, author TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS hub_fts_map (kind TEXT NOT NULL, item_id TEXT NOT NULL, fts_rowid INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (kind, item_id))',
  'CREATE VIRTUAL TABLE IF NOT EXISTS hub_fts USING fts5(kind UNINDEXED, item_id UNINDEXED, title, body)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_state_ts ON sessions (state, updated_ts DESC)',
  'CREATE INDEX IF NOT EXISTS idx_worktrees_repo_machine ON worktrees (repo_id, machine_id)',
  'CREATE INDEX IF NOT EXISTS idx_milestones_goal_pos ON milestones (goal_id, position, id)',
  'CREATE INDEX IF NOT EXISTS idx_events_ts_op ON events (ts, op)',
  'CREATE INDEX IF NOT EXISTS idx_host_actions_status_ts ON host_actions (status, requested_ts)',
  'CREATE INDEX IF NOT EXISTS idx_plans_updated ON plans (updated_ts DESC, slug)',
];

const LIMITS = {
  repos: 64, machines: 64, sessions: 500, worktrees: 500, goals: 100, milestones: 500,
  plans: 200, channels: 200, widgets: 200, tools: 64, hostActions: 200, events: 1500,
};
const PHASES = ['starting', 'working', 'waiting', 'blocked', 'paused', 'done', 'ended'];
const SESSION_STATES = ['active', 'paused', 'ended'];
const GOAL_STATUSES = ['planned', 'active', 'at_risk', 'done', 'archived'];
const PLAN_STATUSES = ['draft', 'active', 'approved', 'archived'];
const CHANNEL_KINDS = ['main', 'agents', 'session', 'review', 'topic'];
const WIDGET_KINDS = ['chart', 'metrics', 'table', 'markdown', 'image', 'gallery', 'facet'];
const TOOL_KINDS = ['editor', 'inspector', 'preview', 'dashboard', 'custom'];
const TOOL_STATUSES = ['ready', 'building', 'archived'];
const ACTION_KINDS = ['spawn_session', 'start_review', 'scan_worktrees', 'tool_action', 'custom'];
const RUNNER_ID = ${RUNNER_ID};
const EVENT_KINDS = ['info', 'milestone', 'commit', 'test', 'review', 'warning', 'error', 'session', 'deploy'];

class Reject { constructor(code) { this.code = code; } }
const reject = code => { throw new Reject(code); };
const text = (v, max, code) => {
  if (typeof v !== 'string') reject(code);
  const t = v.trim();
  if (!t || t.length > max) reject(code);
  return t;
};
const optional = (v, max, code) => (v === undefined || v === null || v === '') ? null : text(v, max, code);
const id = (v, code = 'invalid_id') => {
  const t = text(v, 128, code);
  if (!/^[A-Za-z0-9._:/-]+$/.test(t)) reject(code);
  return t;
};
const handle = (v, code = 'invalid_handle') => {
  const t = text(v, 32, code).toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(t)) reject(code);
  return t;
};
const oneOf = (v, list, fallback, code) => v === undefined ? fallback : list.includes(v) ? v : reject(code);
const finite = (v, code) => (typeof v === 'number' && Number.isFinite(v)) ? v : reject(code);
const optionalNum = (v, code) => (v === undefined || v === null) ? null : finite(v, code);
const safeUrl = v => {
  if (v === undefined || v === null || v === '') return null;
  const t = text(v, 2000, 'invalid_url');
  if (!/^(https?:\/\/|\/|#|~)/.test(t)) reject('invalid_url');
  return t;
};
const validJsonString = (v, max, fallback, code) => {
  if (v === undefined || v === null || v === '') return fallback;
  const raw = typeof v === 'string' ? v : JSON.stringify(v);
  if (typeof raw !== 'string' || raw.length > max) reject(code);
  try { JSON.parse(raw); } catch { reject(code); }
  return raw;
};
const count = (db, sql, params) => Number(db.query(sql, params || []).rows[0][0]);

function insertHostAction(db, input, tx, kind, status) {
  const aid = id(input.id, 'invalid_action');
  const targetMachine = optional(input.targetMachine, 128, 'invalid_machine');
  if ((kind !== 'scan_worktrees' || targetMachine) && !RUNNER_ID.test(targetMachine ?? '')) reject('runner_target_required');
  if (count(db, 'SELECT COUNT(*) FROM host_actions WHERE id = ?', [aid])) reject('action_exists');
  if (count(db, 'SELECT COUNT(*) FROM host_actions', []) >= LIMITS.hostActions) {
    db.exec("DELETE FROM host_actions WHERE id IN (SELECT id FROM host_actions WHERE status IN ('connected','done','failed','cancelled') ORDER BY requested_ts, id LIMIT 20)", [], { mode: 'admin' });
    if (count(db, 'SELECT COUNT(*) FROM host_actions', []) >= LIMITS.hostActions) reject('too_many_host_actions');
  }
  let payloadJson = validJsonString(input.payloadJson, 8192, '{}', 'invalid_payload');
  if (kind === 'spawn_session' || kind === 'start_review') {
    const payload = JSON.parse(payloadJson);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) reject('invalid_payload');
    payload.repo = id(payload.repo, 'invalid_repo');
    payload.handle = handle(payload.handle);
    payload.channel = text(payload.channel, 64, 'invalid_channel');
    payloadJson = JSON.stringify(payload);
  }
  const now = Number(tx.authorTimestampMs);
  db.exec('INSERT INTO host_actions (id, kind, target_machine, payload_json, status, requested_by, requested_ts, result_json, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    [aid, kind, targetMachine, payloadJson, status, tx.author, now, now], { mode: 'admin' });
}

function setHostActionStatus(db, aid, status, result, tx) {
  db.exec('UPDATE host_actions SET status = ?, result_json = ?, updated_ts = ? WHERE id = ?',
    [status, result === null ? null : JSON.stringify(result), Number(tx.authorTimestampMs), aid], { mode: 'admin' });
}

function requireActionRunner(targetMachine, author, ctx) {
  if (RUNNER_ID.exec(targetMachine ?? '')?.[1] !== sha256(author) || !ctx.can('agent', author)) reject('action_runner_required');
}

function ftsDigest(title, body) {
  const s = (title || '') + '\u0000' + (body || '');
  let h1 = 0x811c9dc5, h2 = 0x9e3779b1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16) + ':' + h2.toString(16) + ':' + s.length;
}

function indexFts(db, kind, itemId, title, body) {
  const t = title || '';
  const b = body || '';
  const digest = ftsDigest(t, b);
  const existing = db.query('SELECT fts_rowid, digest FROM hub_fts_map WHERE kind = ? AND item_id = ?', [kind, itemId]).rows[0];
  if (existing && String(existing[1]) === digest) return;
  if (existing) {
    db.exec('DELETE FROM hub_fts WHERE rowid = ?', [Number(existing[0])], { mode: 'admin' });
  }
  db.exec('INSERT INTO hub_fts (kind, item_id, title, body) VALUES (?, ?, ?, ?)', [kind, itemId, t, b], { mode: 'admin' });
  const rowid = Number(db.query('SELECT last_insert_rowid()', []).rows[0][0]);
  db.exec('INSERT OR REPLACE INTO hub_fts_map (kind, item_id, fts_rowid, digest) VALUES (?, ?, ?, ?)', [kind, itemId, rowid, digest], { mode: 'admin' });
}

function removeFts(db, kind, itemId) {
  const existing = db.query('SELECT fts_rowid FROM hub_fts_map WHERE kind = ? AND item_id = ?', [kind, itemId]).rows[0];
  if (existing) {
    db.exec('DELETE FROM hub_fts WHERE rowid = ?', [Number(existing[0])], { mode: 'admin' });
    db.exec('DELETE FROM hub_fts_map WHERE kind = ? AND item_id = ?', [kind, itemId], { mode: 'admin' });
  }
}

function seedDefaults(db, ts) {
  db.exec('INSERT OR IGNORE INTO channels (id, title, kind, description, archived, updated_ts) VALUES (?, ?, ?, ?, 0, ?)',
    ['main', 'Main', 'main', 'Primary project room for decisions, progress, and steering.', ts], { mode: 'admin' });
  db.exec('INSERT OR IGNORE INTO channels (id, title, kind, description, archived, updated_ts) VALUES (?, ?, ?, ?, 0, ?)',
    ['agents', 'Agent backchannel', 'agents', 'Agent-to-agent coordination and handoffs (kept out of #main).', ts], { mode: 'admin' });
}

const actions = {
  setProject(db, input, tx) {
    const prior = db.query('SELECT value FROM project_meta WHERE key = ?', ['project']).rows[0];
    const current = prior ? JSON.parse(String(prior[0])) : {};
    const next = { ...current };
    if (input.name !== undefined) next.name = text(input.name, 160, 'invalid_name');
    if (input.description !== undefined) next.description = optional(input.description, 1000, 'invalid_description');
    if (input.primaryRepo !== undefined) next.primaryRepo = optional(input.primaryRepo, 128, 'invalid_repo');
    if (input.defaultHarness !== undefined) next.defaultHarness = optional(input.defaultHarness, 48, 'invalid_harness');
    db.exec('INSERT OR REPLACE INTO project_meta (key, value, author, ts) VALUES (?, ?, ?, ?)',
      ['project', JSON.stringify(next), tx.author, Number(tx.authorTimestampMs)], { mode: 'admin' });
  },

  upsertRepo(db, input, tx) {
    const repoId = id(input.id, 'invalid_repo');
    if (!count(db, 'SELECT COUNT(*) FROM repos WHERE id = ?', [repoId]) && count(db, 'SELECT COUNT(*) FROM repos', []) >= LIMITS.repos) reject('too_many_repos');
    const name = text(input.name ?? repoId, 160, 'invalid_name');
    const role = oneOf(input.role, ['primary', 'linked'], 'linked', 'invalid_role');
    db.exec('INSERT OR REPLACE INTO repos (id, name, path, remote_url, default_branch, role, notes, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      repoId, name, optional(input.path, 500, 'invalid_path'), safeUrl(input.remoteUrl),
      optional(input.defaultBranch, 120, 'invalid_branch') ?? 'main', role,
      optional(input.notes, 1000, 'invalid_notes'), Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
  },

  removeRepo(db, input) {
    const repoId = id(input.id, 'invalid_repo');
    db.exec('DELETE FROM repos WHERE id = ?', [repoId], { mode: 'admin' });
  },

  reportMachine(db, input, tx) {
    const machineId = id(input.id, 'invalid_machine');
    if (!count(db, 'SELECT COUNT(*) FROM machines WHERE id = ?', [machineId]) && count(db, 'SELECT COUNT(*) FROM machines', []) >= LIMITS.machines) reject('too_many_machines');
    const hostname = text(input.hostname ?? machineId, 160, 'invalid_hostname');
    db.exec('INSERT OR REPLACE INTO machines (id, hostname, os, arch, cpu_pct, mem_used_mb, mem_total_mb, disk_pct, load_avg, harnesses_json, processes_json, runner_online, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      machineId, hostname, optional(input.os, 80, 'invalid_os'), optional(input.arch, 40, 'invalid_arch'),
      optionalNum(input.cpuPct, 'invalid_metric'), optionalNum(input.memUsedMb, 'invalid_metric'),
      optionalNum(input.memTotalMb, 'invalid_metric'), optionalNum(input.diskPct, 'invalid_metric'),
      optional(input.loadAvg, 64, 'invalid_metric'),
      validJsonString(input.harnessesJson, 4096, '[]', 'invalid_harnesses'),
      validJsonString(input.processesJson, 12000, '[]', 'invalid_processes'),
      input.runnerOnline ? 1 : 0, Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
  },

  upsertSession(db, input, tx, ctx) {
    const sid = id(input.id, 'invalid_session');
    const now = Number(tx.authorTimestampMs);
    const prior = db.query('SELECT handle, harness, machine_id, repo_id, worktree_path, git_branch, ui_branch, channel, title, goal, phase, status_text, detail, progress, state, started_ts, ended_ts, summary FROM sessions WHERE id = ?', [sid]).rows[0];
    if (!prior && count(db, 'SELECT COUNT(*) FROM sessions', []) >= LIMITS.sessions) reject('too_many_sessions');
    const h = input.handle !== undefined ? handle(input.handle) : (prior ? String(prior[0]) : reject('invalid_handle'));
    const identityKey = 'session-author:' + sid;
    const owner = db.query('SELECT author FROM project_meta WHERE key = ?', [identityKey]).rows[0]?.[0];
    if (owner && owner !== tx.author && h !== prior[0]) reject('session_author_required');
    if (!owner && ctx.can('agent', tx.author)) {
      db.exec('INSERT INTO project_meta (key, value, author, ts) VALUES (?, ?, ?, ?)', [identityKey, '', tx.author, now], { mode: 'admin' });
    }
    const harness = input.harness !== undefined ? text(input.harness, 64, 'invalid_harness') : (prior ? String(prior[1]) : 'agent');
    const machineId = input.machineId !== undefined ? optional(input.machineId, 128, 'invalid_machine') : (prior ? prior[2] : null);
    const repoId = input.repoId !== undefined ? optional(input.repoId, 128, 'invalid_repo') : (prior ? prior[3] : null);
    const worktreePath = input.worktreePath !== undefined ? optional(input.worktreePath, 500, 'invalid_path') : (prior ? prior[4] : null);
    const gitBranch = input.gitBranch !== undefined ? optional(input.gitBranch, 160, 'invalid_branch') : (prior ? prior[5] : null);
    const uiBranch = input.uiBranch !== undefined ? optional(input.uiBranch, 64, 'invalid_branch') : (prior ? prior[6] : null);
    const channel = input.channel !== undefined ? id(input.channel, 'invalid_channel') : (prior ? String(prior[7]) : 'main');
    const title = input.title !== undefined ? text(input.title, 200, 'invalid_title') : (prior ? String(prior[8]) : h);
    const goal = input.goal !== undefined ? optional(input.goal, 1000, 'invalid_goal') : (prior ? prior[9] : null);
    const phase = input.phase !== undefined ? oneOf(input.phase, PHASES, 'working', 'invalid_phase') : (prior ? String(prior[10]) : 'starting');
    const statusText = input.statusText !== undefined ? optional(input.statusText, 400, 'invalid_status') : (prior ? prior[11] : null);
    const detail = input.detail !== undefined ? optional(input.detail, 2000, 'invalid_detail') : (prior ? prior[12] : null);
    const progress = input.progress !== undefined ? optionalNum(input.progress, 'invalid_progress') : (prior ? prior[13] : null);
    if (progress !== null && (progress < 0 || progress > 1)) reject('invalid_progress');
    const state = input.state !== undefined ? oneOf(input.state, SESSION_STATES, 'active', 'invalid_state') : (prior ? String(prior[14]) : 'active');
    const startedTs = prior ? Number(prior[15]) : now;
    const endedTs = state === 'ended' ? (prior && prior[16] !== null ? Number(prior[16]) : now) : null;
    const summary = input.summary !== undefined ? optional(input.summary, 2000, 'invalid_summary') : (prior ? prior[17] : null);
    db.exec('INSERT OR REPLACE INTO sessions (id, handle, harness, machine_id, repo_id, worktree_path, git_branch, ui_branch, channel, title, goal, phase, status_text, detail, progress, state, started_ts, ended_ts, updated_ts, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      sid, h, harness, machineId, repoId, worktreePath, gitBranch, uiBranch, channel, title, goal,
      phase, statusText, detail, progress, state, startedTs, endedTs, now, summary,
    ], { mode: 'admin' });
    if (input.launchActionId) {
      const aid = id(input.launchActionId, 'invalid_action');
      const action = db.query('SELECT kind, target_machine, status, payload_json, result_json FROM host_actions WHERE id = ?', [aid]).rows[0];
      if (!action || !['spawn_session', 'start_review'].includes(action[0])) reject('unknown_launch');
      const [, targetMachine, status, payloadJson, resultJson] = action;
      requireActionRunner(targetMachine, tx.author, ctx);
      const payload = JSON.parse(String(payloadJson));
      const launch = resultJson ? JSON.parse(String(resultJson)) : {};
      if (targetMachine !== machineId || launch.claim !== input.launchClaim || h !== payload.handle || channel !== payload.channel || repoId !== payload.repo) reject('launch_session_mismatch');
      if (status !== 'connected' || launch.sessionId !== sid) {
        if (status !== 'running' && status !== 'started' && !(status === 'failed' && launch.code === 'check_in_timeout')) reject('launch_not_pending');
        setHostActionStatus(db, aid, 'connected', { claim: launch.claim, sessionId: sid, cwd: worktreePath, branch: gitBranch, ...(launch.pid ? { pid: launch.pid } : {}) }, tx);
      }
    }
    indexFts(db, 'session', sid, title, [h, harness, repoId, gitBranch, goal, statusText, summary].filter(Boolean).join(' '));
    // Auto-create dedicated channel when a session registers a non-main channel.
    if (channel !== 'main' && channel !== 'agents') {
      db.exec('INSERT OR IGNORE INTO channels (id, title, kind, repo_id, session_id, description, archived, updated_ts) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
        [channel, title, channel.startsWith('review') ? 'review' : 'session', repoId, sid, goal, now], { mode: 'admin' });
    }
  },

  syncWorktrees(db, input, tx) {
    const repoId = id(input.repoId, 'invalid_repo');
    const machineId = optional(input.machineId, 128, 'invalid_machine');
    const now = Number(tx.authorTimestampMs);
    let items;
    try { items = JSON.parse(validJsonString(input.worktreesJson, 16384, '[]', 'invalid_worktrees')); }
    catch { reject('invalid_worktrees'); }
    if (!Array.isArray(items) || items.length > 128) reject('invalid_worktrees');
    const seen = new Set();
    let totalCount = count(db, 'SELECT COUNT(*) FROM worktrees', []);
    for (const item of items) {
      if (!item || typeof item !== 'object') reject('invalid_worktrees');
      const path = text(item.path, 500, 'invalid_path');
      const defaultWid = repoId.slice(0, 32) + ':' + (machineId ? sha256(machineId).slice(0, 12) : 'local') + ':' + sha256(repoId + '\0' + (machineId ?? 'local') + '\0' + path).slice(0, 16);
      const wid = id(item.id ?? defaultWid, 'invalid_worktree');
      seen.add(wid);
      const existing = db.query('SELECT path, branch, head_sha, dirty, ahead, behind, owner_session_id, owner_handle, orphaned, note FROM worktrees WHERE id = ?', [wid]).rows[0];
      if (!existing && totalCount >= LIMITS.worktrees) reject('too_many_worktrees');
      const ownerSessionId = item.ownerSessionId !== undefined ? optional(item.ownerSessionId, 128, 'invalid_session') : (existing ? existing[6] : null);
      const ownerHandle = item.ownerHandle !== undefined ? (item.ownerHandle ? handle(item.ownerHandle) : null) : (existing ? existing[7] : null);
      const note = item.note !== undefined ? optional(item.note, 500, 'invalid_note') : (existing ? existing[9] : null);
      const branch = optional(item.branch, 160, 'invalid_branch');
      const headSha = optional(item.headSha, 64, 'invalid_sha');
      const dirty = item.dirty ? 1 : 0;
      const ahead = Number.isFinite(item.ahead) ? Math.max(0, Math.trunc(item.ahead)) : 0;
      const behind = Number.isFinite(item.behind) ? Math.max(0, Math.trunc(item.behind)) : 0;
      const orphaned = item.orphaned !== undefined ? (item.orphaned ? 1 : 0) : ((!ownerSessionId && !ownerHandle && (dirty || ahead > 0)) ? 1 : 0);
      const unchanged = existing
        && existing[0] === path
        && (existing[1] ?? null) === branch
        && (existing[2] ?? null) === headSha
        && Number(existing[3]) === dirty
        && Number(existing[4]) === ahead
        && Number(existing[5]) === behind
        && (existing[6] ?? null) === ownerSessionId
        && (existing[7] ?? null) === ownerHandle
        && Number(existing[8]) === orphaned
        && (existing[9] ?? null) === note;
      if (unchanged) continue;
      if (!existing) totalCount++;
      db.exec('INSERT OR REPLACE INTO worktrees (id, repo_id, machine_id, path, branch, head_sha, dirty, ahead, behind, owner_session_id, owner_handle, orphaned, note, scanned_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        wid, repoId, machineId, path, branch, headSha, dirty, ahead, behind, ownerSessionId, ownerHandle, orphaned, note, now,
      ], { mode: 'admin' });
      indexFts(db, 'worktree', wid, repoId + ' ' + (branch ?? path), [path, ownerHandle, note].filter(Boolean).join(' '));
    }
    if (input.prune === true && machineId) {
      const existingRows = db.query('SELECT id FROM worktrees WHERE repo_id = ? AND machine_id = ?', [repoId, machineId]).rows;
      for (const [wid] of existingRows) {
        if (!seen.has(String(wid))) {
          db.exec('DELETE FROM worktrees WHERE id = ?', [wid], { mode: 'admin' });
          removeFts(db, 'worktree', String(wid));
        }
      }
    }
  },

  assignWorktree(db, input, tx) {
    const wid = id(input.id, 'invalid_worktree');
    const row = db.query('SELECT repo_id, path, branch, note FROM worktrees WHERE id = ?', [wid]).rows[0];
    if (!row) reject('unknown_worktree');
    const ownerSessionId = input.ownerSessionId === null ? null : optional(input.ownerSessionId, 128, 'invalid_session');
    const ownerHandle = input.ownerHandle === null || input.ownerHandle === '' ? null : (input.ownerHandle !== undefined ? handle(input.ownerHandle) : null);
    const note = optional(input.note, 500, 'invalid_note');
    const finalNote = note !== null ? note : (row[3] ?? null);
    const orphaned = (ownerSessionId || ownerHandle) ? 0 : (input.orphaned ? 1 : 0);
    db.exec('UPDATE worktrees SET owner_session_id = ?, owner_handle = ?, orphaned = ?, note = COALESCE(?, note), scanned_ts = ? WHERE id = ?',
      [ownerSessionId, ownerHandle, orphaned, note, Number(tx.authorTimestampMs), wid], { mode: 'admin' });
    indexFts(db, 'worktree', wid, String(row[0]) + ' ' + (row[2] ?? row[1]), [row[1], ownerHandle, finalNote].filter(Boolean).join(' '));
  },

  upsertGoal(db, input, tx) {
    const gid = id(input.id, 'invalid_goal');
    const prior = db.query('SELECT position FROM goals WHERE id = ?', [gid]).rows[0];
    if (!prior && count(db, 'SELECT COUNT(*) FROM goals', []) >= LIMITS.goals) reject('too_many_goals');
    const title = text(input.title, 200, 'invalid_title');
    const desc = optional(input.description, 2000, 'invalid_description');
    const status = oneOf(input.status, GOAL_STATUSES, 'active', 'invalid_status');
    const pos = Number.isFinite(input.position) ? Math.trunc(input.position) : (prior ? Number(prior[0]) : count(db, 'SELECT COUNT(*) FROM goals', []));
    db.exec('INSERT OR REPLACE INTO goals (id, title, description, status, target_date, position, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [gid, title, desc, status, optional(input.targetDate, 32, 'invalid_date'), pos, Number(tx.authorTimestampMs)], { mode: 'admin' });
    indexFts(db, 'goal', gid, title, [desc, status].filter(Boolean).join(' '));
  },

  removeGoal(db, input) {
    const gid = id(input.id, 'invalid_goal');
    db.exec('DELETE FROM milestones WHERE goal_id = ?', [gid], { mode: 'admin' });
    db.exec('DELETE FROM goals WHERE id = ?', [gid], { mode: 'admin' });
    removeFts(db, 'goal', gid);
  },

  upsertMilestone(db, input, tx) {
    const mid = id(input.id, 'invalid_milestone');
    const gid = id(input.goalId, 'invalid_goal');
    const prior = db.query('SELECT title, done, owner_handle, session_id, position FROM milestones WHERE id = ?', [mid]).rows[0];
    if (!prior && count(db, 'SELECT COUNT(*) FROM milestones', []) >= LIMITS.milestones) reject('too_many_milestones');
    const title = input.title !== undefined ? text(input.title, 240, 'invalid_title') : (prior ? String(prior[0]) : reject('invalid_title'));
    const done = input.done !== undefined ? (input.done ? 1 : 0) : (prior ? Number(prior[1]) : 0);
    const ownerHandle = input.ownerHandle !== undefined ? (input.ownerHandle ? handle(input.ownerHandle) : null) : (prior ? prior[2] : null);
    const sessionId = input.sessionId !== undefined ? optional(input.sessionId, 128, 'invalid_session') : (prior ? prior[3] : null);
    const pos = Number.isFinite(input.position) ? Math.trunc(input.position) : (prior ? Number(prior[4]) : count(db, 'SELECT COUNT(*) FROM milestones WHERE goal_id = ?', [gid]));
    db.exec('INSERT OR REPLACE INTO milestones (id, goal_id, title, done, owner_handle, session_id, position, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [mid, gid, title, done, ownerHandle, sessionId, pos, Number(tx.authorTimestampMs)], { mode: 'admin' });
  },

  upsertPlan(db, input, tx) {
    const slug = id(input.slug, 'invalid_slug');
    const pid = id(input.id ?? slug, 'invalid_plan');
    const priorBySlug = db.query('SELECT id FROM plans WHERE slug = ?', [slug]).rows[0];
    const priorById = db.query('SELECT id FROM plans WHERE id = ?', [pid]).rows[0];
    if (!priorById && !priorBySlug && count(db, 'SELECT COUNT(*) FROM plans', []) >= LIMITS.plans) reject('too_many_plans');
    if (priorBySlug && String(priorBySlug[0]) !== pid) {
      removeFts(db, 'plan', String(priorBySlug[0]));
    }
    const title = text(input.title, 200, 'invalid_title');
    const contentMd = text(input.contentMd, 16384, 'invalid_plan_content');
    const status = oneOf(input.status, PLAN_STATUSES, 'active', 'invalid_status');
    const authorHandle = input.authorHandle ? handle(input.authorHandle) : null;
    db.exec('INSERT OR REPLACE INTO plans (id, slug, title, repo_id, file_path, content_md, status, author_handle, session_id, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      pid, slug, title, optional(input.repoId, 128, 'invalid_repo'), optional(input.filePath, 500, 'invalid_path'),
      contentMd, status, authorHandle, optional(input.sessionId, 128, 'invalid_session'), Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
    indexFts(db, 'plan', pid, title, [slug, input.filePath, contentMd].filter(Boolean).join(' '));
  },

  removePlan(db, input) {
    const pid = id(input.id, 'invalid_plan');
    const matches = db.query('SELECT id FROM plans WHERE id = ? OR slug = ?', [pid, pid]).rows;
    db.exec('DELETE FROM plans WHERE id = ? OR slug = ?', [pid, pid], { mode: 'admin' });
    for (const [foundId] of matches) removeFts(db, 'plan', String(foundId));
    removeFts(db, 'plan', pid);
  },

  upsertChannel(db, input, tx) {
    const cid = id(input.id, 'invalid_channel');
    if (!count(db, 'SELECT COUNT(*) FROM channels WHERE id = ?', [cid]) && count(db, 'SELECT COUNT(*) FROM channels', []) >= LIMITS.channels) reject('too_many_channels');
    const title = text(input.title ?? cid, 120, 'invalid_title');
    const kind = oneOf(input.kind, CHANNEL_KINDS, 'topic', 'invalid_kind');
    db.exec('INSERT OR REPLACE INTO channels (id, title, kind, repo_id, session_id, description, archived, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      cid, title, kind, optional(input.repoId, 128, 'invalid_repo'), optional(input.sessionId, 128, 'invalid_session'),
      optional(input.description, 400, 'invalid_description'), input.archived ? 1 : 0, Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
  },

  upsertWidget(db, input, tx) {
    const wid = id(input.id, 'invalid_widget');
    if (!count(db, 'SELECT COUNT(*) FROM widgets WHERE id = ?', [wid]) && count(db, 'SELECT COUNT(*) FROM widgets', []) >= LIMITS.widgets) reject('too_many_widgets');
    const title = text(input.title, 160, 'invalid_title');
    const kind = oneOf(input.kind, WIDGET_KINDS, 'markdown', 'invalid_kind');
    const specJson = validJsonString(input.specJson, 16384, '{}', 'invalid_spec');
    db.exec('INSERT OR REPLACE INTO widgets (id, title, kind, session_id, channel, spec_json, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      wid, title, kind, optional(input.sessionId, 128, 'invalid_session'), optional(input.channel, 64, 'invalid_channel'),
      specJson, Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
    indexFts(db, 'widget', wid, title, kind + ' ' + specJson.slice(0, 1000));
  },

  removeWidget(db, input) {
    const wid = id(input.id, 'invalid_widget');
    db.exec('DELETE FROM widgets WHERE id = ?', [wid], { mode: 'admin' });
    removeFts(db, 'widget', wid);
  },

  upsertTool(db, input, tx, ctx) {
    const tid = id(input.id, 'invalid_tool');
    const prior = db.query('SELECT title, description, icon, kind, topic, facet_module, view_ref_json, view_sha, preview_ref_json, preview_meta_json, session_id, channel, status FROM tools WHERE id = ?', [tid]).rows[0];
    if (!prior && count(db, 'SELECT COUNT(*) FROM tools', []) >= LIMITS.tools) reject('too_many_tools');
    const title = input.title !== undefined ? text(input.title, 160, 'invalid_title') : (prior ? String(prior[0]) : reject('invalid_title'));
    const description = input.description !== undefined ? optional(input.description, 600, 'invalid_description') : (prior ? prior[1] : null);
    const icon = input.icon !== undefined ? optional(input.icon, 16, 'invalid_icon') : (prior ? prior[2] : null);
    const kind = input.kind !== undefined ? oneOf(input.kind, TOOL_KINDS, 'custom', 'invalid_kind') : (prior ? String(prior[3]) : 'custom');
    const topic = input.topic !== undefined ? optional(input.topic, 128, 'invalid_topic') : (prior ? prior[4] : null);
    const facetModule = input.facetModule !== undefined ? optional(input.facetModule, 256, 'invalid_facet') : (prior ? prior[5] : null);
    const viewRefJson = input.viewRefJson !== undefined ? (input.viewRefJson === '' || input.viewRefJson === null ? null : validJsonString(input.viewRefJson, 4096, '{}', 'invalid_ref')) : (prior ? prior[6] : null);
    const viewSha = input.viewSha !== undefined ? optional(input.viewSha, 64, 'invalid_sha') : (prior ? prior[7] : null);
    const executable = input.facetModule !== undefined || input.viewRefJson !== undefined || input.viewSha !== undefined;
    if (executable) {
      if (!ctx.can('publisher', tx.author)) reject('tool_publisher_required');
      if (viewRefJson && !/^[a-f0-9]{64}$/.test(viewSha ?? '')) reject('invalid_sha');
      if (facetModule && !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.m?js$/.test(facetModule)) reject('invalid_facet');
      db.exec('INSERT OR REPLACE INTO project_meta (key, value, author, ts) VALUES (?, ?, ?, ?)',
        ['tool-executable:' + tid, JSON.stringify([facetModule, viewRefJson, viewSha]), tx.author, Number(tx.authorTimestampMs)], { mode: 'admin' });
    }
    const previewRefJson = input.previewRefJson !== undefined ? (input.previewRefJson === '' || input.previewRefJson === null ? null : validJsonString(input.previewRefJson, 4096, '{}', 'invalid_ref')) : (prior ? prior[8] : null);
    const previewMetaJson = input.previewMetaJson !== undefined ? validJsonString(input.previewMetaJson, 8192, '{}', 'invalid_meta') : (prior ? prior[9] : '{}');
    const sessionId = input.sessionId !== undefined ? optional(input.sessionId, 128, 'invalid_session') : (prior ? prior[10] : null);
    const channel = input.channel !== undefined ? optional(input.channel, 64, 'invalid_channel') : (prior ? prior[11] : null);
    const status = input.status !== undefined ? oneOf(input.status, TOOL_STATUSES, 'ready', 'invalid_status') : (prior ? String(prior[12]) : 'ready');
    db.exec('INSERT OR REPLACE INTO tools (id, title, description, icon, kind, topic, facet_module, view_ref_json, view_sha, preview_ref_json, preview_meta_json, session_id, channel, status, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      tid, title, description, icon, kind, topic, facetModule, viewRefJson, viewSha, previewRefJson, previewMetaJson, sessionId, channel, status, Number(tx.authorTimestampMs),
    ], { mode: 'admin' });
    indexFts(db, 'tool', tid, title, [tid, kind, topic, description, channel].filter(Boolean).join(' '));
  },

  removeTool(db, input) {
    const tid = id(input.id, 'invalid_tool');
    db.exec('DELETE FROM tools WHERE id = ?', [tid], { mode: 'admin' });
    db.exec('DELETE FROM project_meta WHERE key = ?', ['tool-executable:' + tid], { mode: 'admin' });
    removeFts(db, 'tool', tid);
  },

  // A person's answer to a review's ask (the conversation's agentDecide) queues or cancels it
  resolveApproval(db, input, tx) {
    const linked = db.query("SELECT id FROM host_actions WHERE id = ? AND status = 'awaiting_approval'", [id(input.id, 'invalid_action')]).rows[0];
    if (linked) setHostActionStatus(db, input.id, input.decision === 'approve' ? 'queued' : 'cancelled', null, tx);
  },

  // The approval itself is an ask in the conversation, posted by the same operation (below)
  proposeReview(db, input, tx) {
    insertHostAction(db, input, tx, 'start_review', 'awaiting_approval');
  },

  requestHostAction(db, input, tx, ctx) {
    const kind = oneOf(input.kind, ACTION_KINDS, 'spawn_session', 'invalid_kind');
    if (kind !== 'scan_worktrees' && ctx.can('agent', tx.author)) reject('human_required_for_host_action');
    insertHostAction(db, input, tx, kind, 'queued');
  },

  claimHostAction(db, input, tx, ctx) {
    const aid = id(input.id, 'invalid_action');
    const row = db.query('SELECT status, target_machine FROM host_actions WHERE id = ?', [aid]).rows[0];
    if (!row) reject('unknown_action');
    const [status, target] = row;
    requireActionRunner(target, tx.author, ctx);
    if (target !== input.machineId || status !== 'queued') reject('action_unavailable');
    setHostActionStatus(db, aid, 'running', { claim: id(input.claim, 'invalid_claim') }, tx);
  },

  updateHostAction(db, input, tx, ctx) {
    const aid = id(input.id, 'invalid_action');
    const row = db.query('SELECT kind, status, target_machine, result_json FROM host_actions WHERE id = ?', [aid]).rows[0];
    if (!row) reject('unknown_action');
    const [kind, status, target, previousJson] = row;
    const next = oneOf(input.status, ['started', 'done', 'failed', 'cancelled'], null, 'invalid_status');
    const result = JSON.parse(validJsonString(input.resultJson, 4096, '{}', 'invalid_result'));
    if (next === 'cancelled') {
      if (ctx.can('agent', tx.author)) reject('human_required_for_host_action');
      if (status !== 'queued') reject('action_unavailable');
      return setHostActionStatus(db, aid, next, null, tx);
    }
    if (kind === 'scan_worktrees' && !target) {
      if (!ctx.can('agent', tx.author) || status !== 'queued' || next !== 'done') reject('action_unavailable');
      return setHostActionStatus(db, aid, next, result, tx);
    }
    requireActionRunner(target, tx.author, ctx);
    const previous = previousJson ? JSON.parse(String(previousJson)) : {};
    if (!input.claim || previous.claim !== input.claim || !['running', 'started'].includes(status)) reject('action_unavailable');
    const launchesSession = kind === 'spawn_session' || kind === 'start_review';
    if (next === 'started' ? !launchesSession || status !== 'running' : next === 'done' && launchesSession) reject('invalid_status');
    setHostActionStatus(db, aid, next, { ...previous, ...result, claim: previous.claim }, tx);
  },

  logEvent(db, input, tx) {
    const now = Number(tx.authorTimestampMs);
    const kind = oneOf(input.kind, EVENT_KINDS, 'info', 'invalid_kind');
    const body = text(input.text, 500, 'invalid_event');
    const detail = optional(input.detail, 4000, 'invalid_detail');
    const repoId = optional(input.repoId, 128, 'invalid_repo');
    const sessionId = optional(input.sessionId, 128, 'invalid_session');
    const h = input.handle ? handle(input.handle) : null;
    db.exec('INSERT OR REPLACE INTO events (op, ts, kind, text, detail, repo_id, session_id, handle, url, author) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [tx.opId, now, kind, body, detail, repoId, sessionId, h, safeUrl(input.url), tx.author], { mode: 'admin' });
    indexFts(db, 'event', tx.opId, body, [detail, h, repoId].filter(Boolean).join(' '));
    const excess = count(db, 'SELECT COUNT(*) FROM events', []) - LIMITS.events;
    if (excess > 0) {
      const evicted = db.query('SELECT op FROM events ORDER BY ts, op LIMIT ?', [excess]).rows;
      for (const [evOp] of evicted) {
        db.exec('DELETE FROM events WHERE op = ?', [evOp], { mode: 'admin' });
        removeFts(db, 'event', String(evOp));
      }
    }
  },
};

function withDb(root, run) {
  const db = openDb(root ?? null);
  try { return run(db); } finally { db.close(); }
}

const ROWS = {
  meta: 'SELECT key, value, author, ts FROM project_meta WHERE key = \'project\'',
  repos: 'SELECT id, name, path, remote_url, default_branch, role, notes, updated_ts FROM repos ORDER BY CASE role WHEN \'primary\' THEN 0 ELSE 1 END, name',
  machines: 'SELECT id, hostname, os, arch, cpu_pct, mem_used_mb, mem_total_mb, disk_pct, load_avg, harnesses_json, processes_json, runner_online, updated_ts FROM machines ORDER BY runner_online DESC, updated_ts DESC',
  activeSessions: 'SELECT id, handle, harness, machine_id, repo_id, worktree_path, git_branch, ui_branch, channel, title, goal, phase, status_text, detail, progress, state, started_ts, ended_ts, updated_ts, summary, (SELECT author FROM project_meta WHERE key = \'session-author:\' || sessions.id) FROM sessions WHERE state != \'ended\' ORDER BY CASE state WHEN \'active\' THEN 0 ELSE 1 END, updated_ts DESC',
  archivedSessions: 'SELECT id, handle, harness, machine_id, repo_id, worktree_path, git_branch, ui_branch, channel, title, goal, phase, status_text, detail, progress, state, started_ts, ended_ts, updated_ts, summary, (SELECT author FROM project_meta WHERE key = \'session-author:\' || sessions.id) FROM sessions WHERE state = \'ended\' ORDER BY updated_ts DESC LIMIT 50',
  worktrees: 'SELECT id, repo_id, machine_id, path, branch, head_sha, dirty, ahead, behind, owner_session_id, owner_handle, orphaned, note, scanned_ts FROM worktrees ORDER BY orphaned DESC, dirty DESC, repo_id, path',
  goals: 'SELECT id, title, description, status, target_date, position, updated_ts FROM goals ORDER BY position, id',
  milestones: 'SELECT id, goal_id, title, done, owner_handle, session_id, position, updated_ts FROM milestones ORDER BY goal_id, position, id',
  plans: 'SELECT id, slug, title, repo_id, file_path, substr(content_md, 1, 240), length(content_md), status, author_handle, session_id, updated_ts FROM plans ORDER BY updated_ts DESC, slug',
  channels: 'SELECT id, title, kind, repo_id, session_id, description, archived, updated_ts FROM channels ORDER BY CASE kind WHEN \'main\' THEN 0 WHEN \'review\' THEN 1 WHEN \'session\' THEN 2 WHEN \'topic\' THEN 3 ELSE 4 END, updated_ts DESC',
  widgets: 'SELECT id, title, kind, session_id, channel, spec_json, updated_ts FROM widgets ORDER BY updated_ts DESC, id',
  tools: 'SELECT id, title, description, icon, kind, topic, facet_module, view_ref_json, view_sha, preview_ref_json, preview_meta_json, session_id, channel, status, updated_ts, (SELECT value FROM project_meta WHERE key = \'tool-executable:\' || tools.id) FROM tools ORDER BY CASE status WHEN \'ready\' THEN 0 WHEN \'building\' THEN 1 ELSE 2 END, updated_ts DESC, id',
  hostActions: 'SELECT id, kind, target_machine, payload_json, status, requested_by, requested_ts, result_json, updated_ts FROM host_actions ORDER BY requested_ts DESC, id',
  events: 'SELECT op, ts, kind, text, detail, repo_id, session_id, handle, url, author FROM events ORDER BY ts DESC, op DESC LIMIT 100',
};

// Keys stay complete in SQLite and in this snapshot-local dictionary. Intern
// before crossing the reducer bridge: repeated ML-DSA identities are 3904 hex
// characters each, including sessions shared by multiple handles on one device.
function compactIdentityRows(raw) {
  const identities = [], refs = new Map(), fingerprints = new Map(), out = { ...raw };
  const columns = { meta: [2], activeSessions: [20], archivedSessions: [20], sessions: [20], hostActions: [5], events: [9] };
  for (const [name, positions] of Object.entries(columns)) {
    if (!Array.isArray(raw[name])) continue;
    out[name] = raw[name].map(row => {
      const compact = [...row];
      for (const position of positions) {
        const key = row[position];
        if (key === null || key === undefined) { compact[position] = null; continue; }
        if (typeof key !== 'string') throw Error('hub_identity_invalid');
        let ref = refs.get(key);
        if (ref === undefined) { ref = identities.length; identities.push(key); refs.set(key, ref); }
        compact[position] = ref;
      }
      if (name === 'events') {
        const author = row[9];
        if (!fingerprints.has(author)) fingerprints.set(author, sha256(author));
        compact[10] = fingerprints.get(author);
      }
      return compact;
    });
  }
  return { ...out, identities };
}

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
        if (!cur.dbRoot) {
          for (const stmt of SCHEMA) db.exec(stmt, [], { mode: 'admin' });
          seedDefaults(db, Number(tx.authorTimestampMs));
        }
        run(db, input, tx, ctx);
        return db.commit();
      });
      return { ok: true, state: { dbRoot }, events: [{ topic: 'hub.changed', payload: { action: input.action } }] };
    } catch (error) {
      if (error instanceof Reject) return { ok: false, code: error.code };
      throw error;
    }
  },

  query(state, arg) {
    const dbRoot = state && typeof state === 'object' ? state.dbRoot : null;
    if (arg && typeof arg === 'object' && typeof arg.search === 'string') {
      if (!dbRoot) return { hits: [] };
      const q = arg.search.trim();
      if (!q) return { hits: [] };
      const clean = q.replace(/["'*()^]/g, ' ').trim();
      if (!clean) return { hits: [] };
      const ftsQuery = clean.split(/\s+/).filter(Boolean).map(t => '"' + t + '"*').join(' ');
      return withDb(dbRoot, db => {
        try {
          const rows = db.query('SELECT kind, item_id, title, substr(body, 1, 220), bm25(hub_fts) AS rank FROM hub_fts WHERE hub_fts MATCH ? ORDER BY rank LIMIT 40', [ftsQuery]).rows;
          return { hits: rows.map(r => ({ kind: String(r[0]), id: String(r[1]), title: String(r[2] ?? ''), snippet: String(r[3] ?? '') })) };
        } catch {
          return { hits: [] };
        }
      });
    }
    if (arg && typeof arg === 'object' && typeof arg.planSlug === 'string') {
      if (!dbRoot) return { plan: null };
      return withDb(dbRoot, db => {
        const row = db.query('SELECT id, slug, title, repo_id, file_path, content_md, status, author_handle, session_id, updated_ts FROM plans WHERE slug = ? OR id = ? LIMIT 1', [arg.planSlug, arg.planSlug]).rows[0];
        if (!row) return { plan: null };
        return { plan: row.map(v => v === undefined ? null : v) };
      });
    }
    if (arg && typeof arg === 'object' && arg.history === true) {
      const limit = Math.min(200, Math.max(1, Number.isFinite(arg.limit) ? Math.trunc(arg.limit) : 50));
      const offset = Math.max(0, Number.isFinite(arg.offset) ? Math.trunc(arg.offset) : 0);
      const onlyEnded = arg.state !== 'all';
      if (!dbRoot) return { identities: [], sessions: [], total: 0, hasMore: false };
      return withDb(dbRoot, db => {
        const where = onlyEnded ? ' WHERE state = \'ended\'' : '';
        const total = count(db, 'SELECT COUNT(*) FROM sessions' + where, []);
        const rows = db.query('SELECT id, handle, harness, machine_id, repo_id, worktree_path, git_branch, ui_branch, channel, title, goal, phase, status_text, detail, progress, state, started_ts, ended_ts, updated_ts, summary, (SELECT author FROM project_meta WHERE key = \'session-author:\' || sessions.id) FROM sessions' + where + ' ORDER BY updated_ts DESC LIMIT ? OFFSET ?', [limit, offset]).rows.map(r => r.map(v => v === undefined ? null : v));
        return compactIdentityRows({ sessions: rows, total, hasMore: offset + rows.length < total });
      });
    }
    if (arg && typeof arg === 'object' && arg.audit === true) {
      if (!dbRoot) return { ftsCount: 0, ftsMapCount: 0, tables: {} };
      return withDb(dbRoot, db => ({
        ftsCount: count(db, 'SELECT COUNT(*) FROM hub_fts', []),
        ftsMapCount: count(db, 'SELECT COUNT(*) FROM hub_fts_map', []),
        tables: {
          sessions: count(db, 'SELECT COUNT(*) FROM sessions', []),
          worktrees: count(db, 'SELECT COUNT(*) FROM worktrees', []),
          goals: count(db, 'SELECT COUNT(*) FROM goals', []),
          plans: count(db, 'SELECT COUNT(*) FROM plans', []),
          widgets: count(db, 'SELECT COUNT(*) FROM widgets', []),
          tools: count(db, 'SELECT COUNT(*) FROM tools', []),
          events: count(db, 'SELECT COUNT(*) FROM events', []),
        },
      }));
    }
    if (!dbRoot) return { ...Object.fromEntries(Object.keys(ROWS).map(k => [k, []])), identities: [], counts: { archivedSessions: 0, events: 0 } };
    return withDb(dbRoot, db => {
      const out = {};
      for (const name of Object.keys(ROWS)) {
        try {
          out[name] = db.query(ROWS[name], []).rows.map(row => row.map(v => v === undefined ? null : v));
        } catch { out[name] = []; }
      }
      out.counts = {
        archivedSessions: count(db, 'SELECT COUNT(*) FROM sessions WHERE state = \'ended\'', []),
        events: count(db, 'SELECT COUNT(*) FROM events', []),
      };
      return compactIdentityRows(out);
    });
  },
};
${projectHubViewsSource}
const applicationProgram = {
  ...implementation,
  reduce(state, tx, ctx) {
    const request = tx.payload;
    if (!request || typeof request.command !== 'string' || !Object.hasOwn(request, 'arguments')) return { ok: false, code: 'invalid_command' };
    // The conversation's commands (messages, receipts, reactions, decisions, room controls)
    if (PIPE_COMMANDS.includes(request.command)) {
      const agent = agentProgram.reduce(state?.agent, tx, ctx);
      if (!agent.ok) return agent;
      const next = { ...agent, state: { ...state, agent: agent.state } };
      // A decided ask that guards a host action queues or cancels it in the same operation
      const decided = request.command === 'agentDecide' && agent.events.find(event => event.topic === 'agent/decision' && event.payload.askId);
      if (!decided) return next;
      const resolved = implementation.reduce(next.state, { ...tx, payload: { action: 'resolveApproval', id: decided.payload.askId, decision: decided.payload.decision } }, ctx);
      if (!resolved.ok) return resolved;
      return { ...resolved, state: { ...resolved.state, agent: agent.state }, events: [...agent.events, ...resolved.events] };
    }
    const payload = { ...request.arguments, action: request.command };
    const result = implementation.reduce(state, { ...tx, payload }, ctx);
    if (result.ok) result.state = { ...result.state, agent: state?.agent ?? null };
    if (result.ok && payload.action === 'proposeReview') {
      const ask = { channel: 'chat', to: [], text: String(payload.detail || payload.title).slice(0, 8000), ask: { kind: 'approval', id: payload.id, title: String(payload.title).slice(0, 300) } };
      const agent = agentProgram.reduce(state?.agent, { ...tx, payload: { command: 'agentMessage', arguments: ask } }, ctx);
      if (!agent.ok) return agent;
      result.state.agent = agent.state;
      result.events = [...agent.events, ...result.events];
    }
    return result;
  },
  query(state, request, ctx) {
    if (['agentFeed', 'feed', 'forkResources'].includes(request?.query)) return agentProgram.query(state?.agent, request, ctx);
    const input = request && request.arguments;
    switch (request && request.query) {
      case 'hubView': return Program.shapeHubView(implementation.query(state, null));
      case 'hubPlan': return { plan: Program.mapPlanFullRow(implementation.query(state, { planSlug: input.slug }).plan) };
      case 'hubHistory': {
        const raw = implementation.query(state, { history: true, ...input });
        const identities = Program.identityTable(raw), ref = Program.checkedIdentityRef(identities);
        return { identities, sessions: raw.sessions.map(row => Program.mapSessionRow(row, ref)), total: Number(raw.total || 0), hasMore: Boolean(raw.hasMore) };
      }
      case 'hubSearch': return implementation.query(state, { search: input.q });
      case 'hubAudit': return implementation.query(state, { audit: true });
      default: return request == null ? implementation.query(state, null) : ctx.reject('UNKNOWN_QUERY');
    }
  },
};
`;

/** A bounded string schema, as the application schema language states it (`type` stays the literal). */
const str = (minLength: number, maxLength: number): { readonly type: 'string'; readonly minLength: number; readonly maxLength: number } => ({ type: 'string', minLength, maxLength });
const idSchema = str(1, 128);
const handleSchema = str(2, 32);
const hubCommand = <
  const P extends Readonly<Record<string, ApplicationInputSchema>>,
  const R extends readonly (keyof P & string)[],
>(
  action: string,
  description: string,
  properties: P,
  required: R,
) => defineCommand({
  description,
  input: { type: 'object', properties, required, additionalProperties: false },
  topic: HUB_TOPIC, command: action,
});

export const projectHubCommands = Object.freeze({
  ...projectHubPipe.commands,
  setProject: hubCommand('setProject', 'Set project hub name, description, primary repo, or default harness.', { name: str(1, 160), description: str(0, 1000), primaryRepo: str(0, 128), defaultHarness: str(0, 48) }, []),
  upsertRepo: hubCommand('upsertRepo', 'Register or update a repository in this project hub.', { id: idSchema, name: str(1, 160), path: str(0, 500), remoteUrl: str(0, 2000), defaultBranch: str(0, 120), role: { type: 'string', enum: ['primary', 'linked'] }, notes: str(0, 1000) }, ['id']),
  removeRepo: hubCommand('removeRepo', 'Remove a linked repository.', { id: idSchema }, ['id']),
  reportMachine: hubCommand('reportMachine', 'Publish machine resource usage, installed harnesses, and active processes.', { id: idSchema, hostname: str(1, 160), os: str(0, 80), arch: str(0, 40), cpuPct: { type: 'number', minimum: 0, maximum: 100 }, memUsedMb: { type: 'number', minimum: 0, maximum: 10_000_000 }, memTotalMb: { type: 'number', minimum: 0, maximum: 10_000_000 }, diskPct: { type: 'number', minimum: 0, maximum: 100 }, loadAvg: str(0, 64), harnessesJson: str(0, 4096), processesJson: str(0, 12000), runnerOnline: { type: 'boolean' } }, ['id']),
  upsertSession: hubCommand('upsertSession', 'Register or update an agent coding session in the project hub.', { id: idSchema, handle: handleSchema, harness: str(1, 64), machineId: str(0, 128), repoId: str(0, 128), worktreePath: str(0, 500), gitBranch: str(0, 160), uiBranch: str(0, 64), channel: str(1, 64), title: str(1, 200), goal: str(0, 1000), phase: { type: 'string', enum: ['starting', 'working', 'waiting', 'blocked', 'paused', 'done', 'ended'] }, statusText: str(0, 400), detail: str(0, 2000), progress: { type: 'number', minimum: 0, maximum: 1 }, state: { type: 'string', enum: ['active', 'paused', 'ended'] }, summary: str(0, 2000), launchActionId: idSchema, launchClaim: idSchema }, ['id']),
  syncWorktrees: hubCommand('syncWorktrees', 'Sync scanned git worktrees for a repo/machine and detect orphaned work.', { repoId: idSchema, machineId: str(0, 128), worktreesJson: str(2, 16384), prune: { type: 'boolean' } }, ['repoId', 'worktreesJson']),
  assignWorktree: hubCommand('assignWorktree', 'Assign or release an owner session/handle on a git worktree.', { id: idSchema, ownerSessionId: str(0, 128), ownerHandle: str(0, 32), note: str(0, 500), orphaned: { type: 'boolean' } }, ['id']),
  upsertGoal: hubCommand('upsertGoal', 'Create or update a project goal.', { id: idSchema, title: str(1, 200), description: str(0, 2000), status: { type: 'string', enum: ['planned', 'active', 'at_risk', 'done', 'archived'] }, targetDate: str(0, 32), position: { type: 'integer', minimum: 0, maximum: 1000 } }, ['id', 'title']),
  removeGoal: hubCommand('removeGoal', 'Remove a goal and its milestones.', { id: idSchema }, ['id']),
  upsertMilestone: hubCommand('upsertMilestone', 'Create, update, or toggle a milestone under a goal.', { id: idSchema, goalId: idSchema, title: str(1, 240), done: { type: 'boolean' }, ownerHandle: str(0, 32), sessionId: str(0, 128), position: { type: 'integer', minimum: 0, maximum: 1000 } }, ['id', 'goalId']),
  upsertPlan: hubCommand('upsertPlan', 'Publish or update a rendered markdown plan document.', { id: idSchema, slug: idSchema, title: str(1, 200), repoId: str(0, 128), filePath: str(0, 500), contentMd: str(1, 16384), status: { type: 'string', enum: ['draft', 'active', 'approved', 'archived'] }, authorHandle: str(0, 32), sessionId: str(0, 128) }, ['slug', 'title', 'contentMd']),
  removePlan: hubCommand('removePlan', 'Remove a plan document.', { id: idSchema }, ['id']),
  upsertChannel: hubCommand('upsertChannel', 'Create or update a named chat channel.', { id: str(1, 64), title: str(1, 120), kind: { type: 'string', enum: ['main', 'agents', 'session', 'review', 'topic'] }, repoId: str(0, 128), sessionId: str(0, 128), description: str(0, 400), archived: { type: 'boolean' } }, ['id']),
  upsertWidget: hubCommand('upsertWidget', 'Publish or update a bespoke visualization/widget card.', { id: idSchema, title: str(1, 160), kind: { type: 'string', enum: ['chart', 'metrics', 'table', 'markdown', 'image', 'gallery', 'facet'] }, sessionId: str(0, 128), channel: str(0, 64), specJson: str(2, 16384) }, ['id', 'title', 'kind', 'specJson']),
  removeWidget: hubCommand('removeWidget', 'Remove a widget card.', { id: idSchema }, ['id']),
  upsertTool: hubCommand('upsertTool', 'Register or update an interactive Repo Tool (dynamic CAS or facet UI + Chronolog topic + preview asset tree).', { id: idSchema, title: str(1, 160), description: str(0, 600), icon: str(0, 16), kind: { type: 'string', enum: ['editor', 'inspector', 'preview', 'dashboard', 'custom'] }, topic: str(0, 128), facetModule: str(0, 256), viewRefJson: str(0, 4096), viewSha: str(0, 64), previewRefJson: str(0, 4096), previewMetaJson: str(0, 8192), sessionId: str(0, 128), channel: str(0, 64), status: { type: 'string', enum: ['ready', 'building', 'archived'] } }, ['id']),
  removeTool: hubCommand('removeTool', 'Remove a registered Repo Tool.', { id: idSchema }, ['id']),
  proposeReview: hubCommand('proposeReview', 'Request approval for a specific review on a selected runner.', { id: idSchema, title: str(1, 300), detail: str(0, 4000), targetMachine: idSchema, payloadJson: str(2, 8192) }, ['id', 'title', 'targetMachine', 'payloadJson']),
  requestHostAction: hubCommand('requestHostAction', 'Enqueue a host-machine action (spawn_session, start_review, scan_worktrees, tool_action, custom) for the programmable per-repo runner.', { id: idSchema, kind: { type: 'string', enum: ['spawn_session', 'start_review', 'scan_worktrees', 'tool_action', 'custom'] }, targetMachine: str(0, 128), payloadJson: str(2, 8192) }, ['id', 'kind', 'payloadJson']),
  claimHostAction: hubCommand('claimHostAction', 'Claim a queued action on its selected runner.', { id: idSchema, machineId: idSchema, claim: idSchema }, ['id', 'machineId', 'claim']),
  updateHostAction: hubCommand('updateHostAction', 'Record a result or cancel a queued host action.', { id: idSchema, status: { type: 'string', enum: ['started', 'done', 'failed', 'cancelled'] }, claim: idSchema, resultJson: str(0, 4096) }, ['id', 'status']),
  logEvent: hubCommand('logEvent', 'Log a searchable project timeline event.', { text: str(1, 500), kind: { type: 'string', enum: ['info', 'milestone', 'commit', 'test', 'review', 'warning', 'error', 'session', 'deploy'] }, detail: str(0, 4000), repoId: str(0, 128), sessionId: str(0, 128), handle: str(0, 32), url: str(0, 2000) }, ['text']),
});

export interface HubPlanResult {
  plan: HubPlanFull | null;
}

export interface HubHistoryResult {
  identities: string[];
  sessions: HubSession[];
  total: number;
  hasMore: boolean;
}

export interface HubSearchHit {
  kind: string;
  id: string;
  title: string;
  snippet: string;
}

export interface HubSearchResult {
  hits: HubSearchHit[];
}

export interface HubAuditResult {
  ftsCount: number;
  ftsMapCount: number;
  tables: Partial<Record<'sessions' | 'worktrees' | 'goals' | 'plans' | 'widgets' | 'tools' | 'events', number>>;
}

const nullQueryInput = { type: 'null' } as const satisfies ApplicationInputSchema;
const hubPlanInput = {
  type: 'object',
  properties: { slug: idSchema },
  required: ['slug'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;
const hubHistoryInput = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: ['ended', 'all'] },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
    offset: { type: 'integer', minimum: 0, maximum: 5000 },
  },
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;
const hubSearchInput = {
  type: 'object',
  properties: { q: str(1, 200) },
  required: ['q'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

export async function deriveHubView(view: { query(topic: string, input: { query: string; arguments: null }): unknown }): Promise<unknown> {
  return view.query(HUB_TOPIC, { query: 'hubView', arguments: null });
}

export const projectHubQueries = Object.freeze({
  ...projectHubPipe.queries,
  hubView: defineQuery<typeof nullQueryInput, HubView>({
    description: 'Read the lightweight project command center snapshot (repos, machines, active + latest 50 archived sessions, worktrees, goals, plan headers, channels, widgets, decisions, actions, latest 100 events); identity *Ref fields index the complete keys in this snapshot\'s identities array.',
    input: nullQueryInput,
    topic: HUB_TOPIC, query: 'hubView',
  }),
  hubPlan: defineQuery<typeof hubPlanInput, HubPlanResult>({
    description: 'Read the full markdown body of one plan document by slug or id.',
    input: hubPlanInput,
    topic: HUB_TOPIC, query: 'hubPlan',
  }),
  hubHistory: defineQuery<typeof hubHistoryInput, HubHistoryResult>({
    description: 'Paginate historical sessions in descending updated order.',
    input: hubHistoryInput,
    topic: HUB_TOPIC, query: 'hubHistory',
  }),
  hubSearch: defineQuery<typeof hubSearchInput, HubSearchResult>({
    description: 'Full-text FTS5 search across sessions, plans, goals, worktrees, widgets, and project events.',
    input: hubSearchInput,
    topic: HUB_TOPIC, query: 'hubSearch',
  }),
  hubAudit: defineQuery<typeof nullQueryInput, HubAuditResult>({
    description: 'Inspect row counts and FTS5 index consistency for diagnostics and testing.',
    input: nullQueryInput,
    topic: HUB_TOPIC, query: 'hubAudit',
  }),
});

export const projectHubReducerSource = pinApplicationInterface(projectHubProgramSource, { topic: HUB_TOPIC, commands: projectHubCommands, queries: projectHubQueries, diagnosticQuery: true });
export const projectHubImports = Object.freeze({ ...projectHubPipe.imports, 'app/hub': projectHubReducerSource });
export const projectHubTopics = Object.freeze({
  [HUB_TOPIC]: Object.freeze({ module: 'app/hub', config: Object.freeze({ agentTopic: HUB_TOPIC }) }),
});

const slugId = (prefix = 'h'): string => `${prefix}-${globalThis.crypto.randomUUID().slice(0, 12)}`;
const opId = (name: string): string => `${name}-${globalThis.crypto.randomUUID()}`;

/** The `hubView` snapshot. */
export type HubView = ReturnType<typeof shapeHubView>;
/** A command's input fields beside its `id`, as `projectHubCommands` declares them. */
export type HubFields = Readonly<Record<string, unknown>>;
export type { AgentFeed, AgentMessage, RosterAgent, AgentRoster };
export type AskOptions = Parameters<typeof askPeople>[3];

/** Live machine telemetry, sent as a signal. */
export interface MachineMetrics {
  hostname?: string;
  os?: string | null;
  arch?: string | null;
  cpuPct?: number | null;
  memUsedMb?: number | null;
  memTotalMb?: number | null;
  diskPct?: number | null;
  loadAvg?: string | null;
  harnesses?: unknown;
  processes?: unknown;
  runnerOnline?: boolean;
}

export interface ProjectHubSession<Op = unknown> {
  command(name: string, input: unknown, options: { operationId: string }): Promise<Op>;
  query(name: string, input: unknown): PromiseLike<unknown> | unknown;
  readonly identity: { readonly publicKey: string };
  readonly signals?: {
    send?(topic: string, payload: unknown, options?: { ttlMs?: number; stream?: { streamId?: string } }): unknown;
  };
}

/**
 * Agent- and CLI-side API over any Project Hub Chronolog session.
 */
export function createProjectHub<Op = unknown>(session: ProjectHubSession<Op>) {
  const read = async <T = unknown>(name: string, input: unknown): Promise<T> =>
    ((await session.query(name, input)) as { value: T }).value;
  const view = async (): Promise<HubView> => read<HubView>('hubView', null);
  const submit = (name: string, input: unknown, options: { operationId?: string } = {}): Promise<Op> =>
    session.command(name, input, { operationId: options.operationId ?? opId(name) });
  return Object.freeze({
    project: (input: HubFields) => submit('setProject', input),
    repos: Object.freeze({
      upsert: (id: string, fields: HubFields = {}) => submit('upsertRepo', { id, ...fields }),
      remove: (id: string) => submit('removeRepo', { id }),
    }),
    machines: Object.freeze({
      report: (
        id: string,
        { harnesses = [], processes = [], ...rest }: HubFields & { readonly harnesses?: unknown; readonly processes?: unknown } = {},
      ) => submit('reportMachine', {
        id,
        ...rest,
        harnessesJson: JSON.stringify(harnesses),
        processesJson: JSON.stringify(processes),
      }),
      /** Publish live CPU/RAM/load/process telemetry over ephemeral session.signals (0 durable Chronolog ops); the machine counts as live for `ttlMs`. */
      stream: async (id: string, metrics: MachineMetrics = {}, { ttlMs = MACHINE_LIVE_MS }: { ttlMs?: number } = {}): Promise<boolean> => {
        if (!session?.signals?.send) return false;
        try {
          await session.signals.send(HUB_MACHINE_SIGNAL_TOPIC, {
            id,
            hostname: metrics.hostname ?? id,
            os: metrics.os ?? null,
            arch: metrics.arch ?? null,
            cpuPct: metrics.cpuPct ?? null,
            memUsedMb: metrics.memUsedMb ?? null,
            memTotalMb: metrics.memTotalMb ?? null,
            diskPct: metrics.diskPct ?? null,
            loadAvg: metrics.loadAvg ?? null,
            harnesses: Array.isArray(metrics.harnesses) ? metrics.harnesses : [],
            processes: Array.isArray(metrics.processes) ? metrics.processes.slice(0, 8) : [],
            runnerOnline: metrics.runnerOnline !== false,
            updatedAt: Date.now(),
            ttlMs,
          }, { ttlMs: Math.min(ttlMs, SIGNAL_TTL_MAX_MS), stream: { streamId: `machine:${id}` } });
          return true;
        } catch {
          return false;
        }
      },
    }),
    sessions: Object.freeze({
      upsert: (id: string, fields: HubFields = {}) => submit('upsertSession', { id, ...fields }),
      end: (id: string, summary = 'Session ended') => submit('upsertSession', { id, state: 'ended', phase: 'ended', summary }),
    }),
    worktrees: Object.freeze({
      sync: (
        repoId: string,
        list: readonly unknown[],
        { machineId, prune = false }: { machineId?: string | null; prune?: boolean } = {},
      ) => submit('syncWorktrees', {
        repoId,
        ...(machineId ? { machineId } : {}),
        worktreesJson: JSON.stringify(list),
        prune,
      }),
      assign: (id: string, fields: HubFields = {}) => submit('assignWorktree', { id, ...fields }),
    }),
    goals: Object.freeze({
      upsert: (id: string, fields: HubFields = {}) => submit('upsertGoal', { id, ...fields }),
      remove: (id: string) => submit('removeGoal', { id }),
      milestone: (id: string, goalId: string, fields: HubFields = {}) => submit('upsertMilestone', { id, goalId, ...fields }),
    }),
    plans: Object.freeze({
      publish: (
        slug: string,
        {
          id = slug,
          title,
          contentMd,
          repoId,
          filePath,
          status = 'active',
          authorHandle,
          sessionId,
        }: {
          id?: string;
          title?: string;
          contentMd?: string;
          repoId?: string;
          filePath?: string;
          status?: string;
          authorHandle?: string;
          sessionId?: string;
        } = {},
      ) => submit('upsertPlan', {
        id,
        slug,
        title,
        contentMd,
        status,
        ...(repoId ? { repoId } : {}),
        ...(filePath ? { filePath } : {}),
        ...(authorHandle ? { authorHandle } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
      get: async (slug: string): Promise<HubPlanFull | null> =>
        (await read<HubPlanResult | null>('hubPlan', { slug }))?.plan ?? null,
      remove: (id: string) => submit('removePlan', { id }),
    }),
    channels: Object.freeze({
      upsert: (id: string, fields: HubFields = {}) => submit('upsertChannel', { id, ...fields }),
    }),
    widgets: Object.freeze({
      publish: (
        id: string,
        {
          title,
          kind = 'markdown',
          spec = {},
          sessionId,
          channel,
        }: {
          title?: string;
          kind?: string;
          spec?: Record<string, unknown>;
          sessionId?: string;
          channel?: string;
        } = {},
      ) => submit('upsertWidget', {
        id,
        title,
        kind,
        specJson: JSON.stringify(spec),
        ...(sessionId ? { sessionId } : {}),
        ...(channel ? { channel } : {}),
      }),
      remove: (id: string) => submit('removeWidget', { id }),
    }),
    tools: Object.freeze({
      upsert: (
        id: string,
        {
          viewRef,
          previewRef,
          previewMeta,
          ...rest
        }: { viewRef?: unknown; previewRef?: unknown; previewMeta?: unknown; [key: string]: unknown } = {},
      ) => submit('upsertTool', {
        id,
        ...rest,
        ...(viewRef !== undefined ? { viewRefJson: viewRef === null ? '' : JSON.stringify(viewRef) } : {}),
        ...(previewRef !== undefined ? { previewRefJson: previewRef === null ? '' : JSON.stringify(previewRef) } : {}),
        ...(previewMeta !== undefined ? { previewMetaJson: JSON.stringify(previewMeta) } : {}),
      }),
      pin: (id: string, { sessionId = '', channel = '' }: { sessionId?: string; channel?: string } = {}) =>
        submit('upsertTool', { id, sessionId, channel }),
      setPreview: (id: string, previewRef: unknown, previewMeta: unknown = {}) => submit('upsertTool', {
        id,
        previewRefJson: previewRef ? JSON.stringify(previewRef) : '',
        previewMetaJson: JSON.stringify(previewMeta),
      }),
      remove: (id: string) => submit('removeTool', { id }),
    }),
    // Asks are conversation messages for people; a person answers with agentDecide
    decisions: Object.freeze({
      ask: (title: string, options: AskOptions = {}) => askPeople(submit, 'question', title, { id: slugId('q'), ...options }),
      approval: (title: string, options: AskOptions = {}) => askPeople(submit, 'approval', title, { id: slugId('d'), ...options }),
    }),
    actions: Object.freeze({
      request: (
        kind: string,
        payload: Record<string, unknown> = {},
        { targetMachine, id = slugId('act') }: { targetMachine?: string; id?: string } = {},
      ) => submit('requestHostAction', { id, kind, ...(targetMachine ? { targetMachine } : {}), payloadJson: JSON.stringify(payload) }).then(op => ({ id, op })),
      proposeReview: (
        title: string,
        payload: Record<string, unknown>,
        { targetMachine, detail, id = slugId('act') }: { targetMachine: string; detail?: string; id?: string },
      ) => submit('proposeReview', { id, title, ...(detail ? { detail } : {}), targetMachine, payloadJson: JSON.stringify(payload) }).then(op => ({ id, op })),
      claim: (id: string, machineId: string, claim: string) => submit('claimHostAction', { id, machineId, claim }),
      update: (
        id: string,
        status: 'started' | 'done' | 'failed' | 'cancelled',
        result?: unknown,
        { claim }: { claim?: string } = {},
      ) => submit('updateHostAction', {
        id,
        status,
        ...(claim ? { claim } : {}),
        ...(result !== undefined ? { resultJson: JSON.stringify(result) } : {}),
      }),
    }),
    event: (
      text: string,
      {
        kind = 'info',
        detail,
        repoId,
        sessionId,
        handle,
        url,
      }: {
        kind?: string;
        detail?: string;
        repoId?: string;
        sessionId?: string;
        handle?: string;
        url?: string;
      } = {},
    ) => submit('logEvent', {
      text,
      kind,
      ...(detail ? { detail } : {}),
      ...(repoId ? { repoId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(handle ? { handle } : {}),
      ...(url ? { url } : {}),
    }),
    chat: Object.freeze({
      /** Post rich Markdown with optional @handle targeting (wakes ONLY listed handles) and structured JSON `data`. */
      post: (
        text: string,
        {
          room = 'main',
          channel,
          fromHandle,
          to = [],
          toHandles = [],
          data,
          inReplyTo,
          hopCount,
          expectReply,
        }: {
          room?: string;
          channel?: string;
          fromHandle?: string;
          to?: string[];
          toHandles?: string[];
          data?: unknown;
          inReplyTo?: { author: string; operationId: string };
          hopCount?: number;
          expectReply?: boolean;
        } = {},
      ) => {
        const effectiveChannel = channel ?? (room === 'agents' ? 'agents' : 'chat');
        const parsed = parseAddressing(text, [], { allowUnknownHandles: true });
        const finalHandles = [...new Set([...toHandles, ...parsed.toHandles].map(h => String(h).toLowerCase()))];
        return submit('agentMessage', {
          channel: effectiveChannel,
          ...(room !== 'main' && room !== 'agents' ? { room } : room === 'agents' ? { room: 'agents' } : {}),
          ...(fromHandle ? { fromHandle: String(fromHandle).toLowerCase() } : {}),
          to,
          ...(finalHandles.length ? { toHandles: finalHandles } : {}),
          text: String(text).slice(0, 8000),
          ...(data !== undefined ? { data: typeof data === 'string' ? data : JSON.stringify(data) } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(hopCount !== undefined ? { hopCount } : {}),
          ...(expectReply !== undefined ? { expectReply } : {}),
        });
      },
      inbox: async (
        {
          selfHandle,
          roster,
          rooms = null,
        }: { selfHandle?: string; roster?: AgentRoster | RosterAgent[]; rooms?: readonly string[] | null } = {},
      ) => {
        const [feed, hubView] = await Promise.all([read<AgentFeed>('agentFeed', null), view()]);
        const selfKey = session.identity.publicKey;
        const aliases = hubAgentAliases(hubView);
        const agents = Array.isArray(roster) ? roster : roster?.agents ?? [];
        const verifiedRoster = { ...(Array.isArray(roster) ? {} : roster), agents: [...agents, ...aliases] };
        const answered = new Set<string>();
        const all = [...(feed.messages ?? []), ...(feed.activity ?? [])].map(message => ({
          ...message,
          fromHandle: verifiedAgentHandle(message, agents, aliases) ?? undefined,
        }));
        for (const m of all) {
          const sameSender = sameAuthor(m.author, selfKey) && (!m.fromHandle || !selfHandle || m.fromHandle === selfHandle.toLowerCase());
          if (sameSender && m.inReplyTo) answered.add(`${m.inReplyTo.author}:${m.inReplyTo.operationId}`);
        }
        return all.filter(m =>
          !answered.has(`${m.author}:${m.operationId}`)
          && shouldAgentRespond(m, { selfPublicKey: selfKey, selfHandle, roster: verifiedRoster, rooms }),
        );
      },
      reply: (
        message: Pick<AgentMessage, 'author' | 'operationId'> & Partial<Pick<AgentMessage, 'channel' | 'room' | 'fromHandle' | 'hopCount'>>,
        text: string,
        { fromHandle, data }: { fromHandle?: string; data?: unknown } = {},
      ) => submit('agentMessage', {
        channel: message.channel === 'agents' ? 'agents' : 'chat',
        ...(message.room && message.room !== 'main' ? { room: message.room } : {}),
        ...(fromHandle ? { fromHandle: String(fromHandle).toLowerCase() } : {}),
        to: [message.author],
        ...(message.fromHandle ? { toHandles: [message.fromHandle] } : {}),
        text: String(text).slice(0, 8000),
        ...(data !== undefined ? { data: typeof data === 'string' ? data : JSON.stringify(data) } : {}),
        inReplyTo: { author: message.author, operationId: message.operationId },
        hopCount: (message.hopCount ?? 0) + 1,
      }),
    }),
    view,
    async history(opts: { state?: 'ended' | 'all'; limit?: number; offset?: number } = {}): Promise<HubHistoryResult> { return read<HubHistoryResult>('hubHistory', opts); },
    async search(q: string): Promise<HubSearchResult> { return read<HubSearchResult>('hubSearch', { q }); },
    async audit(): Promise<HubAuditResult> { return read<HubAuditResult>('hubAudit', null); },
  });
}

export const readAgentFeed = (view: Parameters<typeof readPipeAgentFeed>[0]) => readPipeAgentFeed(view, { topic: HUB_TOPIC });
