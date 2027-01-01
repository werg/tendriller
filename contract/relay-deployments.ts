/**
 * The relays and gateways that Tendriller runs (docs/RELAY.md), as its clients know them. `signer` is the SHA-256 of the key that signs a
 * gateway's daily keys. It stands here, and so in the release, because whoever could change it on the way could read along.
 * `scripts/relay-key.ts` writes it. Null: that deployment has no gateway yet.
 */
import type { GatewayListing, RelayListing } from './relay/path.ts';

export type RelayStage = 'staging' | 'production';
export const RELAY_SIGNERS: Readonly<Record<RelayStage, string | null>> = {
  staging: null,
  production: null,
};

/** Where the service answers sealed requests, on its own origin. */
export const RELAY_GATEWAY_PATH = '/_tendril/relay/gateway';

const SERVICES: Readonly<Record<RelayStage, { readonly origin: string; readonly relay: string; readonly pages: RegExp }>> = {
  staging: { origin: 'https://staging.tendriller.dev', relay: 'https://relay-staging.tendriller.dev/', pages: /--p-9a9a9a9a9a9a\.tendriller\.dev$/u },
  production: { origin: 'https://tendriller.dev', relay: 'https://relay.tendriller.dev/', pages: /\.tendriller\.site$/u },
};

export interface RelayDeployment {
  readonly service: GatewayListing;
  /** Tendriller's own relay first: it is the default. */
  readonly relays: readonly RelayListing[];
}

export function relayDeployment(stage: RelayStage): RelayDeployment | null {
  const signer = RELAY_SIGNERS[stage], { origin, relay } = SERVICES[stage];
  return signer === null ? null : {
    service: { operator: 'Tendriller', url: origin + RELAY_GATEWAY_PATH, signer },
    relays: [{ id: 'tendriller', operator: 'Tendriller', url: relay }],
  };
}

/** Which of Tendriller's deployments has a page, by its address. Null for a custom domain or somebody else's service. */
export function relayStageOf(page: string | URL): RelayStage | null {
  const { protocol, hostname } = new URL(page);
  return protocol !== 'https:' ? null : (['staging', 'production'] as const).find(stage => SERVICES[stage].pages.test(hostname)) ?? null;
}
