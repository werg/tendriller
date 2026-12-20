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

/** Reports one author may file per hour: far above any real report rate, well below a flood. */
export const FEEDBACK_PER_AUTHOR_PER_HOUR = 60;
const HOUR_MS = 3_600_000;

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
  // One statement counts and inserts, so parallel reports cannot pass the hourly bound together.
  // The operator's token (`admin_token`) is not bounded.
  const bounded = report.author !== null && report.author !== 'admin_token';
  const inserted = await env.ACCOUNTS.prepare(
    `INSERT INTO agent_feedback (
      id, kind, severity, status, title, description, tool, command, page,
      error_code, repro, tags_json, surface, author, context_json, created_at
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE NOT ? OR (SELECT COUNT(*) FROM agent_feedback WHERE author = ? AND created_at > ?) < ?`,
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
    bounded ? 1 : 0,
    report.author,
    report.createdAt - HOUR_MS,
    FEEDBACK_PER_AUTHOR_PER_HOUR,
  ).run();
  if (!inserted.meta.changes) {
    throw new HttpError(429, 'feedback_rate_limited', `At most ${FEEDBACK_PER_AUTHOR_PER_HOUR} feedback reports an hour. Thanks: the earlier ones are filed.`);
  }
  return report;
}

export async function listFeedbackForAdmin(
  env: Env,
  { status, kind, severity, limit = 100 }: { status?: string | null; kind?: string | null; severity?: string | null; limit?: number } = {},
) {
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
