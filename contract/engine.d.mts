import type { CloudflareWorkersModule, ExportedHandler } from '@cloudflare/workers-types';

/**
 * Durable Object classes exported by the packaged Worker: bind TENDRIL and AGENT_HUB to them and
 * list them in `exports` with `sqlite` storage. The names are permanent, since stored pages belong to them.
 */
export declare const Page: typeof CloudflareWorkersModule.DurableObject;
export declare const AgentRoom: typeof CloudflareWorkersModule.DurableObject;
/** The packaged engine always serves requests and scheduled reconciliation. */
declare const handler: Required<Pick<ExportedHandler, 'fetch' | 'scheduled'>>;
export default handler;
