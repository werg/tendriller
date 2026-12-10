// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { route } from "./router";
import { reconcileSubdomainMirrors } from "./subdomains";
import { reconcileSuspensions } from "./abuse/reconcile";
import { reconcileBillingAndUsage } from "./billing/usage-sync";
import { syncReleaseBroadcasts } from "./broadcasts";
import { maintainServiceAnalytics } from "./admin/analytics";
import { runScheduledQuotaChecks } from "./page-lifecycle";
import { retryTeamRosters } from "./team-roster";

// Every Worker (staging, production, local development, the public test fixture and freshly provisioned ones from `scripts/provision.mjs`) binds these storage-revision classes.
export { Tendril as TendrilS21 } from "./tendril";
export { Admission as AdmissionS21 } from "./creation-gate";
export { AgentHub as AgentHubS21 } from "./agent-hub";

// Staging and production still hold the namespaces of earlier storage revisions. Cloudflare deletes a
// class only once the live version no longer binds it (error 10061), and refuses a version that
// keeps a migrated class alive without exporting it. So the cutover takes two deploys: this one
// moves the bindings to the S21 classes and exports each earlier class as this unbound, inert
// class; the next adds the `storage-21-drop-old` migration that deletes them and drops these exports.
class RetiredStorage extends DurableObject {
  override async fetch(): Promise<Response> { return new Response(null, { status: 410 }); }
  override async alarm(): Promise<void> {}
}
export { RetiredStorage as Tendril };
export { RetiredStorage as Admission };
export { RetiredStorage as AgentHub };
export { RetiredStorage as TendrilS13 };
export { RetiredStorage as AdmissionS13 };
export { RetiredStorage as AgentHubS13 };
export { RetiredStorage as TendrilS14 };
export { RetiredStorage as AdmissionS14 };
export { RetiredStorage as AgentHubS14 };
export { RetiredStorage as TendrilS15 };
export { RetiredStorage as AdmissionS15 };
export { RetiredStorage as AgentHubS15 };
export { RetiredStorage as TendrilS16 };
export { RetiredStorage as AdmissionS16 };
export { RetiredStorage as AgentHubS16 };
export { RetiredStorage as TendrilS18 };
export { RetiredStorage as AdmissionS18 };
export { RetiredStorage as AgentHubS18 };
export { RetiredStorage as TendrilS19 };
export { RetiredStorage as AdmissionS19 };
export { RetiredStorage as AgentHubS19 };

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(Promise.all([reconcileSubdomainMirrors(env), reconcileSuspensions(env), reconcileBillingAndUsage(env), syncReleaseBroadcasts(env, { force: true }), maintainServiceAnalytics(env), runScheduledQuotaChecks(env), retryTeamRosters(env).catch(error => console.error("Team roster retries failed", error))]));
  },
} satisfies ExportedHandler<Env>;
