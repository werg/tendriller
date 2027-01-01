/**
 * Opens a page's log without showing this device's network address to the page's host (docs/RELAY.md). Loaded only when somebody wants it:
 *
 *     const relayed = relayedPage(base)
 *     await openLogPage({ base, store, ...relayed.options })      // or openPublicLog(base, logId, { fetch: relayed.options.fetch })
 *
 * The session asks as a visitor does, or as a device that is a member already: no cookie and no account goes this way, so signing in, joining by an
 * account and creating a page don't work over it. Whatever fails on the path fails; nothing here asks the host directly.
 */
import { verifyMLDSA65 } from '@chronolog/peer-session/signing';
import { createRelayClient, type KeyWitness } from '../contract/relay/client.ts';
import { defaultPath, type GatewayListing, type PathReview, type PathSetting, type RelayListing } from '../contract/relay/path.ts';
import { relayDeployment, relayStageOf } from '../contract/relay-deployments.ts';

export type { GatewayListing, KeyWitness, PathReview, PathSetting, RelayListing };
export { parsePathSetting } from '../contract/relay/path.ts';

export interface RelayedPageOptions {
  /** The person's choice, as JSON: which relays, in which order, over which network. Default: Tendriller's relay, reached directly. */
  readonly path?: PathSetting;
  /** Relays besides Tendriller's own, which a path can name. */
  readonly relays?: readonly RelayListing[];
  /** The gateway of the page's host. Needed for a custom domain or a service that Tendriller doesn't run. */
  readonly service?: GatewayListing;
  /** Others who have to name the same key of the day, so that nobody is given one of their own. */
  readonly witnesses?: readonly KeyWitness[];
  /** Speaks to a SOCKS5 proxy, such as Tor's, where the realm can: Node, not a browser. */
  readonly socks?: (proxy: string) => (url: string, init: RequestInit) => Promise<Response>;
  /** Carries the sealed requests to the first relay. Default: the realm's own. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface RelayedPage {
  /** All three together, for `openLogPage`: a signal socket or a direct link to a member would show the address. */
  readonly options: { readonly fetch: typeof fetch; readonly signals: false; readonly peers: false };
  /** Who on the path gets to see what, and what weakens it, for the person's settings. */
  readonly review: PathReview;
}

/** `page`: its address. Throws where no path can be had, and never falls back to none. */
export function relayedPage(page: string | URL, { path, relays = [], service, witnesses, socks, fetch: carry }: RelayedPageOptions = {}): RelayedPage {
  const stage = relayStageOf(page), own = stage && relayDeployment(stage), gateway = service ?? own?.service;
  if (!gateway) throw Object.assign(new Error("This page's host has no relay gateway that this version knows."), { code: 'page_relay_unavailable' });
  const known = [...(own?.relays ?? []), ...relays];
  const client = createRelayClient({
    service: gateway, relays: known, path: path ?? defaultPath(known), verify: verifyMLDSA65,
    ...(witnesses ? { witnesses } : {}), ...(socks ? { socks } : {}), ...(carry ? { fetch: carry } : {}),
  });
  return { options: { fetch: client.fetch, signals: false, peers: false }, review: client.review };
}
