// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
// First: install ML-DSA-65 before any module can sign.
import "./mldsa65";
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

// Every Worker (staging, production, local development, the public test fixture and freshly provisioned ones from `scripts/provision.mjs`) binds these storage-revision classes; staging and production's `storage-21-drop-old` migration deleted their earlier namespaces.
export { Tendril as TendrilS21 } from "./tendril";
export { Admission, Admission as AdmissionS21 } from "./creation-gate";
export { AgentHub as AgentHubS21 } from "./agent-hub";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(pruneDailyDoUsage(env));
    if (env.AI) ctx.waitUntil(pruneCloudAgentRequests(env));
    ctx.waitUntil(Promise.all([reconcileSubdomainMirrors(env), reconcileSuspensions(env), reconcileBillingAndUsage(env), reconcileTurnUsage(env).catch(error => console.error("TURN usage reconciliation failed; the window is retried", error)), syncReleaseBroadcasts(env, { force: true }), maintainServiceAnalytics(env), runScheduledQuotaChecks(env), retryTeamRosters(env).catch(error => console.error("Team roster retries failed", error))]));
  },
} satisfies ExportedHandler<Env>;
