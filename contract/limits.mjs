/**
 * A quota or rate limit the host refused with, in one shape.
 * @typedef {{
 *   readonly code: string,
 *   readonly message: string,
 *   readonly kind: 'hard-quota' | 'rate-limit',
 *   readonly transient: boolean,
 *   readonly scope: 'account' | 'page' | 'principal' | 'global',
 *   readonly metric: string | null,
 *   readonly used: number | null,
 *   readonly limit: number | null,
 *   readonly resetsAt: string | null,
 *   readonly retryAfterMs: number | null,
 *   readonly actionUrl: string | null,
 * }} ClassifiedLimit
 */
/**
 * An account's approach to a daily quota, as `X-Tendril-Quota-Warning` states it.
 * @typedef {{
 *   readonly level: number,
 *   readonly scope: string,
 *   readonly metric: string,
 *   readonly used: number,
 *   readonly limit: number,
 *   readonly pct: number,
 *   readonly resetsAt: string | null,
 *   readonly actionUrl: string,
 * }} QuotaWarning
 */
/**
 * What a notice is written from: a classified limit or a quota warning, whole or in part.
 * @typedef {Partial<Omit<ClassifiedLimit, 'scope'>> & { readonly scope?: string, readonly level?: number, readonly pct?: number }} LimitNoticeInput
 */
/** @typedef {Headers | Record<string, string | null | undefined> | null | undefined} HeaderSource */

/**
 * How long a device lacks a page key before a person hears of it. One on its way (the device just came
 * in, or somebody was removed) takes a moment, and nobody has to do anything about that.
 */
export const KEYS_LATE_MS = 4_000;

/** How long after a page opened its device looks for others of the person's account that joined meanwhile: what a person waits for goes first. */
export const OWN_DEVICES_AFTER_MS = 2_000;

/** Resource policy for page-code publication and its retained immutable bytes. */
export const RESOURCE_LIMITS = Object.freeze({
  file_bytes: 8 * 1024 * 1024,
  // A site's retained bytes (still within the account's storage). Large sites stage their assets
  // over several requests (`peers/publication` action `stage`).
  page_bytes: 256 * 1024 * 1024,
  // Bounded by the release op: its file list must fit one 256 KiB control op (~120 B per entry).
  files_per_publication: 2048,
  path_characters: 512,
});

/** Response header emitted when an account approaches 80% or 95% of a metered daily quota. */
export const QUOTA_WARNING_HEADER = 'X-Tendril-Quota-Warning';

/** DOM event & BroadcastChannel names for platform-wide limit surfacing across tabs and Workers. */
export const LIMIT_EVENT = 'tendril:limit';
export const QUOTA_WARNING_EVENT = 'tendril:quota-warning';
export const LIMIT_BROADCAST_CHANNEL = 'tendril:limits';
/** DOM event: the page this tab shows, or its log, was deleted (`reportPageGone`). */
export const PAGE_GONE_EVENT = 'tendril:page-gone';

/**
 * Non-transient hard quota codes that must stop retry loops and surface immediately.
 * @type {ReadonlySet<string>}
 */
export const HARD_LIMIT_CODES = Object.freeze(new Set([
  'do_daily_quota_exceeded',
  'storage_quota_exceeded',
  'page_limit_exceeded',
  'account_quota_exceeded',
  'plan_limit_exceeded',
]));

/**
 * Short-lived burst/rate-limit codes that should back off cleanly and retry after Retry-After.
 * @type {ReadonlySet<string>}
 */
export const TRANSIENT_LIMIT_CODES = Object.freeze(new Set([
  'page_rate_limited',
  'account_rate_limited',
  'read_budget_exhausted',
  'write_budget_exhausted',
  'rate_limited',
  'GUEST_RATE_LIMITED',
]));

/** @param {HeaderSource} headers @param {string} name @returns {string | null} */
function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  if (typeof headers === 'object') {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) return v == null ? null : String(v);
    }
  }
  return null;
}

/** @param {HeaderSource} headers @param {number | null} [fallbackMs] */
function parseRetryAfterMs(headers, fallbackMs = null) {
  const raw = headerGet(headers, 'Retry-After');
  if (raw != null) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return Math.round(secs * 1000);
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.max(0, dateMs - Date.now());
  }
  return fallbackMs !== null && Number.isFinite(fallbackMs) && fallbackMs > 0 ? Math.round(fallbackMs) : null;
}

/**
 * Classify a structured host error payload or thrown Error into a normalized limit descriptor,
 * or `null` when the failure is not a quota/rate limit.
 * @param {unknown} input
 * @param {{ status?: number, headers?: HeaderSource }} [options]
 * @returns {ClassifiedLimit | null}
 */
export function classifyLimitError(input, { status, headers } = {}) {
  if (!input && status !== 429 && status !== 402) return null;
  // Whatever the host or a thrown value carried: every field is checked where it is read.
  const failure = /** @type {Record<string, unknown> | null | undefined} */ (input);
  const nested = failure?.error && typeof failure.error === 'object' ? failure.error : null;
  const source = /** @type {Record<string, unknown>} */ (nested ?? (failure?.limit && typeof failure.limit === 'object' ? failure.limit : failure) ?? {});
  const code = typeof source.code === 'string' && source.code
    ? source.code
    : (typeof failure?.code === 'string' && failure.code ? failure.code : null);
  const httpStatus = typeof status === 'number' ? status : (typeof failure?.status === 'number' ? failure.status : null);

  const isHard = code !== null && HARD_LIMIT_CODES.has(code);
  const isRate = (code !== null && TRANSIENT_LIMIT_CODES.has(code)) || (!isHard && httpStatus === 429);
  if (!isHard && !isRate && httpStatus !== 402) return null;

  const effectiveCode = code ?? (httpStatus === 402 ? 'plan_limit_exceeded' : 'rate_limited');
  const kind = isHard || httpStatus === 402 ? 'hard-quota' : 'rate-limit';
  const message = typeof source.message === 'string' && source.message
    ? source.message
    : (typeof failure?.message === 'string' && failure.message
      ? failure.message
      : (kind === 'hard-quota' ? 'Daily page service quota reached.' : 'Too many requests. Try again shortly.'));

  const retryAfterMs = parseRetryAfterMs(headers, Number(source.retryAfterMs ?? failure?.retryAfterMs));
  const used = Number.isFinite(Number(source.used)) ? Number(source.used) : null;
  const limit = Number.isFinite(Number(source.limit)) ? Number(source.limit) : null;
  const scope = source.scope === 'account' || source.scope === 'page' || source.scope === 'principal' || source.scope === 'global'
    ? source.scope
    : (effectiveCode === 'do_daily_quota_exceeded' || effectiveCode === 'account_rate_limited' ? 'account' : 'page');
  const metric = typeof source.metric === 'string' && source.metric ? source.metric : null;
  const resetsAt = typeof source.resetsAt === 'string' && source.resetsAt ? source.resetsAt : null;
  const actionUrl = typeof source.actionUrl === 'string' && source.actionUrl ? source.actionUrl : null;

  return Object.freeze({
    code: effectiveCode,
    message,
    kind,
    transient: kind !== 'hard-quota',
    scope,
    metric,
    used,
    limit,
    resetsAt,
    retryAfterMs,
    actionUrl,
  });
}

/**
 * Serialize an 80%/95% quota warning into the `X-Tendril-Quota-Warning` header value.
 * @param {{ level: number, metric: string, used: number, limit: number, pct: number, resetsAt?: string | null, scope?: string, actionUrl?: string | null }} warning
 */
export function formatQuotaWarning({ level, metric, used, limit, pct, resetsAt, scope = 'account', actionUrl = '/_tendril/manage' }) {
  const parts = [
    `level=${Math.round(Number(level) || 80)}`,
    `scope=${String(scope)}`,
    `metric=${String(metric || 'do_daily_requests')}`,
    `used=${Math.round(Number(used) || 0)}`,
    `limit=${Math.round(Number(limit) || 0)}`,
    `pct=${Math.round(Number(pct) || 0)}`,
  ];
  if (resetsAt) parts.push(`resetsAt=${resetsAt}`);
  if (actionUrl) parts.push(`actionUrl=${actionUrl}`);
  return parts.join('; ');
}

/**
 * Parse an `X-Tendril-Quota-Warning` header value, or `null` if absent/invalid.
 * @param {string | null | undefined} headerValue
 * @returns {QuotaWarning | null}
 */
export function parseQuotaWarning(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return null;
  /** @type {Record<string, string | undefined>} */
  const pairs = {};
  for (const part of headerValue.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) pairs[k] = v;
  }
  const level = Number(pairs.level);
  const used = Number(pairs.used);
  const limit = Number(pairs.limit);
  const pct = Number(pairs.pct);
  if (!Number.isFinite(level) || !pairs.metric || !Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    return null;
  }
  return Object.freeze({
    level,
    scope: pairs.scope || 'account',
    metric: pairs.metric,
    used,
    limit,
    pct: Number.isFinite(pct) ? pct : Math.round((used / limit) * 100),
    resetsAt: pairs.resetsAt || null,
    actionUrl: pairs.actionUrl || '/_tendril/manage',
  });
}

/** @type {Readonly<Record<string, string | undefined>>} */
const METRIC_LABELS = Object.freeze({
  do_daily_requests: 'daily page requests',
  do_daily_rows_read: 'daily storage reads',
  do_daily_rows_written: 'daily storage writes',
  storage_bytes: 'storage quota',
});

/** @param {string | null | undefined} resetsAt @param {number | null | undefined} retryAfterMs */
function formatResetCountdown(resetsAt, retryAfterMs) {
  let ms = retryAfterMs ?? NaN;
  if ((!Number.isFinite(ms) || ms <= 0) && resetsAt) {
    const t = Date.parse(resetsAt);
    if (Number.isFinite(t)) ms = Math.max(0, t - Date.now());
  }
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `Resets in ~${mins} min.`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `Resets in ~${hours}h ${rem}m (00:00 UTC).` : `Resets in ~${hours}h (00:00 UTC).`;
}

/**
 * Human-readable copy for a hard quota limit or 80%/95% proactive warning.
 * @param {LimitNoticeInput | null | undefined} info
 * @param {{ isOwner?: boolean, warning?: boolean }} [options]
 * @returns {{ title: string, body: string, actionLabel: string | null, actionUrl: string | null }}
 */
export function formatLimitNotice(info, { isOwner = false, warning = false } = {}) {
  const metricLabel = METRIC_LABELS[info?.metric ?? ''] ?? 'daily service quota';
  const used = info?.used ?? NaN, limit = info?.limit ?? NaN;
  const count = Number.isFinite(used) && Number.isFinite(limit)
    ? ` (${used.toLocaleString()} / ${limit.toLocaleString()})`
    : '';
  const reset = formatResetCountdown(info?.resetsAt, info?.retryAfterMs);
  if (warning) {
    const pct = Number.isFinite(info?.pct) ? `${info?.pct}%` : `${info?.level ?? 80}%`;
    return {
      title: `Approaching ${metricLabel} limit (${pct})`,
      body: `This account has used ${pct} of its ${metricLabel}${count}. ${reset}`.trim(),
      actionLabel: isOwner ? 'Manage plan' : null,
      actionUrl: isOwner ? (info?.actionUrl || '/_tendril/manage') : null,
    };
  }
  const localNote = 'Cached content and local/private tools remain available on this device.';
  return {
    title: 'Page service quota reached',
    body: isOwner
      ? `This account reached its ${metricLabel}${count}. ${reset} ${localNote} Upgrade your plan to restore shared sync immediately.`.trim()
      : `This page reached its ${metricLabel}. ${reset} ${localNote}`.trim(),
    actionLabel: isOwner ? 'Manage plan' : null,
    actionUrl: isOwner ? (info?.actionUrl || '/_tendril/manage') : null,
  };
}

/** @param {string} type @param {ClassifiedLimit | QuotaWarning | null | undefined} detail */
function broadcastLimit(type, detail) {
  if (!detail) return;
  try {
    if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent(type, { detail }));
    }
  } catch { /* Non-DOM realm. */ }
  try {
    if (typeof globalThis.BroadcastChannel === 'function') {
      const ch = new BroadcastChannel(LIMIT_BROADCAST_CHANNEL);
      ch.postMessage({ type, detail });
      ch.close();
    }
  } catch { /* BroadcastChannel unavailable. */ }
}

/**
 * Notify the page runtime of a hard quota or limit hit (works from both tabs and Workers).
 * @param {ClassifiedLimit | null | undefined} limit
 */
export function reportPlatformLimit(limit) {
  if (!limit || limit.kind !== 'hard-quota') return;
  broadcastLimit(LIMIT_EVENT, limit);
}

/**
 * Notify the page runtime of an 80%/95% proactive quota warning (works from both tabs and Workers).
 * @param {QuotaWarning | null | undefined} warning
 */
export function reportQuotaWarning(warning) {
  if (!warning) return;
  broadcastLimit(QUOTA_WARNING_EVENT, warning);
}

/**
 * What the host says is gone for good, from the text of its answer (`LOG_GONE: …`, HTTP 410): the
 * page, or the page's log alone. Null for any other answer, a log the host lost included.
 * @param {unknown} text
 * @returns {'page' | 'log' | null}
 */
export function goneInAnswer(text) {
  if (typeof text !== 'string' || !/^LOG_GONE\b/u.test(text)) return null;
  return /\bthis log\b/u.test(text) ? 'log' : 'page';
}

/** @param {'page' | 'log'} what */
export const pageGoneText = what => what === 'log'
  ? 'The data of this page was deleted; reload to see the page as it is now.'
  : 'This page was deleted, and what you see is the copy on this device.';

/** Tell this tab's runtime that the page, or its log, was deleted. @param {'page' | 'log'} what */
export function reportPageGone(what) {
  try {
    if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
      globalThis.dispatchEvent(new CustomEvent(PAGE_GONE_EVENT, { detail: what }));
    }
  } catch { /* Non-DOM realm. */ }
}
