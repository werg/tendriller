// SPDX-License-Identifier: MIT
/**
 * Shared agent/CLI feedback & bug report contract (`chronolog-feedback/v1`).
 * Portable across Cloudflare Workers (Hosted MCP + D1 admin stash), Node CLI (`tendril feedback`),
 * and Local Stdio MCP (`report_feedback`). Zero `node:*` imports.
 */

export const FEEDBACK_FORMAT = 'chronolog-feedback/v1';
export const FEEDBACK_KINDS = Object.freeze(/** @type {const} */ (['bug', 'ux', 'dx', 'performance', 'feature']));
export const FEEDBACK_SEVERITIES = Object.freeze(/** @type {const} */ (['low', 'medium', 'high', 'blocker']));
export const FEEDBACK_STATUSES = Object.freeze(/** @type {const} */ (['open', 'triaged', 'resolved', 'wontfix']));
export const FEEDBACK_ID_RE = /^fb_[a-f0-9]{20}$/u;

/** @typedef {(typeof FEEDBACK_KINDS)[number]} FeedbackKind */
/** @typedef {(typeof FEEDBACK_SEVERITIES)[number]} FeedbackSeverity */
/**
 * @typedef {{
 *   format: typeof FEEDBACK_FORMAT,
 *   id: string,
 *   status: (typeof FEEDBACK_STATUSES)[number],
 *   kind: FeedbackKind,
 *   severity: FeedbackSeverity,
 *   title: string,
 *   description: string,
 *   tool: string | null,
 *   command: string | null,
 *   page: string | null,
 *   errorCode: string | null,
 *   repro: string | null,
 *   tags: string[],
 *   surface: string,
 *   author: string | null,
 *   context: Record<string, unknown>,
 *   createdAt: number,
 *   createdAtIso: string,
 * }} FeedbackRecord
 */

export const FEEDBACK_TOOL_SCHEMA = Object.freeze({
  type: /** @type {const} */ ('object'),
  properties: {
    kind: { type: 'string', enum: [...FEEDBACK_KINDS], description: 'Category of feedback (default: bug).' },
    severity: { type: 'string', enum: [...FEEDBACK_SEVERITIES], description: 'Impact severity (default: medium).' },
    title: { type: 'string', minLength: 3, maxLength: 160, description: 'Short summary of the bug or friction.' },
    description: { type: 'string', minLength: 5, maxLength: 8000, description: 'Detailed report of what happened and what you expected.' },
    tool: { type: 'string', maxLength: 128, description: 'MCP tool name involved, if any.' },
    command: { type: 'string', maxLength: 256, description: 'CLI or OS command involved, if any.' },
    page: { type: 'string', maxLength: 128, description: 'Page slug or applicationId involved, if any.' },
    errorCode: { type: 'string', maxLength: 128, description: 'Error code returned, if any.' },
    repro: { type: 'string', maxLength: 4000, description: 'Minimal reproduction steps or inputs.' },
    tags: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 10 },
  },
  required: ['title', 'description'],
  additionalProperties: /** @type {const} */ (false),
});

/** @param {unknown} value @param {number} maxLen */
function cleanOptional(value, maxLen) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLen);
}

export function newFeedbackId() {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  return 'fb_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Validate and normalize an incoming feedback report into a canonical `chronolog-feedback/v1` record.
 * @param {unknown} report
 * @param {{ readonly surface?: string, readonly author?: string | null, readonly context?: Record<string, unknown>, readonly now?: number }} [options]
 * @returns {FeedbackRecord}
 */
export function normalizeFeedbackReport(report, {
  surface = 'api',
  author = null,
  context = {},
  now = Date.now(),
} = {}) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw Object.assign(new Error('Feedback payload must be a JSON object.'), { code: 'invalid_feedback' });
  }
  const raw = /** @type {Record<string, unknown>} */ (report);
  const title = cleanOptional(raw.title, 160);
  if (!title || title.length < 3) {
    throw Object.assign(new Error('Feedback title must be at least 3 characters.'), { code: 'invalid_feedback' });
  }
  const description = cleanOptional(raw.description, 8000);
  if (!description || description.length < 5) {
    throw Object.assign(new Error('Feedback description must be at least 5 characters.'), { code: 'invalid_feedback' });
  }
  const kind = /** @type {FeedbackKind} */ (raw.kind === undefined ? 'bug' : String(raw.kind).trim().toLowerCase());
  if (!FEEDBACK_KINDS.includes(kind)) {
    throw Object.assign(new Error(`Invalid feedback kind: ${kind}. Use one of: ${FEEDBACK_KINDS.join(', ')}`), { code: 'invalid_feedback' });
  }
  const severity = /** @type {FeedbackSeverity} */ (raw.severity === undefined ? 'medium' : String(raw.severity).trim().toLowerCase());
  if (!FEEDBACK_SEVERITIES.includes(severity)) {
    throw Object.assign(new Error(`Invalid feedback severity: ${severity}. Use one of: ${FEEDBACK_SEVERITIES.join(', ')}`), { code: 'invalid_feedback' });
  }
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map(t => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, 10)
    : [];
  const createdAt = Number.isFinite(now) ? Math.floor(now) : Date.now();
  return {
    format: FEEDBACK_FORMAT,
    id: newFeedbackId(),
    status: 'open',
    kind,
    severity,
    title,
    description,
    tool: cleanOptional(raw.tool, 128),
    command: cleanOptional(raw.command, 256),
    page: cleanOptional(raw.page, 128),
    errorCode: cleanOptional(raw.errorCode ?? raw.error_code, 128),
    repro: cleanOptional(raw.repro, 4000),
    tags,
    surface: String(surface || 'api').slice(0, 32),
    author: cleanOptional(author, 160),
    context: context && typeof context === 'object' && !Array.isArray(context) ? context : {},
    createdAt,
    createdAtIso: new Date(createdAt).toISOString(),
  };
}
