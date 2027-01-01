/**
 * Periodic billing & usage reconciliation (runs in Worker `scheduled()` cron):
 * 1. Expires elapsed `past_due` grace windows and `canceled` subscriptions past `period_end`.
 * 2. Emits PAYG metered overage to Polar.sh, one event for each full chunk, strictly bounded by each
 *    account's `payg_spend_cap_cents` (when not disabled). An event is named by the total its chunk
 *    brings the period to, so one sent again (the totals were not saved, or two runs overlapped) is
 *    the same event, and Polar skips it. The month before is reported too, for all of this one: its
 *    last usage came after its last run. Each month is billed by the plan, allowances and choice it
 *    ended with, which its `usage_periods` row keeps (migration 0065).
 */
import type { Env } from "../env";
import { invalidateAccountEntitlements, planUpdateStatement } from "./entitlements";
import { ingestPolarUsageEvents, parsePolarMeters, type PolarUsageEvent } from "./polar";
import { currentUsagePeriod, estimateOverageCents, isPlanId, planSpec, previousUsagePeriod, type PlanId } from "./plans";

const MB = 1024 * 1024;
// Reported totals are multiples of these. Changing one within a period would name other events.
const MEDIA_REPORT_CHUNK_MB = 100; // 0.1 GB granularity so users aren't rounded up by whole GBs
const MCP_REPORT_CHUNK_CALLS = 1000;
const AI_REPORT_CHUNK_UNITS = 25; // 25-unit granularity ($0.50 on Pro, $0.375 on Team)
const EVENTS_PER_REQUEST = 1000;
const EXPIRED_SUBSCRIPTION = `((status = 'past_due' AND grace_until IS NOT NULL AND grace_until <= ?)
  OR (status = 'canceled' AND (period_end IS NULL OR period_end <= ?)))`;

/** The total at the end of each full chunk between what was reported and what is billable. */
function chunkTotals(reported: number, billable: number, chunk: number): number[] {
  const totals: number[] = [];
  for (let total = reported + chunk; total <= billable; total += chunk) totals.push(total);
  return totals;
}

export async function reconcileBillingAndUsage(env: Env, now = Date.now()): Promise<{
  expiredSubscriptions: number;
  flushedEvents: number;
}> {
  if (!env.ACCOUNTS) return { expiredSubscriptions: 0, flushedEvents: 0 };
  let expiredSubscriptions = 0;
  let flushedEvents = 0;

  try {
    // 1. Downgrade accounts whose past_due grace window or canceled period_end has elapsed.
    const expired = await env.ACCOUNTS.prepare(`SELECT s.account_id, s.status
      FROM subscriptions s
      JOIN accounts a ON a.id = s.account_id
      WHERE a.plan IN ('pro', 'team')
        AND ${EXPIRED_SUBSCRIPTION}`)
      .bind(now, now).all<{ account_id: string; status: string }>();

    for (const row of expired.results) {
      const [updated] = await env.ACCOUNTS.batch([
        env.ACCOUNTS.prepare(`UPDATE subscriptions SET status = 'revoked', updated_at = ?
          WHERE account_id = ? AND status = ? AND ${EXPIRED_SUBSCRIPTION}
          AND EXISTS (SELECT 1 FROM accounts WHERE id = subscriptions.account_id AND plan IN ('pro', 'team'))`)
          .bind(now, row.account_id, row.status, now, now),
        planUpdateStatement(env, row.account_id, "free", true),
        env.ACCOUNTS.prepare(`INSERT INTO audit_log (id, actor, action, subject, reason, created_at)
          SELECT ?, 'system', 'billing:downgrade_expired', ?, ?, ? WHERE changes() > 0`)
          .bind(crypto.randomUUID(), row.account_id, `previous_status=${row.status}`, now),
      ]);
      if (updated?.meta.changes) {
        invalidateAccountEntitlements(row.account_id);
        expiredSubscriptions++;
      }
    }

    // 2. Emit PAYG metered overage events to Polar (only when Polar token is configured).
    if (!env.POLAR_ACCESS_TOKEN) return { expiredSubscriptions, flushedEvents };
    for (const period of [currentUsagePeriod(now).period, previousUsagePeriod(now)]) flushedEvents += await reportOverage(env, period, now);
  } catch (err) {
    console.error("Billing reconciliation error", err);
  }

  return { expiredSubscriptions, flushedEvents };
}

/** Report one period's overage that has not been reported yet. Returns the number of events. */
async function reportOverage(env: Env, period: string, now: number): Promise<number> {
  const meters = parsePolarMeters(env);
  let flushedEvents = 0;
  // Every pay-as-you-go account, a hundred at a time: each page is reported before the next is read
  for (let after = '';;) {
    const rows = await env.ACCOUNTS.prepare(`SELECT u.account_id,
      MAX(0, u.mcp_calls - u.complimentary_mcp_calls) AS mcp_calls,
      MAX(0, u.media_bytes - u.complimentary_media_bytes) AS media_bytes,
      MAX(0, u.cloud_agent_turns - u.complimentary_cloud_agent_turns) AS cloud_agent_turns,
      u.reported_media_overage_mb, u.reported_mcp_overage_calls, u.reported_cloud_agent_overage_turns,
      u.plan, u.payg_spend_cap_cents, u.media_bytes_cap, u.mcp_call_cap, u.cloud_agent_turn_cap
      FROM usage_periods u
      WHERE u.period = ? AND u.payg_enabled = 1 AND u.plan IN ('pro', 'team') AND u.account_id > ?
      ORDER BY u.account_id LIMIT 100`)
      .bind(period, after).all<{
        account_id: string;
        mcp_calls: number;
        media_bytes: number;
        cloud_agent_turns: number;
        reported_media_overage_mb: number;
        reported_mcp_overage_calls: number;
        reported_cloud_agent_overage_turns: number;
        plan: string;
        payg_spend_cap_cents: number | null;
        media_bytes_cap: number | null;
        mcp_call_cap: number | null;
        cloud_agent_turn_cap: number | null;
      }>();

    const events: PolarUsageEvent[] = [];
    const updates: Array<{ accountId: string; mediaMb: number; mcpCalls: number; aiUnits: number }> = [];

    for (const r of rows.results) {
      if (!isPlanId(r.plan)) continue;
      const plan: PlanId = r.plan;
      const q = planSpec(plan).quotas;
      if (!q.paygAllowed) continue;

      // Respect spend cap if user did not disable it (`payg_spend_cap_cents !== null`).
      const est = estimateOverageCents(plan, {
        mediaBytes: r.media_bytes,
        mcpCalls: r.mcp_calls,
        cloudAgentTurns: r.cloud_agent_turns,
      }, r);
      const cappedRatio =
        r.payg_spend_cap_cents !== null && est.totalCents > r.payg_spend_cap_cents && est.totalCents > 0
          ? r.payg_spend_cap_cents / est.totalCents
          : 1;

      const meter = (kind: string, name: string, reported: number, overage: number, chunk: number, metadata: PolarUsageEvent["metadata"]): number => {
        const totals = chunkTotals(reported, Math.floor(overage * cappedRatio), chunk);
        for (const total of totals) {
          events.push({
            name,
            external_customer_id: r.account_id,
            external_id: `tendriller:${period}:${kind}:${r.account_id}:${total}`,
            timestamp: new Date(now).toISOString(),
            metadata: { period, plan, ...metadata },
          });
        }
        return totals.at(-1) ?? reported;
      };
      const sent = events.length;
      const mediaMb = meter("media", meters.media_egress_gb, r.reported_media_overage_mb,
        Math.floor(est.mediaOverageBytes / MB), MEDIA_REPORT_CHUNK_MB,
        { megabytes: MEDIA_REPORT_CHUNK_MB, gigabytes: MEDIA_REPORT_CHUNK_MB / 1024, unit_cents_per_gb: q.paygMediaCentsPerGb });
      const mcpCalls = meter("mcp", meters.mcp_overage_calls, r.reported_mcp_overage_calls,
        est.mcpOverageCalls, MCP_REPORT_CHUNK_CALLS,
        { calls: MCP_REPORT_CHUNK_CALLS, unit_cents_per_10k: q.paygMcpCentsPer10k });
      const aiUnits = meter("ai", meters.cloud_ai_units, r.reported_cloud_agent_overage_turns,
        est.cloudOverageTurns, AI_REPORT_CHUNK_UNITS,
        { units: AI_REPORT_CHUNK_UNITS, unit_cents_per_100: q.paygCloudTurnsCentsPer100 });
      if (events.length > sent) updates.push({ accountId: r.account_id, mediaMb, mcpCalls, aiUnits });
    }

    if (events.length > 0) {
      for (let at = 0; at < events.length; at += EVENTS_PER_REQUEST) {
        await ingestPolarUsageEvents(env, events.slice(at, at + EVENTS_PER_REQUEST));
      }
      flushedEvents += events.length;
      // Saved only once every event was taken; MAX, because an overlapping run may have got further
      await env.ACCOUNTS.batch(updates.map(u => env.ACCOUNTS.prepare(`UPDATE usage_periods
          SET reported_media_overage_mb = MAX(reported_media_overage_mb, ?),
              reported_mcp_overage_calls = MAX(reported_mcp_overage_calls, ?),
              reported_cloud_agent_overage_turns = MAX(reported_cloud_agent_overage_turns, ?),
              updated_at = ?
          WHERE account_id = ? AND period = ?`)
        .bind(u.mediaMb, u.mcpCalls, u.aiUnits, now, u.accountId, period)));
    }
    if (rows.results.length < 100) break;
    after = rows.results.at(-1)!.account_id;
  }
  return flushedEvents;
}
