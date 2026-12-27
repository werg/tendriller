/**
 * Periodic billing & usage reconciliation (runs in Worker `scheduled()` cron):
 * 1. Expires elapsed `past_due` grace windows and `canceled` subscriptions past `period_end`.
 * 2. Emits PAYG metered overage events (in 100 MB media chunks & 1,000-call MCP chunks) to Polar.sh,
 *    strictly bounded by each account's `payg_spend_cap_cents` (when not disabled).
 */
import type { Env } from "../env";
import { invalidateAccountEntitlements, planUpdateStatement } from "./entitlements";
import { ingestPolarUsageEvents, parsePolarMeters, type PolarUsageEvent } from "./polar";
import { currentUsagePeriod, estimateOverageCents, GB, isPlanId, planSpec, type PlanId } from "./plans";

const MB = 1024 * 1024;
const MEDIA_REPORT_CHUNK_MB = 100; // 0.1 GB granularity so users aren't rounded up by whole GBs
const MCP_REPORT_CHUNK_CALLS = 1000;
const AI_REPORT_CHUNK_UNITS = 25; // 25-unit granularity ($0.50 on Pro, $0.375 on Team)
const EXPIRED_SUBSCRIPTION = `((status = 'past_due' AND grace_until IS NOT NULL AND grace_until <= ?)
  OR (status = 'canceled' AND (period_end IS NULL OR period_end <= ?)))`;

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
    const { period } = currentUsagePeriod(now);
    const meters = parsePolarMeters(env);

    // Every pay-as-you-go account, a hundred at a time: each page is reported before the next is read
    for (let after = '';;) {
      const rows = await env.ACCOUNTS.prepare(`SELECT u.account_id,
        MAX(0, u.mcp_calls - u.complimentary_mcp_calls) AS mcp_calls,
        MAX(0, u.media_bytes - u.complimentary_media_bytes) AS media_bytes,
        MAX(0, u.cloud_agent_turns - u.complimentary_cloud_agent_turns) AS cloud_agent_turns,
        u.reported_media_overage_mb, u.reported_mcp_overage_calls, u.reported_cloud_agent_overage_turns,
        a.plan, a.payg_enabled, a.payg_spend_cap_cents, a.media_bytes_cap, a.mcp_call_cap, a.cloud_agent_turn_cap
        FROM usage_periods u
        JOIN accounts a ON a.id = u.account_id
        WHERE u.period = ? AND a.payg_enabled = 1 AND a.plan IN ('pro', 'team') AND u.account_id > ?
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
          payg_enabled: number;
          payg_spend_cap_cents: number | null;
          media_bytes_cap: number | null;
          mcp_call_cap: number | null;
          cloud_agent_turn_cap: number | null;
        }>();

      const events: PolarUsageEvent[] = [];
      const updates: Array<{ accountId: string; addMediaMb: number; addMcpCalls: number; addAiUnits: number }> = [];

      for (const r of rows.results) {
        if (!isPlanId(r.plan)) continue;
        const plan: PlanId = r.plan;
        const q = planSpec(plan).quotas;
        if (!q.paygAllowed) continue;

        const mediaIncluded = r.media_bytes_cap ?? q.mediaBytesPerMonth ?? 0;
        const mcpIncluded = r.mcp_call_cap ?? q.mcpCallsPerMonth ?? 0;
        const aiIncluded = r.cloud_agent_turn_cap ?? q.cloudAgentHostedTurnsPerMonth ?? 0;

        // Respect spend cap if user did not disable it (`payg_spend_cap_cents !== null`).
        const est = estimateOverageCents(plan, {
          mediaBytes: r.media_bytes,
          mcpCalls: r.mcp_calls,
          cloudAgentTurns: r.cloud_agent_turns,
        });
        const cappedRatio =
          r.payg_spend_cap_cents !== null && est.totalCents > r.payg_spend_cap_cents && est.totalCents > 0
            ? r.payg_spend_cap_cents / est.totalCents
            : 1;

        const rawMediaOverageMb = Math.floor(Math.max(0, r.media_bytes - mediaIncluded) / MB);
        const billableMediaMb = Math.floor(rawMediaOverageMb * cappedRatio);
        const unreportedMediaMb = billableMediaMb - r.reported_media_overage_mb;
        const mediaChunkMb = unreportedMediaMb >= MEDIA_REPORT_CHUNK_MB
          ? Math.floor(unreportedMediaMb / MEDIA_REPORT_CHUNK_MB) * MEDIA_REPORT_CHUNK_MB
          : 0;

        const rawMcpOverage = Math.max(0, r.mcp_calls - mcpIncluded);
        const billableMcp = Math.floor(rawMcpOverage * cappedRatio);
        const unreportedMcp = billableMcp - r.reported_mcp_overage_calls;
        const mcpChunkCalls = unreportedMcp >= MCP_REPORT_CHUNK_CALLS
          ? Math.floor(unreportedMcp / MCP_REPORT_CHUNK_CALLS) * MCP_REPORT_CHUNK_CALLS
          : 0;

        const rawAiOverage = Math.max(0, r.cloud_agent_turns - aiIncluded);
        const billableAi = Math.floor(rawAiOverage * cappedRatio);
        const unreportedAi = billableAi - r.reported_cloud_agent_overage_turns;
        const aiChunkUnits = unreportedAi >= AI_REPORT_CHUNK_UNITS
          ? Math.floor(unreportedAi / AI_REPORT_CHUNK_UNITS) * AI_REPORT_CHUNK_UNITS
          : 0;

        if (mediaChunkMb > 0) {
          const newTotalMb = r.reported_media_overage_mb + mediaChunkMb;
          events.push({
            name: meters.media_egress_gb,
            external_customer_id: r.account_id,
            external_id: `tendriller:${period}:media:${r.account_id}:${newTotalMb}`,
            timestamp: new Date(now).toISOString(),
            metadata: {
              period,
              plan,
              megabytes: mediaChunkMb,
              gigabytes: Number((mediaChunkMb / 1024).toFixed(4)),
              unit_cents_per_gb: q.paygMediaCentsPerGb,
            },
          });
        }
        if (mcpChunkCalls > 0) {
          const newTotalCalls = r.reported_mcp_overage_calls + mcpChunkCalls;
          events.push({
            name: meters.mcp_overage_calls,
            external_customer_id: r.account_id,
            external_id: `tendriller:${period}:mcp:${r.account_id}:${newTotalCalls}`,
            timestamp: new Date(now).toISOString(),
            metadata: {
              period,
              plan,
              calls: mcpChunkCalls,
              unit_cents_per_10k: q.paygMcpCentsPer10k,
            },
          });
        }
        if (aiChunkUnits > 0) {
          const newTotalAi = r.reported_cloud_agent_overage_turns + aiChunkUnits;
          events.push({
            name: meters.cloud_ai_units,
            external_customer_id: r.account_id,
            external_id: `tendriller:${period}:ai:${r.account_id}:${newTotalAi}`,
            timestamp: new Date(now).toISOString(),
            metadata: {
              period,
              plan,
              units: aiChunkUnits,
              unit_cents_per_100: q.paygCloudTurnsCentsPer100,
            },
          });
        }
        if (mediaChunkMb > 0 || mcpChunkCalls > 0 || aiChunkUnits > 0) {
          updates.push({ accountId: r.account_id, addMediaMb: mediaChunkMb, addMcpCalls: mcpChunkCalls, addAiUnits: aiChunkUnits });
        }
      }

      if (events.length > 0) {
        await ingestPolarUsageEvents(env, events);
        flushedEvents += events.length;
        const stmts = updates.map(u => env.ACCOUNTS.prepare(`UPDATE usage_periods
            SET reported_media_overage_mb = reported_media_overage_mb + ?,
                reported_mcp_overage_calls = reported_mcp_overage_calls + ?,
                reported_cloud_agent_overage_turns = reported_cloud_agent_overage_turns + ?,
                updated_at = ?
            WHERE account_id = ? AND period = ?`)
          .bind(u.addMediaMb, u.addMcpCalls, u.addAiUnits, now, u.accountId, period));
        if (stmts.length > 0) await env.ACCOUNTS.batch(stmts);
      }
      if (rows.results.length < 100) break;
      after = rows.results.at(-1)!.account_id;
    }
  } catch (err) {
    console.error("Billing reconciliation error", err);
  }

  return { expiredSubscriptions, flushedEvents };
}
