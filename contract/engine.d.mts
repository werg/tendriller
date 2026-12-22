import type { CloudflareWorkersModule, ExportedHandler } from '@cloudflare/workers-types';

/**
 * Durable Object classes exported by the packaged Worker: bind TENDRIL and AGENT_HUB to them,
 * created by one `storage-23` migration. The names are permanent, since stored pages belong to
 * them; an upgrade changes what is inside a page's database, never which class holds it.
 */
export declare const TendrilS23: typeof CloudflareWorkersModule.DurableObject;
export declare const AgentHubS23: typeof CloudflareWorkersModule.DurableObject;
/** The packaged engine always serves requests and scheduled reconciliation. */
declare const handler: Required<Pick<ExportedHandler, 'fetch' | 'scheduled'>>;
export default handler;
