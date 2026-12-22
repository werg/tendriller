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
// signs only when the log changed and never twice within `intervalMs`. After a run that listed
// facts the object runs once more an interval later (writes an isolate did not report, inside its
// debounce) and once when the window behind the last listed fact passes, which signs the closing
// statement. After that the log costs nothing until the next write.

import { cachedGenesis } from './log-authority';
import type { AnchorStatement, DomainLogGenesis, SettlementPolicy } from './notary-log';
import type { Env } from './env';
import { HttpError, json, readJson } from './http';
import type { Tendril } from './tendril';

/** Who anchors a page's log: the page's host (default), or its owner and admin devices. */
export type PageFinality = 'owners' | 'host';

const FINALITY_KEY = 'log_finality';
const ANCHOR_DUE_KEY = 'log_anchor_due';
const ANCHOR_RAN_KEY = 'log_anchor_ran';
/** When the window behind the last fact the host listed passes: the closing statement is due. */
const ANCHOR_CLOSE_KEY = 'log_anchor_close';

/** Chronolog's defaults for a policy that does not name them (`DEFAULT_SETTLEMENT`). */
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_SLACK_MS = 600_000;

/** A loopback service origin: a developer's or a test run's own host, never a deployment. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|[\w.-]+\.localhost)$/u;

/**
 * The windows a test host gives the page logs created on it (`TEST_PAGE_SETTLEMENT_JSON`,
 * `{ "slackMs": 30000, "intervalMs": 1000 }`), or null for the default (session/log-page.mjs
 * `PAGE_HOST_SETTLEMENT`). An end-to-end run that checks that the host settles a write needs it to
 * settle within the run; nothing in a page waits for finality. Honoured only on a loopback service
 * origin, so a deployed host (production, staging, a preview) always gives pages the default.
 */
export function testSettlementWindows(env: Pick<Env, 'PUBLIC_BASE' | 'TEST_PAGE_SETTLEMENT_JSON'>): { slackMs: number; intervalMs: number } | null {
  const raw = env.TEST_PAGE_SETTLEMENT_JSON?.trim();
  if (!raw || !LOOPBACK_HOST.test(new URL(env.PUBLIC_BASE).hostname)) return null;
  const { slackMs, intervalMs } = JSON.parse(raw) as { slackMs?: unknown; intervalMs?: unknown };
  const within = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
  if (!within(slackMs, 1_000, 600_000) || !within(intervalMs, 10, 60_000)) throw Error('TEST_PAGE_SETTLEMENT_JSON names slackMs (1000-600000) and intervalMs (10-60000) in ms');
  return { slackMs, intervalMs };
}

/** The page's finality setting: what a log created on it names in its genesis. */
export function pageFinality(t: Tendril): PageFinality {
  return t.db.get<PageFinality>(FINALITY_KEY, 'host') === 'owners' ? 'owners' : 'host';
}

type Policy = Exclude<SettlementPolicy, 'none'>;
/** What a genesis may name as a domain's finality: signers of statements, or an agreed order (which the host does not sign). */
type Finality = NonNullable<NonNullable<DomainLogGenesis['domains']>[number]['finality']>['policy'];
/** The keys a policy names as signers, each as its hex: a key that weighs more than one is written `{ key, weight }`. */
function policyKeys(p: Finality | undefined): readonly string[] {
  if (p === undefined || p === 'none' || typeof p !== 'object') return [];
  const keys: readonly (string | { readonly key: string })[] = (p as Policy).signers?.keys ?? [];
  return keys.map(k => typeof k === 'string' ? k : k.key);
}

/** A genesis's finality policies: the authority domain's, and each application domain's. */
const genesisPolicies = (genesis: Partial<Pick<DomainLogGenesis, 'authorityFinality' | 'domains'>>): (Finality | undefined)[] =>
  [genesis.authorityFinality?.policy, ...(genesis.domains ?? []).map(d => d.finality?.policy)];

/** The policies of a genesis that name `keyHex` as a signer (the authority domain's, and each domain's). */
function hostPolicies(genesis: DomainLogGenesis, keyHex: string): Policy[] {
  return genesisPolicies(genesis).filter((p): p is Policy => policyKeys(p).includes(keyHex));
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
  if (finality === 'owners' && genesisPolicies(genesis).some(p => policyKeys(p).includes(keyHex))) return "this page keeps its host out of finality (owners): its log's finality must not name the page's service key";
  return null;
}

/** The page opened a log: from now on its setting is what the genesis says (the host anchors it, or not). */
export function recordLogFinality(t: Tendril, genesis: DomainLogGenesis, keyHex: string): void {
  t.db.set(FINALITY_KEY, hostAnchorsLog(genesis, keyHex) ? 'host' : 'owners');
}

/** How a log the host signs for paces its duty: the shortest interval and slack among its policies. */
function hostPace(genesis: DomainLogGenesis, keyHex: string): { intervalMs: number; slackMs: number } {
  const policies = hostPolicies(genesis, keyHex);
  return {
    intervalMs: Math.min(...policies.map(p => p.intervalMs ?? DEFAULT_INTERVAL_MS)),
    slackMs: Math.min(...policies.map(p => p.slackMs ?? DEFAULT_SLACK_MS)),
  };
}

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
  poked.set(tid, now + hostPace(genesis, keyHex).intervalMs);
  const ask = env.TENDRIL.get(env.TENDRIL.idFromName(tid)).fetch('https://tendril.internal/log/anchor-due', { method: 'POST' })
    .then(() => undefined, () => undefined);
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
  const ran = t.db.get<number>(ANCHOR_RAN_KEY, 0);
  scheduleAnchorDuty(t, Math.max(t.now(), ran + intervalMs));
}

/**
 * Run the host's anchoring duty for the page log if it is due: sign what the log changed since the
 * last statement (Chronolog decides what and whether), then run again after the slack so the window
 * behind the last fact closes. Returns the statements signed.
 */
export async function runAnchorDutyIfDue(
  t: Tendril,
  logId: string | null,
  service: { anchor(logId: string): Promise<readonly Pick<AnchorStatement, 'atMs' | 'covers'>[]>; genesisOf(logId: string): Promise<DomainLogGenesis> },
  keyHex: string,
): Promise<number> {
  const due = anchorDutyDue(t);
  const now = t.now();
  if (due === null || due > now) return 0;
  t.db.del(ANCHOR_DUE_KEY);
  if (logId === null) { t.db.del(ANCHOR_CLOSE_KEY); return 0; }
  let genesis: DomainLogGenesis, signed: readonly Pick<AnchorStatement, 'atMs' | 'covers'>[];
  try {
    genesis = await cachedGenesis(service, logId);
    if (!hostAnchorsLog(genesis, keyHex)) { t.db.del(ANCHOR_CLOSE_KEY); return 0; }
    signed = await service.anchor(logId);
  } catch (error) {
    // The duty stays owed: a failed run retries after an interval instead of waiting for a next write
    scheduleAnchorDuty(t, now + DEFAULT_INTERVAL_MS);
    throw error;
  }
  const pace = hostPace(genesis, keyHex);
  // A run that signed nothing (nothing new yet) does not hold the next write back
  if (signed.length > 0) t.db.set(ANCHOR_RAN_KEY, now);
  const listed = signed.flatMap(s => s.covers.map(c => c[1] ?? s.atMs));
  let close = t.db.get<number | null>(ANCHOR_CLOSE_KEY, null);
  if (listed.length > 0) {
    // The window behind the last fact listed closes a slack after it (Chronolog then signs the
    // closing statement); a write an isolate did not report waits at most one more interval
    close = Math.max(close ?? 0, Math.max(...listed) + pace.slackMs + 1_000);
    t.db.set(ANCHOR_CLOSE_KEY, close);
    scheduleAnchorDuty(t, now + pace.intervalMs);
  } else if (close !== null && close <= now) {
    // The closing run: nothing more is owed until the next write
    t.db.del(ANCHOR_CLOSE_KEY);
    close = null;
  }
  if (close !== null) scheduleAnchorDuty(t, close);
  return signed.length;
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
