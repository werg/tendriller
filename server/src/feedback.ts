import {
  FEEDBACK_FORMAT,
  FEEDBACK_ID_RE,
  FEEDBACK_KINDS,
  FEEDBACK_SEVERITIES,
  FEEDBACK_STATUSES,
  normalizeFeedbackReport,
  type FeedbackRecord,
} from '../../contract/feedback.mjs';
import { HttpError } from './http';
import type { Env } from './env';

const ENSURE_SQL = `CREATE TABLE IF NOT EXISTS agent_feedback (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  tool TEXT,
  command TEXT,
  page TEXT,
  error_code TEXT,
  repro TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  surface TEXT NOT NULL,
  author TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution_note TEXT
)`;

async function ensureTable(env: Env): Promise<void> {
  await env.ACCOUNTS.prepare(ENSURE_SQL).run();
}

export async function recordAgentFeedback(
  env: Env,
  raw: unknown,
  meta: { surface: string; author?: string | null; context?: Record<string, unknown> },
): Promise<FeedbackRecord> {
  let report: FeedbackRecord;
  try {
    report = normalizeFeedbackReport(raw, meta);
  } catch (err) {
    throw new HttpError(400, 'invalid_feedback', err instanceof Error ? err.message : String(err));
  }
  await ensureTable(env);
  await env.ACCOUNTS.prepare(
    `INSERT INTO agent_feedback (
      id, kind, severity, status, title, description, tool, command, page,
      error_code, repro, tags_json, surface, author, context_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    report.id,
    report.kind,
    report.severity,
    report.status,
    report.title,
    report.description,
    report.tool,
    report.command,
    report.page,
    report.errorCode,
    report.repro,
    JSON.stringify(report.tags),
    report.surface,
    report.author,
    JSON.stringify(report.context),
    report.createdAt,
  ).run();
  return report;
}

export async function listFeedbackForAdmin(
  env: Env,
  { status, kind, severity, limit = 100 }: { status?: string | null; kind?: string | null; severity?: string | null; limit?: number } = {},
) {
  await ensureTable(env);
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (status && (FEEDBACK_STATUSES as readonly string[]).includes(status)) {
    clauses.push('status = ?');
    binds.push(status);
  }
  if (kind && (FEEDBACK_KINDS as readonly string[]).includes(kind)) {
    clauses.push('kind = ?');
    binds.push(kind);
  }
  if (severity && (FEEDBACK_SEVERITIES as readonly string[]).includes(severity)) {
    clauses.push('severity = ?');
    binds.push(severity);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = Math.max(1, Math.min(500, Number.isSafeInteger(limit) ? limit : 100));
  const res = await env.ACCOUNTS.prepare(
    `SELECT * FROM agent_feedback ${where} ORDER BY created_at DESC LIMIT ?`,
  ).bind(...binds, safeLimit).all();
  return (res.results ?? []).map((row: Record<string, unknown>) => ({
    format: FEEDBACK_FORMAT,
    id: String(row.id),
    kind: String(row.kind),
    severity: String(row.severity),
    status: String(row.status),
    title: String(row.title),
    description: String(row.description),
    tool: row.tool ?? null,
    command: row.command ?? null,
    page: row.page ?? null,
    errorCode: row.error_code ?? null,
    repro: row.repro ?? null,
    tags: safeJson(row.tags_json, []),
    surface: String(row.surface),
    author: row.author ?? null,
    context: safeJson(row.context_json, {}),
    createdAt: Number(row.created_at),
    createdAtIso: new Date(Number(row.created_at)).toISOString(),
    resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : Number(row.resolved_at),
    resolutionNote: row.resolution_note ?? null,
  }));
}

export async function updateFeedbackStatusForAdmin(
  env: Env,
  id: string,
  input: { status?: string; resolutionNote?: string | null },
) {
  if (!FEEDBACK_ID_RE.test(id)) throw new HttpError(404, 'not_found', 'Unknown feedback id');
  const status = String(input.status ?? '').trim().toLowerCase();
  if (!(FEEDBACK_STATUSES as readonly string[]).includes(status)) {
    throw new HttpError(400, 'invalid_feedback', `Invalid status: ${status}`);
  }
  const note = input.resolutionNote === undefined || input.resolutionNote === null
    ? null : String(input.resolutionNote).trim().slice(0, 2000) || null;
  const resolvedAt = status === 'resolved' || status === 'wontfix' ? Date.now() : null;
  await ensureTable(env);
  const res = await env.ACCOUNTS.prepare(
    `UPDATE agent_feedback SET status = ?, resolved_at = ?, resolution_note = ? WHERE id = ?`,
  ).bind(status, resolvedAt, note, id).run();
  if (!res.meta?.changes) return null;
  return { id, status, resolvedAt, resolutionNote: note };
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}
