// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
// First: install ML-DSA-65 before any module can sign.
import "./mldsa65";
import { refreshChannelNotices } from "./channel-notices";
import type { Env } from "./env";
import { route } from "./router";
import { reconcileSubdomainMirrors } from "./subdomains";
import { reconcileSuspensions } from "./abuse/reconcile";
import { reconcileBillingAndUsage } from "./billing/usage-sync";
import { reconcileTurnUsage } from "./billing/turn-usage";
import { syncReleaseBroadcasts } from "./broadcasts";
import { maintainServiceAnalytics } from "./admin/analytics";
import { runScheduledQuotaChecks } from "./page-lifecycle";
import { retryTeamRosters } from "./team-roster";
import { pruneDailyDoUsage } from './do-quotas';
import { pruneCloudAgentRequests } from './cloud-agent';
import { sweepSharedRoots } from './shared-content';
import { sweepSharedFiles } from './shared-files';

// Every Worker (staging, production, local development, the public test fixture and freshly provisioned ones from `scripts/provision.mjs`) binds these classes. Their names are permanent: stored pages belong to them (storage-migrations.ts changes what is inside).
export { Tendril as TendrilS23 } from "./tendril";
export { AgentHub as AgentHubS23 } from "./agent-hub";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(refreshChannelNotices(env).catch(error => console.error("Release advisory refresh failed", error)));
    ctx.waitUntil(pruneDailyDoUsage(env));
    ctx.waitUntil(sweepSharedRoots(env).catch(error => console.error("Shared image retention sweep failed; the next one resumes it", error)));
    ctx.waitUntil(sweepSharedFiles(env).catch(error => console.error("Shared publication file sweep failed; the next one resumes it", error)));
    if (env.AI) ctx.waitUntil(pruneCloudAgentRequests(env));
    ctx.waitUntil(Promise.all([reconcileSubdomainMirrors(env), reconcileSuspensions(env), reconcileBillingAndUsage(env), reconcileTurnUsage(env).catch(error => console.error("TURN usage reconciliation failed; the window is retried", error)), syncReleaseBroadcasts(env, { force: true }), maintainServiceAnalytics(env), runScheduledQuotaChecks(env), retryTeamRosters(env).catch(error => console.error("Team roster retries failed", error))]));
  },
} satisfies ExportedHandler<Env>;
