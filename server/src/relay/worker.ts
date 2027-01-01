/**
 * Tendriller's relay (docs/RELAY.md), a Worker of its own: it sees who asks and can't read what. It has no logs (`observability` in
 * server/wrangler.relay.*.jsonc), no database and no account, and nothing binds it to the service but the gateway it passes on to.
 */
import { createRelay } from '../../../contract/relay/relay.ts';
import type { Handler, Transport } from '../../../contract/relay/wire.ts';

export interface RelayEnv {
  /** The service Worker. By a fetch within one zone Cloudflare would hand on the visitor's address (CF-Connecting-IP); a binding adds nothing. */
  SERVICE: Fetcher;
  RELAY_RATE: RateLimit;
  /** 32 random bytes in hex. Addresses are counted under a name made with it, which changes every hour. */
  RELAY_TAG_SECRET?: string;
  /** The address of the service's gateway. */
  SERVICE_GATEWAY: string;
  /** Gateways of others that it passes on to, such as executors or other relays: addresses with spaces between. */
  OTHER_GATEWAYS?: string;
}

let held: { readonly secret: string; readonly relay: Handler } | undefined;

export function relayOf(env: RelayEnv): Handler {
  const secret = env.RELAY_TAG_SECRET?.trim() ?? '';
  // Without it each instance would count for itself, and the limit would be none
  if (!/^[0-9a-f]{64}$/u.test(secret)) return async () => Response.json({ error: { code: 'relay_unconfigured' } }, { status: 503 });
  if (held?.secret === secret) return held.relay;
  const service: Transport = (url, init) => env.SERVICE.fetch(url, init);
  const relay = createRelay({
    gateways: [{ url: env.SERVICE_GATEWAY, fetch: service }, ...(env.OTHER_GATEWAYS ?? '').split(/\s+/u).filter(url => url !== '').map(url => ({ url }))],
    address: request => request.headers.get('CF-Connecting-IP'),
    limiter: { take: async key => (await env.RELAY_RATE.limit({ key })).success },
    tagSecret: Uint8Array.from(secret.match(/../gu) ?? [], pair => parseInt(pair, 16)),
  });
  held = { secret, relay };
  return relay;
}

export default { fetch: (request, env) => relayOf(env)(request) } satisfies ExportedHandler<RelayEnv>;
