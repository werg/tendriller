// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
// First: install ML-DSA-65 before any module can sign.
import "./mldsa65";
import { refreshChannelNotices } from "./channel-notices";
import { DurableObject } from "cloudflare:workers";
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
import { pruneExpiredSignIns } from "./accounts/auth";
import { pruneDailyDoUsage } from './do-quotas';
import { pruneCloudAgentRequests } from './cloud-agent';
import { sweepSharedRoots } from './shared-content';
import { sweepSharedFiles } from './shared-files';

// Every Worker binds these classes under these names (`DURABLE_OBJECT_CLASSES` in scripts/storage-schema.mjs).
// Stored pages belong to the name: another name starts every page empty.
export { Tendril as Page } from "./tendril";
export { AgentHub as AgentRoom } from "./agent-hub";

// Temporary Deploy-1 retiring exports: Cloudflare requires provisioned DO classes to remain exported while
// TENDRIL/AGENT_HUB rebind to Page/AgentRoom (code 10086 / orphaned_provisioned_namespace); Deploy 2 deletes them.
export class TendrilS23 extends DurableObject<Env> {
  fetch(): Response { return new Response("retired", { status: 410 }); }
}
export class AgentHubS23 extends DurableObject<Env> {
  fetch(): Response { return new Response("retired", { status: 410 }); }
}

function daily(env: Env, ctx: ExecutionContext): void {
  const run = (what: string, work: Promise<unknown>) => ctx.waitUntil(work.catch(error => console.error(`${what} failed; tomorrow's run resumes it`, error)));
  run("Pruning daily usage", pruneDailyDoUsage(env));
  run("Pruning expired sign-ins", pruneExpiredSignIns(env));
  run("The shared image retention sweep", sweepSharedRoots(env));
  run("The shared publication file sweep", sweepSharedFiles(env));
  run("Service analytics", maintainServiceAnalytics(env));
  if (env.AI) run("Pruning assistant requests", pruneCloudAgentRequests(env));
}

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    // What reads whole tables or lists the store runs in one tick a day
    const at = new Date(event.scheduledTime);
    if (at.getUTCHours() === 3 && at.getUTCMinutes() < 15) daily(env, ctx);
    ctx.waitUntil(refreshChannelNotices(env).catch(error => console.error("Release advisory refresh failed", error)));
    ctx.waitUntil(Promise.all([reconcileSubdomainMirrors(env), reconcileSuspensions(env), reconcileBillingAndUsage(env), reconcileTurnUsage(env).catch(error => console.error("TURN usage reconciliation failed; the window is retried", error)), syncReleaseBroadcasts(env, { force: true }), runScheduledQuotaChecks(env), retryTeamRosters(env).catch(error => console.error("Team roster retries failed", error))]));
  },
} satisfies ExportedHandler<Env>;
