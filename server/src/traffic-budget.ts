import type { Env } from './env';
import { HttpError } from './http';

/** Seconds a request refused by the page or account budget waits before retrying (`Retry-After`). */
export const TRAFFIC_RETRY_AFTER_SECONDS = 5;

/**
 * A lane: a second, small allowance a request may use after the generic budget refuses it. Each
 * principal (account, or the shared open-public link) holds at most `perPrincipal`, and all
 * principals on one page together at most `page`, so minting principals cannot turn it into an
 * unbounded bypass. Token buckets refill one token per `refillMs`.
 */
export const CONTROL_LANE = Object.freeze({
  perPrincipal: Object.freeze({ burst: 6, refillMs: 3_000 }),
  page: Object.freeze({ burst: 30, refillMs: 1_000 }),
});

interface Bucket { tokens: number; at: number }
interface BucketLimits { burst: number; refillMs: number }

function refilled(bucket: Bucket | undefined, limits: BucketLimits, now: number): Bucket {
  if (!bucket) return { tokens: limits.burst, at: now };
  return { tokens: Math.min(limits.burst, bucket.tokens + Math.max(0, now - bucket.at) / limits.refillMs), at: now };
}

/** One page's control lane, kept in the page Durable Object's memory (no storage reads or writes). */
export interface ControlLane {
  /** Take one token for `principal`: 0 when admitted, else the milliseconds until one is free. */
  take(principal: string, now?: number): number;
}

export function createControlLane(limits: { perPrincipal: BucketLimits; page: BucketLimits } = CONTROL_LANE): ControlLane {
  const principals = new Map<string, Bucket>();
  let page: Bucket | undefined;
  return {
    take(principal, now = Date.now()) {
      const own = refilled(principals.get(principal), limits.perPrincipal, now);
      const shared = refilled(page, limits.page, now);
      const wait = Math.max(own.tokens >= 1 ? 0 : (1 - own.tokens) * limits.perPrincipal.refillMs,
        shared.tokens >= 1 ? 0 : (1 - shared.tokens) * limits.page.refillMs);
      if (wait === 0) { own.tokens -= 1; shared.tokens -= 1; }
      page = shared;
      principals.set(principal, own);
      // Full buckets carry no state: drop them so idle principals cost no memory.
      if (principals.size > 256) for (const [key, bucket] of principals) if (refilled(bucket, limits.perPrincipal, now).tokens >= limits.perPrincipal.burst) principals.delete(key);
      return Math.ceil(wait);
    },
  };
}

/**
 * Pinned publication assets (`GET _publications/<n>/<path>`) are immutable bytes served by the
 * Worker after one page authorization check; they never charge the page or owner budgets (a cold
 * first visit fetches dozens). This per-principal allowance bounds abuse instead: a burst of 600
 * refilling 20 a second, and 6,000 page-wide refilling 100 a second.
 */
export const ASSET_LANE = Object.freeze({
  perPrincipal: Object.freeze({ burst: 600, refillMs: 50 }),
  page: Object.freeze({ burst: 6_000, refillMs: 10 }),
});

const assetLanes = new WeakMap<object, ControlLane>();
/** The pinned-asset allowance of one page host (one per Durable Object instance). */
export function assetLaneOf(host: object): ControlLane {
  let lane = assetLanes.get(host);
  if (!lane) assetLanes.set(host, lane = createControlLane(ASSET_LANE));
  return lane;
}

/** A request's claim on a lane, by the principal that sends it. */
export interface ControlClaim { lane: ControlLane; principal: string; now?: number }

const limited = (code: string, message: string, retryAfterSeconds = TRAFFIC_RETRY_AFTER_SECONDS, extra?: Record<string, unknown>) =>
  new HttpError(429, code, message, { retryAfterMs: retryAfterSeconds * 1000, ...(extra ?? {}) }, { 'Retry-After': String(retryAfterSeconds) });

/**
 * Approximate regional request budgets; no Durable Object storage reads or writes. A request
 * with a lane claim (`control`) the page or owner budget refuses may still pass on that lane.
 */
export async function admitPageTraffic(
  env: Pick<Env, 'PAGE_RATE' | 'ACCOUNT_RATE'>,
  pageId: string,
  /** The account whose request rate this traffic charges: the page owner's, unless the traffic's
   * budget key is the page's anonymous visitors' (`chargesOwner`, capacity.ts). */
  chargedAccount: string | null,
  control?: ControlClaim,
): Promise<void> {
  const refused = (code: string, message: string, scope: 'page' | 'account') => {
    if (!control) throw limited(code, message, TRAFFIC_RETRY_AFTER_SECONDS, { scope, metric: `${scope}_requests` });
    const wait = control.lane.take(control.principal, control.now);
    if (wait > 0) throw limited(code, message, Math.max(1, Math.ceil(wait / 1000)), { scope, metric: `${scope}_requests` });
  };
  if (!(await env.PAGE_RATE.limit({ key: pageId })).success)
    return refused('page_rate_limited', 'This page is receiving too many requests. Try again shortly.', 'page');
  if (chargedAccount && !(await env.ACCOUNT_RATE.limit({ key: chargedAccount })).success)
    return refused('account_rate_limited', 'This account is receiving too many page requests. Try again shortly.', 'account');
}

/**
 * Storage read budget. Request budgets count requests; what a page object actually spends is
 * SQLite rows read (the platform's metered unit). A client stuck in a cheap-looking retry loop,
 * a few requests a minute that each re-read the control history, never trips a request limit
 * yet reads millions of rows a day. Every request and socket message is therefore charged the
 * rows it read, after the fact, to two token buckets held in the page object's memory: its
 * principal's (an agent, an account, a browser session or an address) and the whole page's.
 * A principal or page in debt is refused with 429 and a Retry-After until refill repays it, so
 * a runaway client converges on the refill rate instead of the account's daily quota.
 * A separate pair of buckets bounds SQLite writes. The limits are there for a client that runs
 * away: a publication of the largest size reads about 27,000 rows and writes about 18,000.
 */
// A 30-day month without pause, at $0.001 a million rows read: a principal costs $2.60, a page $5.20.
export const READ_BUDGET = Object.freeze({
  perPrincipal: Object.freeze({ burst: 1_000_000, refillMs: 1 }),
  page: Object.freeze({ burst: 2_000_000, refillMs: 0.5 }),
});

// The same at $1.00 a million rows written: a principal costs $5.50, a page $11.
export const WRITE_BUDGET = Object.freeze({
  perPrincipal: Object.freeze({ burst: 250_000, refillMs: 500 }),
  page: Object.freeze({ burst: 500_000, refillMs: 250 }),
});

export interface ReadBudget {
  /** 0 when `principal` may proceed, else the milliseconds until its (or the page's) debt is repaid. */
  wait(principal: string, now?: number): number;
  /** Charge `rows` read on behalf of `principal` (buckets may go into debt). */
  charge(principal: string, rows: number, now?: number): void;
  /** Rows charged since the object started; for diagnostics. */
  readonly charged: number;
}

function refilledDebt(bucket: Bucket | undefined, limits: BucketLimits, now: number): Bucket {
  if (!bucket) return { tokens: limits.burst, at: now };
  return { tokens: Math.min(limits.burst, bucket.tokens + Math.max(0, now - bucket.at) / limits.refillMs), at: now };
}

export function createReadBudget(limits: { perPrincipal: BucketLimits; page: BucketLimits } = READ_BUDGET): ReadBudget {
  const principals = new Map<string, Bucket>();
  let page: Bucket | undefined, charged = 0;
  const debtWait = (bucket: Bucket, l: BucketLimits) => bucket.tokens > 0 ? 0 : Math.ceil((1 - bucket.tokens) * l.refillMs);
  // Debt is repaid in full up to one burst: forgiving more would let a client whose every request
  // costs a lot go on at that cost.
  const floorTokens = (l: BucketLimits) => -l.burst;
  return {
    wait(principal, now = Date.now()) {
      const own = refilledDebt(principals.get(principal), limits.perPrincipal, now);
      const shared = refilledDebt(page, limits.page, now);
      return Math.max(debtWait(own, limits.perPrincipal), debtWait(shared, limits.page));
    },
    charge(principal, rows, now = Date.now()) {
      if (!(rows > 0)) return;
      charged += rows;
      const own = refilledDebt(principals.get(principal), limits.perPrincipal, now);
      own.tokens = Math.max(floorTokens(limits.perPrincipal), own.tokens - rows);
      principals.set(principal, own);
      page = refilledDebt(page, limits.page, now);
      page.tokens = Math.max(floorTokens(limits.page), page.tokens - rows);
      // Full buckets carry no state: drop them so idle principals cost no memory.
      if (principals.size > 1024) for (const [key, bucket] of principals) if (refilledDebt(bucket, limits.perPrincipal, now).tokens >= limits.perPrincipal.burst) principals.delete(key);
    },
    get charged() { return charged; },
  };
}

const readBudgets = new WeakMap<object, ReadBudget>();
/** The storage read budget of one page host (one per Durable Object instance). */
export function readBudgetOf(host: object): ReadBudget {
  let budget = readBudgets.get(host);
  if (!budget) readBudgets.set(host, budget = createReadBudget());
  return budget;
}

/** Refuse a principal (or page) in read debt: 429 with the time until it is repaid. */
export function admitReads(budget: ReadBudget, principal: string, now?: number): void {
  const wait = budget.wait(principal, now);
  if (wait > 0) throw limited('read_budget_exhausted',
    'This client has read too much page storage recently. Slow down and retry after the indicated delay.',
    Math.max(1, Math.ceil(wait / 1000)), { scope: 'principal', metric: 'storage_rows_read' });
}

/** A short, non-reversible key for a credential-bearing header (never kept verbatim). */
export function principalDigest(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

const writeBudgets = new WeakMap<object, ReadBudget>();
export function writeBudgetOf(host: object): ReadBudget {
  let budget = writeBudgets.get(host);
  if (!budget) writeBudgets.set(host, budget = createReadBudget(WRITE_BUDGET));
  return budget;
}

export function admitWrites(budget: ReadBudget, principal: string, now?: number): void {
  const wait = budget.wait(principal, now);
  if (wait > 0) throw limited('write_budget_exhausted', 'Too many storage writes. Try again shortly.',
    Math.max(1, Math.ceil(wait / 1000)), { scope: 'principal', metric: 'storage_rows_written' });
}
