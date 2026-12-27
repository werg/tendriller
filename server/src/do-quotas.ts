import { PLANS, type PlanQuotas } from './billing/plans';
import { cachedAccountEntitlements } from './billing/entitlements';
import type { Env } from './env';
import { HttpError } from './http';
import { TtlCache } from './isolate-cache';
import { formatQuotaWarning, QUOTA_WARNING_HEADER } from '../../contract/limits.ts';

export { QUOTA_WARNING_HEADER };

const DAY = 86_400_000, GLOBAL = '__global__';
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
interface Usage { requests: number; rowsRead: number; rowsWritten: number }
type Host = { env: Env; ctx: Pick<DurableObjectState, 'waitUntil'> };
/**
 * What of a relayed WebSocket frame counts as a request: Cloudflare bills twenty as one, so live
 * cursors and signals cannot exhaust a page's daily requests.
 */
export const WS_FRAME_REQUESTS = 1 / 20;

/**
 * The usage worth one row. A row costs about as much as the requests it counts, and an object that
 * waited to gather more would be billed for the wait, so smaller usage is sampled: with a chance of
 * its share of this, it is written scaled up to it. The totals are right on average, and within a
 * percent or two at the size of the smallest daily allowance. They only limit; nothing is billed by them.
 */
export const usageSample = { requests: 25, rowsRead: 1000, rowsWritten: 100, random: Math.random };
const globalCaps = (env: Env) => [env.DO_GLOBAL_DAILY_REQUESTS, env.DO_GLOBAL_DAILY_ROWS_READ, env.DO_GLOBAL_DAILY_ROWS_WRITTEN]
  .map(raw => raw === undefined || raw === '' ? null : Number(raw));

/** Count `usage` towards its owner's day (and the host's, where it has a cap). Resolves once a row it writes is stored. */
export function recordDoUsage(host: Host, ownerAccount: string | null, usage: Usage): Promise<void> {
  const accounts = ownerAccount ? [ownerAccount] : [];
  if (globalCaps(host.env).some(cap => cap !== null)) accounts.push(GLOBAL);
  const share = Math.max(usage.requests / usageSample.requests, usage.rowsRead / usageSample.rowsRead, usage.rowsWritten / usageSample.rowsWritten);
  if (!accounts.length || share <= 0 || (share < 1 && usageSample.random() >= share)) return Promise.resolve();
  const scaled = (count: number) => Math.round(count / Math.min(1, share)), now = Date.now();
  // Every account's row in one statement
  const write = host.env.ACCOUNTS.prepare(`INSERT INTO account_daily_do_usage (account_id,day_utc,requests,rows_read,rows_written,updated_at)
      SELECT r.value, ?2, ?3, ?4, ?5, ?6 FROM json_each(?1) r WHERE true
      ON CONFLICT(account_id,day_utc) DO UPDATE SET requests=requests+excluded.requests,
      rows_read=rows_read+excluded.rows_read, rows_written=rows_written+excluded.rows_written, updated_at=excluded.updated_at`)
    .bind(JSON.stringify(accounts), utcDay(now), scaled(usage.requests), scaled(usage.rowsRead), scaled(usage.rowsWritten), now).run()
    .then(() => undefined, error => { console.error('Page usage row failed', error); });
  host.ctx.waitUntil(write);
  return write;
}

interface DailyCounts { requests: number; rows_read: number; rows_written: number }
const METRICS = ['do_daily_requests', 'do_daily_rows_read', 'do_daily_rows_written'] as const;
const quotaCaps = (plan: PlanQuotas) => [plan.doDailyRequests, plan.doDailyRowsRead, plan.doDailyRowsWritten];
/** Anonymous public traffic on one page is isolated from the owner's private account quota and bounded at 50% of the owner's plan cap. */
const publicQuotaCaps = (plan: PlanQuotas) => quotaCaps(plan).map(cap => (cap === null ? null : Math.max(1, Math.floor(cap / 2))));
const countsOf = (row: DailyCounts | null) => [row?.requests ?? 0, row?.rows_read ?? 0, row?.rows_written ?? 0];

export interface PreDoQuotaResult {
  readonly warningHeader: string | null;
}

interface CachedDecision {
  readonly exceeded: boolean;
  readonly scope: 'account' | 'page' | 'global';
  readonly metric: string | null;
  readonly used: number | null;
  readonly limit: number | null;
  readonly warning: { level: 80 | 95; metric: string; used: number; limit: number; pct: number } | null;
}

function evaluateCaps(row: DailyCounts | null, caps: (number | null)[], scope: 'account' | 'page' | 'global'): CachedDecision {
  const counts = countsOf(row);
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i] ?? null;
    if (cap !== null && counts[i]! >= cap) {
      return { exceeded: true, scope, metric: METRICS[i]!, used: counts[i]!, limit: cap, warning: null };
    }
  }
  let warning: CachedDecision['warning'] = null;
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i] ?? null;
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

export async function enforcePreDoQuota(env: Env, pageId: string, options: { anonymous?: boolean } = {}): Promise<PreDoQuotaResult> {
  const now = Date.now(), day = utcDay(now), global = globalCaps(env), db = env.ACCOUNTS;
  if (!db) return { warningHeader: null };
  const resetsAt = new Date(now - (now % DAY) + DAY).toISOString();
  const retryAfterSeconds = Math.max(1, Math.ceil((DAY - now % DAY) / 1000));
  const anonymous = Boolean(options.anonymous);

  const globalResult = global.some(cap => cap !== null)
    ? await globalDecisions.get(`${day}:${global.join(',')}`, async () => {
      const row = await db.prepare('SELECT requests, rows_read, rows_written FROM account_daily_do_usage WHERE account_id=? AND day_utc=?')
        .bind(GLOBAL, day).first<DailyCounts>();
      return evaluateCaps(row, global, 'global');
    }, db)
    : OK_DECISION;

  const accountResult = globalResult.exceeded
    ? OK_DECISION
    : await decisions.get(`${day}:${anonymous ? 'anon:' : ''}${pageId}`, async () => {
      const row = await db.prepare(`SELECT t.owner_account,
          u.requests, u.rows_read, u.rows_written,
          p.requests AS pub_requests, p.rows_read AS pub_rows_read, p.rows_written AS pub_rows_written
        FROM tendrils t
        LEFT JOIN account_daily_do_usage u ON u.account_id=t.owner_account AND u.day_utc=?
        LEFT JOIN account_daily_do_usage p ON p.account_id=('public:' || t.id) AND p.day_utc=?
        WHERE t.id=?`)
        .bind(day, day, pageId).first<DailyCounts & {
          owner_account: string | null;
          pub_requests: number | null;
          pub_rows_read: number | null;
          pub_rows_written: number | null;
        }>();
      if (!row?.owner_account) return OK_DECISION;
      const pubCounts: DailyCounts | null = anonymous && row.pub_requests !== null
        ? { requests: row.pub_requests, rows_read: row.pub_rows_read ?? 0, rows_written: row.pub_rows_written ?? 0 }
        : null;
      const checkAccount = nearOrOver(row, quotaCaps(PLANS.free.quotas));
      const checkPub = anonymous && nearOrOver(pubCounts, publicQuotaCaps(PLANS.free.quotas));
      // Below 80% of even the Free caps, no account-plan lookup is necessary.
      if (!checkAccount && !checkPub) return OK_DECISION;
      const { quotas } = await cachedAccountEntitlements(env, row.owner_account);
      if (checkPub) {
        const pubDecision = evaluateCaps(pubCounts, publicQuotaCaps(quotas), 'page');
        if (pubDecision.exceeded) return pubDecision;
      }
      if (checkAccount) return evaluateCaps(row, quotaCaps(quotas), 'account');
      return evaluateCaps(pubCounts, publicQuotaCaps(quotas), 'page');
    }, db);

  const hit = globalResult.exceeded ? globalResult : (accountResult.exceeded ? accountResult : null);
  if (hit) {
    const wait = retryAfterSeconds < 3600 ? `${Math.ceil(retryAfterSeconds / 60)} min` : `${Math.ceil(retryAfterSeconds / 3600)} h`;
    const remedy = hit.scope === 'account'
      ? ' To go on now, the page\'s owner can choose a larger plan under Billing in the dashboard.'
      : hit.scope === 'page'
        ? ' This public page reached its anonymous daily traffic allowance; signed-in members and other pages are unaffected.'
        : '';
    throw new HttpError(429, 'do_daily_quota_exceeded', `Daily page service quota reached. It goes on at 00:00 UTC, in about ${wait}.${remedy}`, {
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
      ? formatQuotaWarning({ ...warn, scope: accountResult.warning ? accountResult.scope : 'global', resetsAt, actionUrl: '/_tendril/manage' })
      : null,
  };
}

export function pruneDailyDoUsage(env: Env) {
  return env.ACCOUNTS.prepare('DELETE FROM account_daily_do_usage WHERE day_utc < ?').bind(utcDay(Date.now() - 2 * DAY)).run();
}
