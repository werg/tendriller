import { PLANS, type PlanQuotas } from './billing/plans';
import { cachedAccountEntitlements } from './billing/entitlements';
import type { Env } from './env';
import { HttpError } from './http';
import { TtlCache } from './isolate-cache';

const DAY = 86_400_000, GLOBAL = '__global__';
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
interface Usage { requests: number; rowsRead: number; rowsWritten: number }
interface Delta extends Usage { account: string; day: string }
type Host = { env: Env; ctx: Pick<DurableObjectState, 'waitUntil'> };
interface Batch { pending: Map<string, Delta>; cancelTimer?: () => void; flushing?: Promise<void> }
const batches = new WeakMap<Host, Batch>();
/** How long an object's usage waits for more before its row is written (the home-scale bench holds it over an operation). */
export const doUsageDebounce = { ms: 15_000 };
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
  batch.flushing = (async () => {
    await db.batch(rows.map(r => db.prepare(`INSERT INTO account_daily_do_usage
      (account_id,day_utc,requests,rows_read,rows_written,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(account_id,day_utc) DO UPDATE SET requests=requests+excluded.requests,
      rows_read=rows_read+excluded.rows_read, rows_written=rows_written+excluded.rows_written, updated_at=excluded.updated_at`)
      .bind(r.account, r.day, r.requests, r.rowsRead, r.rowsWritten, Date.now())));
  })().catch(error => {
    for (const row of rows) merge(batch, row);
    throw error;
  }).finally(() => { batch.flushing = undefined; });
  await batch.flushing;
}

export function recordDoUsage(host: Host, ownerAccount: string | null, usage: Usage): void {
  const accounts = ownerAccount ? [ownerAccount] : [];
  if (globalCaps(host.env).some(cap => cap !== null)) accounts.push(GLOBAL);
  if (!accounts.length) return;
  let batch = batches.get(host);
  if (!batch) batches.set(host, batch = { pending: new Map() });
  const day = utcDay(Date.now());
  const ready = accounts.map(account => merge(batch, { account, day, ...usage }))
    .some(r => r.requests >= 25 || r.rowsRead >= 1000 || r.rowsWritten >= 100);
  if (ready) host.ctx.waitUntil(flushDoUsageNow(host));
  else if (!batch.cancelTimer) {
    const state = batch;
    host.ctx.waitUntil(new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { state.cancelTimer = undefined; resolve(true); }, doUsageDebounce.ms);
      state.cancelTimer = () => { clearTimeout(timer); state.cancelTimer = undefined; resolve(false); };
    }).then(expired => expired ? flushDoUsageNow(host) : undefined));
  }
}

interface DailyCounts { requests: number; rows_read: number; rows_written: number }
const quotaCaps = (plan: PlanQuotas) => [plan.doDailyRequests, plan.doDailyRowsRead, plan.doDailyRowsWritten];
function exhausted(row: DailyCounts | null, caps: (number | null)[]) {
  const counts = [row?.requests ?? 0, row?.rows_read ?? 0, row?.rows_written ?? 0];
  return caps.some((cap, i) => cap !== null && counts[i] >= cap);
}
const decisions = new TtlCache<boolean>(15_000);
const globalDecisions = new TtlCache<boolean>(15_000);
export async function enforcePreDoQuota(env: Env, pageId: string): Promise<void> {
  const now = Date.now(), day = utcDay(now), global = globalCaps(env), db = env.ACCOUNTS;
  if (!db) return;
  const globallyFull = global.some(cap => cap !== null) && await globalDecisions.get(`${day}:${global.join(',')}`, async () => {
    const row = await db.prepare('SELECT requests, rows_read, rows_written FROM account_daily_do_usage WHERE account_id=? AND day_utc=?')
      .bind(GLOBAL, day).first<DailyCounts>();
    return exhausted(row, global);
  }, db);
  const exceeded = globallyFull || await decisions.get(`${day}:${pageId}`, async () => {
    const row = await db.prepare(`SELECT t.owner_account, u.requests, u.rows_read, u.rows_written FROM tendrils t
      LEFT JOIN account_daily_do_usage u ON u.account_id=t.owner_account AND u.day_utc=? WHERE t.id=?`)
      .bind(day, pageId).first<DailyCounts & {owner_account:string | null}>();
    // Below even the Free caps, no account-plan lookup is necessary.
    if (!row?.owner_account || !exhausted(row, quotaCaps(PLANS.free.quotas))) return false;
    const { quotas } = await cachedAccountEntitlements(env, row.owner_account);
    return exhausted(row, quotaCaps(quotas));
  }, db);
  if (exceeded) throw new HttpError(429, 'do_daily_quota_exceeded', 'Daily page service quota reached.', undefined,
    { 'Retry-After': String(Math.ceil((DAY - now % DAY) / 1000)) });
}

export function pruneDailyDoUsage(env: Env) {
  return env.ACCOUNTS.prepare('DELETE FROM account_daily_do_usage WHERE day_utc < ?').bind(utcDay(Date.now() - 2 * DAY)).run();
}
