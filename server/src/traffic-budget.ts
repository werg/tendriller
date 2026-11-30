import type { Env } from './env';
import { HttpError } from './http';

/** Seconds a request refused by the page or account budget waits before retrying (`Retry-After`). */
export const TRAFFIC_RETRY_AFTER_SECONDS = 5;

/**
 * The control lane: host control syncs (`POST _tendril/sync/control`) that the shared page or
 * owner budget refused. Admission, removal and readmission travel only on the control scope, so
 * a device's own directory reads, mailbox rounds and watches (or every other device on a busy
 * page) must never starve them. The lane is a second, small allowance used only after the
 * generic budget refuses: each principal (account, or the shared open-public link) holds at most
 * `perPrincipal`, and all principals on one page together at most `page`, so minting principals
 * cannot turn it into an unbounded bypass. Token buckets refill one token per `refillMs`.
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

const lanes = new WeakMap<object, ControlLane>();
/** The control lane of one page host (one per Durable Object instance). */
export function controlLaneOf(host: object): ControlLane {
  let lane = lanes.get(host);
  if (!lane) lanes.set(host, lane = createControlLane());
  return lane;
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

/** A control sync's claim on the control lane, by the principal that sends it. */
export interface ControlClaim { lane: ControlLane; principal: string; now?: number }

const limited = (code: string, message: string, retryAfterSeconds = TRAFFIC_RETRY_AFTER_SECONDS) =>
  new HttpError(429, code, message, undefined, { 'Retry-After': String(retryAfterSeconds) });

/**
 * Approximate regional request budgets; no Durable Object storage reads or writes. A control
 * sync (`control`) the page or owner budget refuses may still pass on the control lane.
 */
export async function admitPageTraffic(
  env: Pick<Env, 'PAGE_RATE' | 'ACCOUNT_RATE'>,
  pageId: string,
  /** The account whose request rate this traffic charges: the page owner's, unless the traffic's
   * budget key is the page's anonymous visitors' (`chargesOwner`, capacity.ts). */
  chargedAccount: string | null,
  control?: ControlClaim,
): Promise<void> {
  const refused = (code: string, message: string) => {
    if (!control) throw limited(code, message);
    const wait = control.lane.take(control.principal, control.now);
    if (wait > 0) throw limited(code, message, Math.max(1, Math.ceil(wait / 1000)));
  };
  if (!(await env.PAGE_RATE.limit({ key: pageId })).success)
    return refused('page_rate_limited', 'This page is receiving too many requests. Try again shortly.');
  if (chargedAccount && !(await env.ACCOUNT_RATE.limit({ key: chargedAccount })).success)
    return refused('account_rate_limited', 'This account is receiving too many page requests. Try again shortly.');
}
