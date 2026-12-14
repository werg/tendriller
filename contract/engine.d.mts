import type { CloudflareWorkersModule, ExportedHandler } from '@cloudflare/workers-types';

/**
 * Cloudflare Durable Object classes exported by the packaged Worker, named for its storage
 * revision (23): bind TENDRIL and AGENT_HUB to them, created by one `storage-23` migration.
 */
export declare const TendrilS23: typeof CloudflareWorkersModule.DurableObject;
export declare const AgentHubS23: typeof CloudflareWorkersModule.DurableObject;
/** The packaged engine always serves requests and scheduled reconciliation. */
declare const handler: Required<Pick<ExportedHandler, 'fetch' | 'scheduled'>>;
export default handler;
