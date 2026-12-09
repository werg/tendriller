// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
import type { Env } from "./env";
import { route } from "./router";
import { reconcileSubdomainMirrors } from "./subdomains";
import { reconcileSuspensions } from "./abuse/reconcile";
import { reconcileBillingAndUsage } from "./billing/usage-sync";
import { syncReleaseBroadcasts } from "./broadcasts";
import { maintainServiceAnalytics } from "./admin/analytics";
import { runScheduledQuotaChecks } from "./page-lifecycle";
import { retryTeamRosters } from "./team-roster";

import { Tendril } from "./tendril";
export { Tendril };
export { Admission } from "./creation-gate";
export { AgentHub } from "./agent-hub";
// Storage revision 21 runs in fresh namespaces of the deployed Workers.
// S13–S20 stay exported because applied staging/production migrations declare them; Cloudflare rejects a deploy that drops a migrated class without a `deleted_classes` migration.
export { Tendril as TendrilS13 };
export { Admission as AdmissionS13 } from "./creation-gate";
export { AgentHub as AgentHubS13 } from "./agent-hub";
export { Tendril as TendrilS14 };
export { Admission as AdmissionS14 } from "./creation-gate";
export { AgentHub as AgentHubS14 } from "./agent-hub";
export { Tendril as TendrilS15 };
export { Admission as AdmissionS15 } from "./creation-gate";
export { AgentHub as AgentHubS15 } from "./agent-hub";
export { Tendril as TendrilS16 };
export { Admission as AdmissionS16 } from "./creation-gate";
export { AgentHub as AgentHubS16 } from "./agent-hub";
export { Tendril as TendrilS17 };
export { Admission as AdmissionS17 } from "./creation-gate";
export { AgentHub as AgentHubS17 } from "./agent-hub";
export { Tendril as TendrilS18 };
export { Admission as AdmissionS18 } from "./creation-gate";
export { AgentHub as AgentHubS18 } from "./agent-hub";
export { Tendril as TendrilS19 };
export { Admission as AdmissionS19 } from "./creation-gate";
export { AgentHub as AgentHubS19 } from "./agent-hub";
export { Tendril as TendrilS20 };
export { Admission as AdmissionS20 } from "./creation-gate";
export { AgentHub as AgentHubS20 } from "./agent-hub";
export { Tendril as TendrilS21 };
export { Admission as AdmissionS21 } from "./creation-gate";
export { AgentHub as AgentHubS21 } from "./agent-hub";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(Promise.all([reconcileSubdomainMirrors(env), reconcileSuspensions(env), reconcileBillingAndUsage(env), syncReleaseBroadcasts(env, { force: true }), maintainServiceAnalytics(env), runScheduledQuotaChecks(env), retryTeamRosters(env).catch(error => console.error("Team roster retries failed", error))]));
  },
} satisfies ExportedHandler<Env>;
