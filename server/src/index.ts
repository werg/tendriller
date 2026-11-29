// Tendriller Worker entry: routes requests; the Tendril Durable Object owns all per-tendril logic.
import type { Env } from "./env";
import { route } from "./router";
import { reconcileSuspensions } from "./abuse/reconcile";
import { reconcileBillingAndUsage } from "./billing/usage-sync";
import { syncReleaseBroadcasts } from "./broadcasts";
import { maintainServiceAnalytics } from "./admin/analytics";
import { runScheduledQuotaChecks } from "./page-lifecycle";

import { Tendril } from "./tendril";
export { Tendril };
export { Admission } from "./admission";
export { AgentHub } from "./agent-hub";
// Storage revision 17 requires fresh namespaces; checked-in live bindings remain at their provisioned revision.
// S13–S16 stay exported because applied staging/production migrations declare them; Cloudflare rejects a deploy that drops a migrated class without a `deleted_classes` migration.
export { Tendril as TendrilS13 };
export { Admission as AdmissionS13 } from "./admission";
export { AgentHub as AgentHubS13 } from "./agent-hub";
export { Tendril as TendrilS14 };
export { Admission as AdmissionS14 } from "./admission";
export { AgentHub as AgentHubS14 } from "./agent-hub";
export { Tendril as TendrilS15 };
export { Admission as AdmissionS15 } from "./admission";
export { AgentHub as AgentHubS15 } from "./agent-hub";
export { Tendril as TendrilS16 };
export { Admission as AdmissionS16 } from "./admission";
export { AgentHub as AgentHubS16 } from "./agent-hub";
export { Tendril as TendrilS17 };
export { Admission as AdmissionS17 } from "./admission";
export { AgentHub as AgentHubS17 } from "./agent-hub";

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return route(req, env, ctx);
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(Promise.all([reconcileSuspensions(env), reconcileBillingAndUsage(env), syncReleaseBroadcasts(env, { force: true }), maintainServiceAnalytics(env), runScheduledQuotaChecks(env)]));
  },
} satisfies ExportedHandler<Env>;
