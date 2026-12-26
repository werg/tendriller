/**
 * TURN relay metering (runs in the Worker's `scheduled()` cron). Every TURN credential the host
 * issues carries a random Cloudflare `customIdentifier` recorded in `turn_credentials` against the
 * account that owned the page (realtime.ts). Cloudflare's TURN analytics
 * (`callsTurnUsageAdaptiveGroups`) report egress per identifier; each run charges one closed
 * window of it to those accounts as media bytes, then revokes the outstanding credentials of any
 * owner that is now over its media allowance. Direct peer-to-peer traffic never reaches TURN and
 * is never charged.
 */
import { parseJson } from "../../../contract/json.ts";
import type { Env } from "../env";
import { realtimeBase, turnConfigured, turnMeteringConfigured } from "../realtime";
import { accountUsageStatement, canConsumeMedia, getAccountEntitlements } from "./entitlements";
import { recordServiceUsage } from "../admin/analytics";

const MINUTE = 60_000;
/** Cloudflare analytics settle within minutes; only windows older than this are charged. */
export const TURN_USAGE_LAG_MS = 15 * MINUTE;
/** The longest window one run charges, so a stalled reconciler catches up in bounded steps. */
export const TURN_USAGE_MAX_WINDOW_MS = 6 * 60 * MINUTE;
const RETAIN_CREDENTIALS_MS = 24 * 60 * MINUTE;
const DEFAULT_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const BIND_CHUNK = 90;

/** Cloudflare's page size for adaptive groups: a full page may have more behind it. */
export const TURN_GROUPS_PAGE = 10_000;

const TURN_USAGE_QUERY = `query TurnUsage($accountTag: string!, $keyId: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      callsTurnUsageAdaptiveGroups(limit: ${TURN_GROUPS_PAGE}, filter: { keyId: $keyId, datetimeMinute_geq: $start, datetimeMinute_lt: $end }) {
        dimensions { customIdentifier }
        sum { egressBytes }
      }
    }
  }
}`;

/** One minute past a full page: the remaining identifiers, in identifier order after `after`. */
const TURN_USAGE_AFTER_QUERY = `query TurnUsageAfter($accountTag: string!, $keyId: string!, $start: Time!, $end: Time!, $after: string!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      callsTurnUsageAdaptiveGroups(limit: ${TURN_GROUPS_PAGE}, orderBy: [customIdentifier_ASC], filter: { keyId: $keyId, datetimeMinute_geq: $start, datetimeMinute_lt: $end, customIdentifier_gt: $after }) {
        dimensions { customIdentifier }
        sum { egressBytes }
      }
    }
  }
}`;

type TurnGroup = { dimensions?: { customIdentifier?: unknown }; sum?: { egressBytes?: unknown } };

async function queryTurnGroups(env: Env, start: number, end: number, after: string | null): Promise<TurnGroup[]> {
  const res = await fetch(env.CF_ANALYTICS_API_BASE || DEFAULT_GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_ANALYTICS_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      query: after === null ? TURN_USAGE_QUERY : TURN_USAGE_AFTER_QUERY,
      variables: {
        accountTag: env.CLOUDFLARE_ACCOUNT_ID, keyId: env.CF_TURN_KEY_ID, start: new Date(start).toISOString(), end: new Date(end).toISOString(),
        ...(after === null ? {} : { after }),
      },
    }),
  });
  if (!res.ok) throw new Error(`Cloudflare TURN analytics answered ${res.status}`);
  const data = await res.json() as {
    data?: { viewer?: { accounts?: Array<{ callsTurnUsageAdaptiveGroups?: TurnGroup[] }> } };
    errors?: unknown[] | null;
  };
  if (data.errors?.length) throw new Error(`Cloudflare TURN analytics failed: ${JSON.stringify(data.errors).slice(0, 300)}`);
  const accounts = data.data?.viewer?.accounts;
  if (!Array.isArray(accounts)) throw new Error("Cloudflare TURN analytics returned no account");
  return accounts[0]?.callsTurnUsageAdaptiveGroups ?? [];
}

function addGroups(egress: Map<string, number>, groups: readonly TurnGroup[]): string | null {
  let last: string | null = null;
  for (const group of groups) {
    const ident = group.dimensions?.customIdentifier, bytes = Number(group.sum?.egressBytes ?? 0);
    if (typeof ident === "string" && ident && (last === null || ident > last)) last = ident;
    if (typeof ident !== "string" || !ident || !Number.isSafeInteger(bytes) || bytes <= 0) continue;
    egress.set(ident, (egress.get(ident) ?? 0) + bytes);
  }
  return last;
}

/**
 * TURN egress bytes per customIdentifier in [start, end), from Cloudflare's GraphQL analytics.
 * A full page (`TURN_GROUPS_PAGE` groups) may hide more: the window is split in halves down to a
 * minute, and a single full minute is read on in identifier order, so no identifier goes uncharged.
 */
export async function queryTurnEgress(env: Env, start: number, end: number, egress = new Map<string, number>()): Promise<Map<string, number>> {
  const groups = await queryTurnGroups(env, start, end, null);
  if (groups.length < TURN_GROUPS_PAGE) { addGroups(egress, groups); return egress; }
  if (end - start > MINUTE) {
    const mid = start + Math.max(MINUTE, Math.floor((end - start) / 2 / MINUTE) * MINUTE);
    await queryTurnEgress(env, start, mid, egress);
    await queryTurnEgress(env, mid, end, egress);
    return egress;
  }
  // One minute holds more identifiers than a page: read it in identifier order, page after page
  const minute = new Map<string, number>();
  let after: string | null = "";
  for (let page = await queryTurnGroups(env, start, end, after); ; page = await queryTurnGroups(env, start, end, after)) {
    after = addGroups(minute, page);
    if (page.length < TURN_GROUPS_PAGE || after === null) break;
  }
  for (const [ident, bytes] of minute) egress.set(ident, (egress.get(ident) ?? 0) + bytes);
  return egress;
}

/** Revoke an account's unexpired TURN credentials at Cloudflare. Returns how many were revoked. */
export async function revokeTurnCredentials(env: Env, accountId: string, now = Date.now()): Promise<number> {
  if (!env.ACCOUNTS || !turnConfigured(env)) return 0;
  const rows = await env.ACCOUNTS.prepare("SELECT ident, usernames FROM turn_credentials WHERE account_id = ? AND expires_at > ? AND revoked_at IS NULL")
    .bind(accountId, now).all<{ ident: string; usernames: string }>();
  let revoked = 0;
  for (const row of rows.results) {
    let names: unknown;
    try { names = parseJson(row.usernames); } catch { names = []; }
    let ok = true;
    for (const name of Array.isArray(names) ? names : []) {
      if (typeof name !== "string") continue;
      const res = await fetch(`${realtimeBase(env)}/turn/keys/${encodeURIComponent(env.CF_TURN_KEY_ID!)}/credentials/${encodeURIComponent(name)}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CF_TURN_API_TOKEN}` },
      }).catch(() => null);
      if (!res || (!res.ok && res.status !== 404)) ok = false;
    }
    // A failed revocation stays outstanding and is retried by the next run.
    if (!ok) continue;
    await env.ACCOUNTS.prepare("UPDATE turn_credentials SET revoked_at = ? WHERE ident = ?").bind(now, row.ident).run();
    revoked++;
  }
  return revoked;
}

export interface TurnReconciliation {
  windowStart: number;
  windowEnd: number;
  chargedBytes: number;
  unattributedBytes: number;
  accounts: number;
  revoked: number;
}

/** Charge one closed window of Cloudflare TURN analytics to the accounts that own each credential. */
export async function reconcileTurnUsage(env: Env, now = Date.now()): Promise<TurnReconciliation | null> {
  if (!env.ACCOUNTS || !turnConfigured(env) || !turnMeteringConfigured(env)) return null;
  const db = env.ACCOUNTS;
  const mark = await db.prepare("SELECT reconciled_until FROM turn_usage_reconciled WHERE id = 1").first<{ reconciled_until: number }>();
  let start = mark?.reconciled_until ?? null;
  if (start === null) {
    const first = await db.prepare("SELECT MIN(issued_at) AS issued FROM turn_credentials").first<{ issued: number | null }>();
    if (first?.issued == null) return null;
    start = Math.floor(first.issued / MINUTE) * MINUTE;
  }
  const end = Math.min(Math.floor((now - TURN_USAGE_LAG_MS) / MINUTE) * MINUTE, start + TURN_USAGE_MAX_WINDOW_MS);
  if (end <= start) return null;

  const egress = await queryTurnEgress(env, start, end);
  const owners = new Map<string, string>();
  const idents = [...egress.keys()];
  for (let i = 0; i < idents.length; i += BIND_CHUNK) {
    const chunk = idents.slice(i, i + BIND_CHUNK);
    const rows = await db.prepare(`SELECT ident, account_id FROM turn_credentials WHERE ident IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk).all<{ ident: string; account_id: string }>();
    for (const row of rows.results) owners.set(row.ident, row.account_id);
  }
  const perAccount = new Map<string, number>();
  let chargedBytes = 0, unattributedBytes = 0;
  for (const [ident, bytes] of egress) {
    const account = owners.get(ident);
    if (!account) { unattributedBytes += bytes; continue; }
    perAccount.set(account, (perAccount.get(account) ?? 0) + bytes);
    chargedBytes += bytes;
  }
  if (unattributedBytes) console.warn("TURN egress without a recorded credential", { windowStart: start, windowEnd: end, unattributedBytes });

  // Claim the window and charge it in one transaction: a run that fails charges nothing and leaves
  // the window to the next run; a concurrent or repeated run's claim fails (the watermark moved, or
  // the row now exists), which aborts its whole batch, so the window is charged exactly once.
  // Setting the NOT NULL watermark to NULL is what makes a lost claim abort rather than no-op.
  const claim = mark
    ? db.prepare("UPDATE turn_usage_reconciled SET reconciled_until = CASE WHEN reconciled_until = ? THEN ? ELSE NULL END WHERE id = 1").bind(start, end)
    : db.prepare("INSERT INTO turn_usage_reconciled (id, reconciled_until) VALUES (1, ?)").bind(end);
  const charges = [...perAccount].map(([account, bytes]) => accountUsageStatement(env, account, { mediaBytes: bytes }, now, { mediaIntervalStart: start }))
    .filter((statement): statement is D1PreparedStatement => statement !== null);
  try {
    await db.batch([claim, ...charges]);
  } catch (error) {
    const after = await db.prepare("SELECT reconciled_until FROM turn_usage_reconciled WHERE id = 1").first<{ reconciled_until: number }>();
    // Another run moved the watermark first (and charged that window): nothing to do here
    if (after && (!mark || after.reconciled_until !== mark.reconciled_until)) return null;
    throw error;
  }
  if (chargedBytes) {
    try { await recordServiceUsage(env, { mediaBytes: chargedBytes }, now); } catch { /* Analytics cannot fail an operation. */ }
  }

  let revoked = 0;
  for (const account of perAccount.keys()) {
    const ent = await getAccountEntitlements(env, account, now);
    if (!canConsumeMedia(ent).allowed) revoked += await revokeTurnCredentials(env, account, now);
  }
  await db.prepare("DELETE FROM turn_credentials WHERE expires_at < ?").bind(end - RETAIN_CREDENTIALS_MS).run();
  return { windowStart: start, windowEnd: end, chargedBytes, unattributedBytes, accounts: perAccount.size, revoked };
}
