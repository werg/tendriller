import { PLANS, type PlanQuotas } from './billing/plans';
import { cachedAccountEntitlements } from './billing/entitlements';
import type { Env } from './env';
import { HttpError } from './http';
import { TtlCache } from './isolate-cache';
import { formatQuotaWarning, QUOTA_WARNING_HEADER } from '../../contract/limits.mjs';

export { QUOTA_WARNING_HEADER };

const DAY = 86_400_000, GLOBAL = '__global__';
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
interface Usage { requests: number; rowsRead: number; rowsWritten: number }
interface Delta extends Usage { account: string; day: string }
type Host = { env: Env; ctx: Pick<DurableObjectState, 'waitUntil'> };
interface Batch { pending: Map<string, Delta>; cancelTimer?: () => void; flushing?: Promise<void> }
const batches = new WeakMap<Host, Batch>();
/**
 * Purely in-memory ephemeral WebSocket relay frames (zero SQLite reads/writes) are amortized at
 * Cloudflare Durable Objects' own 20:1 WebSocket hibernation billing ratio, so high-frequency live
 * cursors/signals cannot exhaust a page's durable daily request quota.
 */
export const EPHEMERAL_WS_BILLING_RATIO = 20;

/**
 * How long an object's usage waits for more before its row is written, and the row sizes that write
 * it sooner (the home-scale bench holds both over the operation it measures). The object cannot
 * hibernate meanwhile: a second of that costs about as much as the row it may save.
 */
export const doUsageDebounce = { ms: 1_000, requests: 25, rowsRead: 1000, rowsWritten: 100 };
const globalCaps = (env: Env) => [env.DO_GLOBAL_DAILY_REQUESTS, env.DO_GLOBAL_DAILY_ROWS_READ, env.DO_GLOBAL_DAILY_ROWS_WRITTEN]
  .map(raw => raw === undefined || raw === '' ? null : Number(raw));
function merge(batch: Batch, delta: Delta): Delta {
  const key = `${delta.day}:${delta.account}`, row = batch.pending.get(key);
  if (!row) { batch.pending.set(key, delta); return delta; }
  row.requests += delta.requests; row.rowsRead += delta.rowsRead; row.rowsWritten += delta.rowsWritten;
  return row;
}

export async function flushDoUsageNow(host: Host): Promise<void> {
  const batch = batches.get(host);
  if (!batch) return;
  batch.cancelTimer?.();
  while (batch.flushing) await batch.flushing;
  if (!batch.pending.size) return;
  const rows = [...batch.pending.values()];
  batch.pending.clear();
  const db = host.env.ACCOUNTS;
  // Every account's row in one statement (one bound parameter, however many accounts)
  batch.flushing = (async () => {
    await db.prepare(`INSERT INTO account_daily_do_usage (account_id,day_utc,requests,rows_read,rows_written,updated_at)
      SELECT r.value->>0, r.value->>1, r.value->>2, r.value->>3, r.value->>4, ?2 FROM json_each(?1) r WHERE true
      ON CONFLICT(account_id,day_utc) DO UPDATE SET requests=requests+excluded.requests,
      rows_read=rows_read+excluded.rows_read, rows_written=rows_written+excluded.rows_written, updated_at=excluded.updated_at`)
      .bind(JSON.stringify(rows.map(r => [r.account, r.day, r.requests, r.rowsRead, r.rowsWritten])), Date.now()).run();
  })().catch(error => {
    for (const row of rows) merge(batch, row);
    throw error;
  }).finally(() => { batch.flushing = undefined; });
  await batch.flushing;
}

/** One object request's usage, as an object hands it to the internal caller that charges it. */
export interface ChargedUsage extends Usage { owner: string | null }
/** The request header by which an internal caller takes the charge, and the answer's header carrying it. */
export const USAGE_TO_CALLER = 'x-tendril-usage-to-caller', DO_USAGE_HEADER = 'x-tendril-do-usage';

/** Charge usage an object handed back (its answer's `DO_USAGE_HEADER`) with this object's own. */
export function recordHandedUsage(host: Host, res: Response): void {
  let usage: ChargedUsage | null = null;
  try { usage = JSON.parse(res.headers.get(DO_USAGE_HEADER) ?? 'null') as ChargedUsage | null; } catch { usage = null; }
  if (!usage || typeof usage.requests !== 'number') return;
  recordDoUsage(host, typeof usage.owner === 'string' ? usage.owner : null,
    { requests: usage.requests, rowsRead: Number(usage.rowsRead) || 0, rowsWritten: Number(usage.rowsWritten) || 0 }, true);
}

/**
 * Charge `usage` to its owner's daily row, written with this object's next row (its one-second timer, or
 * sooner once a row grows large). `deferred`: the caller writes the rows itself (`flushDoUsageNow`)
 * once it charged a round of requests, so a large row does not write early.
 */
export function recordDoUsage(host: Host, ownerAccount: string | null, usage: Usage, deferred = false): void {
  const accounts = ownerAccount ? [ownerAccount] : [];
  if (globalCaps(host.env).some(cap => cap !== null)) accounts.push(GLOBAL);
  if (!accounts.length) return;
  let batch = batches.get(host);
  if (!batch) batches.set(host, batch = { pending: new Map() });
  const day = utcDay(Date.now());
  const ready = accounts.map(account => merge(batch, { account, day, ...usage }))
    .some(r => r.requests >= doUsageDebounce.requests || r.rowsRead >= doUsageDebounce.rowsRead || r.rowsWritten >= doUsageDebounce.rowsWritten);
  if (ready && !deferred) host.ctx.waitUntil(flushDoUsageNow(host));
  else if (!batch.cancelTimer) {
    const state = batch;
    host.ctx.waitUntil(new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { state.cancelTimer = undefined; resolve(true); }, doUsageDebounce.ms);
      state.cancelTimer = () => { clearTimeout(timer); state.cancelTimer = undefined; resolve(false); };
    }).then(expired => expired ? flushDoUsageNow(host) : undefined));
  }
}

interface DailyCounts { requests: number; rows_read: number; rows_written: number }
const METRICS = ['do_daily_requests', 'do_daily_rows_read', 'do_daily_rows_written'] as const;
const quotaCaps = (plan: PlanQuotas) => [plan.doDailyRequests, plan.doDailyRowsRead, plan.doDailyRowsWritten];
const countsOf = (row: DailyCounts | null) => [row?.requests ?? 0, row?.rows_read ?? 0, row?.rows_written ?? 0];

export interface PreDoQuotaResult {
  readonly warningHeader: string | null;
}

interface CachedDecision {
  readonly exceeded: boolean;
  readonly scope: 'account' | 'global';
  readonly metric: string | null;
  readonly used: number | null;
  readonly limit: number | null;
  readonly warning: { level: 80 | 95; metric: string; used: number; limit: number; pct: number } | null;
}

function evaluateCaps(row: DailyCounts | null, caps: (number | null)[], scope: 'account' | 'global'): CachedDecision {
  const counts = countsOf(row);
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i];
    if (cap !== null && counts[i]! >= cap) {
      return { exceeded: true, scope, metric: METRICS[i]!, used: counts[i]!, limit: cap, warning: null };
    }
  }
  let warning: CachedDecision['warning'] = null;
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i];
    if (cap === null || cap <= 0) continue;
    const pct = Math.floor((counts[i]! / cap) * 100);
    if (pct >= 80) {
      const level: 80 | 95 = pct >= 95 ? 95 : 80;
      if (!warning || pct > warning.pct) {
        warning = { level, metric: METRICS[i]!, used: counts[i]!, limit: cap, pct };
      }
    }
  }
  return { exceeded: false, scope, metric: null, used: null, limit: null, warning };
}

function nearOrOver(row: DailyCounts | null, caps: (number | null)[]): boolean {
  const counts = countsOf(row);
  return caps.some((cap, i) => cap !== null && cap > 0 && counts[i]! >= cap * 0.8);
}

const OK_DECISION: CachedDecision = Object.freeze({ exceeded: false, scope: 'account', metric: null, used: null, limit: null, warning: null });
const decisions = new TtlCache<CachedDecision>(15_000);
const globalDecisions = new TtlCache<CachedDecision>(15_000);

export async function enforcePreDoQuota(env: Env, pageId: string): Promise<PreDoQuotaResult> {
  const now = Date.now(), day = utcDay(now), global = globalCaps(env), db = env.ACCOUNTS;
  if (!db) return { warningHeader: null };
  const resetsAt = new Date(now - (now % DAY) + DAY).toISOString();
  const retryAfterSeconds = Math.max(1, Math.ceil((DAY - now % DAY) / 1000));

  const globalResult = global.some(cap => cap !== null)
    ? await globalDecisions.get(`${day}:${global.join(',')}`, async () => {
      const row = await db.prepare('SELECT requests, rows_read, rows_written FROM account_daily_do_usage WHERE account_id=? AND day_utc=?')
        .bind(GLOBAL, day).first<DailyCounts>();
      return evaluateCaps(row, global, 'global');
    }, db)
    : OK_DECISION;

  const accountResult = globalResult.exceeded
    ? OK_DECISION
    : await decisions.get(`${day}:${pageId}`, async () => {
      const row = await db.prepare(`SELECT t.owner_account, u.requests, u.rows_read, u.rows_written FROM tendrils t
        LEFT JOIN account_daily_do_usage u ON u.account_id=t.owner_account AND u.day_utc=? WHERE t.id=?`)
        .bind(day, pageId).first<DailyCounts & {owner_account:string | null}>();
      // Below 80% of even the Free caps, no account-plan lookup is necessary.
      if (!row?.owner_account || !nearOrOver(row, quotaCaps(PLANS.free.quotas))) return OK_DECISION;
      const { quotas } = await cachedAccountEntitlements(env, row.owner_account);
      return evaluateCaps(row, quotaCaps(quotas), 'account');
    }, db);

  const hit = globalResult.exceeded ? globalResult : (accountResult.exceeded ? accountResult : null);
  if (hit) {
    throw new HttpError(429, 'do_daily_quota_exceeded', 'Daily page service quota reached.', {
      scope: hit.scope,
      metric: hit.metric,
      used: hit.used,
      limit: hit.limit,
      resetsAt,
      retryAfterMs: retryAfterSeconds * 1000,
      actionUrl: '/_tendril/manage',
    }, { 'Retry-After': String(retryAfterSeconds) });
  }
  const warn = accountResult.warning ?? globalResult.warning;
  return {
    warningHeader: warn
      ? formatQuotaWarning({ ...warn, scope: accountResult.warning ? 'account' : 'global', resetsAt, actionUrl: '/_tendril/manage' })
      : null,
  };
}

export function pruneDailyDoUsage(env: Env) {
  return env.ACCOUNTS.prepare('DELETE FROM account_daily_do_usage WHERE day_utc < ?').bind(utcDay(Date.now() - 2 * DAY)).run();
}
