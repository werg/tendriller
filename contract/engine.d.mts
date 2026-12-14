import type { CloudflareWorkersModule, ExportedHandler } from '@cloudflare/workers-types';

/**
 * Cloudflare Durable Object classes exported by the packaged Worker, named for its storage
 * revision (22): bind TENDRIL, ADMISSION and AGENT_HUB to them, created by one `storage-22` migration.
 */
export declare const TendrilS22: typeof CloudflareWorkersModule.DurableObject;
export declare const AdmissionS22: typeof CloudflareWorkersModule.DurableObject;
export declare const AgentHubS22: typeof CloudflareWorkersModule.DurableObject;
export { AdmissionS22 as Admission };
/** The packaged engine always serves requests and scheduled reconciliation. */
declare const handler: Required<Pick<ExportedHandler, 'fetch' | 'scheduled'>>;
export default handler;
