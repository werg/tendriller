// Page log finality: who anchors a page's log, and the host's debounced anchoring duty.
//
// A page log is final through the cut its finality signers' anchor statements seal (Chronolog
// docs/FINALITY.md). By default the page's host is that signer: a page log names
// `notaryPolicy(<the page's service key>)` (`host`), so it finalizes whether or not any owner
// device is online, and the host is trusted for that liveness and could censor (refuse a fact by
// not listing it in time); it cannot reorder, forge or alter facts. A page may instead choose,
// before its log exists, to keep the host out (`owners`): its owner and admin devices anchor
// (`DEFAULT_SETTLEMENT`), and the host only stores and relays their statements. The setting is
// fixed in the log's genesis once the log is created (docs/TIME_AND_FINALITY.md).
//
// The host's duty is debounced: a write to a log the host signs for asks the page's object, at most
// once per anchor interval per isolate, to run `LogService.anchor(logId)` on its alarm. Chronolog
// decides what to sign, and `nextAnchorAt(logId)` says when it next owes something with no further
// write: it seals every domain the host signs behind each write, also while writes go on. The object
// also runs once more an interval after a write was reported, for those an isolate kept to itself
// inside its debounce. The deadline is the object's stored alarm, so a restart or deploy loses none.
// Once nothing is owed the log costs nothing until the next write.

import { deviceSubjectOf, principalOfSubject } from './log-authority';
import { cachedGenesis } from './log-authority';
import type { DomainLogGenesis, SettlementPolicy } from './notary-log';
import type { Env } from './env';
import { HttpError, json, readJson } from './http';
import type { Tendril } from './tendril';

/** Who anchors a page's log: the page's host (default), or its owner and admin devices. */
export type PageFinality = 'owners' | 'host';

const FINALITY_KEY = 'log_finality';
const ANCHOR_DUE_KEY = 'log_anchor_due';
const ANCHOR_RAN_KEY = 'log_anchor_ran';
/** A write was reported since the last run: others may have been held back, so one more run follows. */
const ANCHOR_WROTE_KEY = 'log_anchor_wrote';
/** Runs that failed in a row. */
const ANCHOR_FAILED_KEY = 'log_anchor_failed';
/** The longest pause between retries of a duty that keeps failing; a write asks again at once. */
const MAX_RETRY_MS = 3_600_000;

/** Chronolog's default for a policy that does not name one (`DEFAULT_SETTLEMENT`). */
const DEFAULT_INTERVAL_MS = 10_000;

/** A loopback service origin: a developer's or a test run's own host, never a deployment. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/u;

/**
 * The windows a test host gives the page logs created on it (`TEST_PAGE_SETTLEMENT_JSON`,
 * `{ "quietMs": 500, "intervalMs": 1000 }`), or null for the default (session/log-page.mjs
 * `PAGE_HOST_SETTLEMENT`). An end-to-end run that checks that the host settles a write needs it to
 * settle within the run; nothing in a page waits for finality. Honoured only on a loopback service
 * origin, so a deployed host (production, staging, a preview) always gives pages the default.
 */
export function testSettlementWindows(env: Pick<Env, 'PUBLIC_BASE' | 'TEST_PAGE_SETTLEMENT_JSON'>): { quietMs: number; intervalMs: number } | null {
  const raw = env.TEST_PAGE_SETTLEMENT_JSON?.trim();
  if (!raw || !LOOPBACK_HOST.test(new URL(env.PUBLIC_BASE).hostname)) return null;
  const parsed = JSON.parse(raw) as { quietMs?: unknown; slackMs?: unknown; intervalMs?: unknown };
  const quietMs = parsed.quietMs ?? parsed.slackMs;
  const intervalMs = parsed.intervalMs;
  const within = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
  if (!within(quietMs, 10, 600_000) || !within(intervalMs, 10, 60_000)) throw Error('TEST_PAGE_SETTLEMENT_JSON names quietMs (10-600000) and intervalMs (10-60000) in ms');
  return { quietMs, intervalMs };
}

/** The page's finality setting: what a log created on it names in its genesis. */
export function pageFinality(t: Tendril): PageFinality {
  return t.db.get<PageFinality>(FINALITY_KEY, 'host') === 'owners' ? 'owners' : 'host';
}

type Policy = Exclude<SettlementPolicy, 'none'>;
/** What a genesis may name as a topic's order: signers of statements, or an agreed order (which the host does not sign). */
type Finality = NonNullable<DomainLogGenesis['settings'][string]>['order'] extends infer O
  ? O extends { readonly policy: infer P } ? P : never
  : never;
/** The keys a policy names as signers, each as its hex: a key that weighs more than one is written `{ key, weight }`. */
function policyKeys(p: Finality | undefined): readonly string[] {
  if (p === undefined || p === 'none' || typeof p !== 'object') return [];
  const keys: readonly (string | { readonly key: string })[] = (p as Policy).signers?.keys ?? [];
  return keys.map(k => typeof k === 'string' ? k : k.key);
}

/** A genesis's finality policies: the rules (`authority`), the root (`/`), and every topic that sets an order. */
const genesisPolicies = (genesis: Partial<Pick<DomainLogGenesis, 'settings'>>): (Finality | undefined)[] =>
  Object.values(genesis.settings ?? {}).map(s => s?.order?.policy);

const matchesKey = (keys: readonly string[], keyHex: string): boolean => {
  if (keys.includes(keyHex)) return true;
  if (/^[0-9a-f]{3904}$/u.test(keyHex)) return keys.includes(principalOfSubject(deviceSubjectOf(keyHex)));
  return false;
};

/** The policies of a genesis that name `keyHex` as a signer (the authority domain's, and each domain's). */
function hostPolicies(genesis: DomainLogGenesis, keyHex: string): Policy[] {
  return genesisPolicies(genesis).filter((p): p is Policy => matchesKey(policyKeys(p), keyHex));
}

/** Whether the log's finality names the page's service key: the host then anchors it. */
export function hostAnchorsLog(genesis: DomainLogGenesis, keyHex: string): boolean {
  return hostPolicies(genesis, keyHex).length > 0;
}

/**
 * Why a page may not open a log with this settlement, or null. A page whose owners chose to keep the
 * host out (`owners`) gets no log that names the page's service key. On a `host` page the setting is
 * what clients create (session/log-page.mjs `pageSettlement`); the log's genesis decides, and
 * `recordLogFinality` keeps the page's setting equal to it.
 */
export function refuseSettlement(genesis: Partial<DomainLogGenesis>, keyHex: string, finality: PageFinality): string | null {
  if (finality === 'owners' && genesisPolicies(genesis).some(p => matchesKey(policyKeys(p), keyHex))) return "this page keeps its host out of finality (owners): its log's finality must not name the page's service key";
  return null;
}

/** The page opened a log: from now on its setting is what the genesis says (the host anchors it, or not). */
export function recordLogFinality(t: Tendril, genesis: DomainLogGenesis, keyHex: string): void {
  t.db.set(FINALITY_KEY, hostAnchorsLog(genesis, keyHex) ? 'host' : 'owners');
}

/** The shortest anchor interval among the policies the host signs by in this log. */
export const hostInterval = (genesis: DomainLogGenesis, keyHex: string): number =>
  Math.min(...hostPolicies(genesis, keyHex).map(p => p.intervalMs ?? DEFAULT_INTERVAL_MS));

// ── The stateless Worker's side: ask the page's object, at most once per interval per isolate ──

const poked = new Map<string, number>();

/**
 * After a write to `genesis`'s log on page `tid`: when the host signs for the log, ask the page's
 * object to run its anchoring duty, unless this isolate asked within the log's anchor interval.
 */
export function anchorDutyAfterWrite(env: Env, tid: string, genesis: DomainLogGenesis, keyHex: string, waitUntil?: (p: Promise<unknown>) => void): void {
  if (!hostAnchorsLog(genesis, keyHex)) return;
  const now = Date.now();
  if ((poked.get(tid) ?? 0) > now) return;
  if (poked.size >= 4096) for (const [k, until] of poked) if (until <= now) poked.delete(k);
  poked.set(tid, now + hostInterval(genesis, keyHex));
  const send = () => env.TENDRIL.get(env.TENDRIL.idFromName(tid)).fetch('https://tendril.internal/log/anchor-due', { method: 'POST' })
    .then(res => { if (!res.ok) throw Error(`anchor-due ${res.status}`); });
  // It may be the last write for long: ask twice, and if that fails let the next write ask again
  const ask = send().catch(send).catch(() => { poked.delete(tid); });
  if (waitUntil) waitUntil(ask);
}

// ── The page object's side: one alarm deadline, run on the object's alarm ──

/** When the object next runs the host's anchoring duty (null: nothing pending). */
export const anchorDutyDue = (t: Tendril): number | null => t.db.get<number | null>(ANCHOR_DUE_KEY, null);

function scheduleAnchorDuty(t: Tendril, at: number): void {
  const due = anchorDutyDue(t);
  if (due !== null && due <= at) return;
  t.db.set(ANCHOR_DUE_KEY, at);
  t.scheduleAlarm();
}

/** A write reached a log the host signs for: run the duty once its interval since the last run has passed. */
export function noteAnchorDue(t: Tendril, intervalMs = DEFAULT_INTERVAL_MS): void {
  t.db.set(ANCHOR_WROTE_KEY, true);
  const ran = t.db.get<number>(ANCHOR_RAN_KEY, 0);
  scheduleAnchorDuty(t, Math.max(t.now(), ran + intervalMs));
}

/**
 * Run the host's anchoring duty for the page log if it is due: sign what is owed (Chronolog decides
 * what and whether) and set the alarm for what comes next. Returns the statements signed.
 */
export async function runAnchorDutyIfDue(
  t: Tendril,
  logId: string | null,
  service: {
    vote(logId: string): Promise<readonly unknown[]>;
    nextVoteAt(logId: string): Promise<number | null>;
    genesisOf(logId: string): Promise<DomainLogGenesis>;
  },
  keyHex: string,
): Promise<number> {
  const due = anchorDutyDue(t);
  const now = t.now();
  if (due === null || due > now) return 0;
  const wrote = t.db.get<boolean>(ANCHOR_WROTE_KEY, false);
  t.db.del(ANCHOR_DUE_KEY);
  t.db.del(ANCHOR_WROTE_KEY);
  if (logId === null) return 0;
  try {
    const genesis = await cachedGenesis(service, logId);
    if (!hostAnchorsLog(genesis, keyHex)) return 0;
    const signed = await service.vote(logId);
    const next = await service.nextVoteAt(logId);
    t.db.del(ANCHOR_FAILED_KEY);
    // A run that signed nothing (nothing new yet) does not hold the next write back
    if (signed.length > 0) t.db.set(ANCHOR_RAN_KEY, now);
    if (wrote || signed.length > 0) scheduleAnchorDuty(t, now + hostInterval(genesis, keyHex));
    if (next !== null) scheduleAnchorDuty(t, next);
    return signed.length;
  } catch (error) {
    // The duty stays owed: a failed run retries after an interval instead of waiting for a next write,
    // and after ever longer ones while it keeps failing, so a broken log does not wake its object forever
    const failed = t.db.get<number>(ANCHOR_FAILED_KEY, 0);
    t.db.set(ANCHOR_FAILED_KEY, failed + 1);
    if (wrote) t.db.set(ANCHOR_WROTE_KEY, true);
    scheduleAnchorDuty(t, now + Math.min(MAX_RETRY_MS, DEFAULT_INTERVAL_MS * 2 ** Math.min(failed, 10)));
    throw error;
  }
}

/**
 * `_tendril/log/finality` (the page owner) and `log/finality` (a managing agent): read the page's
 * finality setting, or change it while the page has no log. Once a log exists its genesis fixes it.
 */
export async function handleFinalitySetting(t: Tendril, req: Request, hasLog: boolean): Promise<Response> {
  if (req.method === 'GET') return json({ finality: pageFinality(t), fixed: hasLog });
  if (req.method !== 'PUT') throw new HttpError(405, 'method_not_allowed');
  const body = await readJson<{ finality?: unknown }>(req, 1024);
  if (body.finality !== 'owners' && body.finality !== 'host') throw new HttpError(400, 'bad_request', 'finality is owners or host');
  if (hasLog && body.finality !== pageFinality(t)) {
    throw new HttpError(409, 'finality_fixed', "The page log's genesis fixes who anchors it; a new page chooses again");
  }
  t.db.set(FINALITY_KEY, body.finality);
  return json({ finality: body.finality, fixed: hasLog });
}
