import type { ApplicationSession, HttpSyncLinkResult } from '@chronolog/peer-session';
import type { PeersClient } from '../contract/peers.mjs';

export interface HostSyncHandle {
  readonly last: HttpSyncLinkResult | null;
  readonly signal: AbortSignal;
  /** CAS hashes the host refused on this link, with its reason (`quota`, `size`, `unreferenced`, ...). */
  readonly refusedCas: ReadonlyMap<string, string>;
  /** Join a running synchronization or start one over both sync-v3 scopes. */
  synchronize(): Promise<HttpSyncLinkResult>;
  /** Close the shared link when the last holder releases it. */
  release(): void;
}

/** This session's one sync-v3 link to its host (`mode: 'always'`), shared by every holder. */
export declare function acquireHostSync(
  session: ApplicationSession,
  peers: Pick<PeersClient, 'syncEndpoint'>,
  options?: { readonly holdMailbox?: () => boolean },
): HostSyncHandle;
/** One synchronization through the session's shared link (opened just for it when nothing holds one). */
export declare function synchronizeHost(session: ApplicationSession, peers: Pick<PeersClient, 'syncEndpoint'>): Promise<HttpSyncLinkResult>;
/** Host revisions a synchronization result reports, by scope. */
export declare function syncRevisions(result: HttpSyncLinkResult | null | undefined): { readonly control?: string; readonly mailbox?: string };
/** Facts this session authored that its host has not yet received or refused; stays > 0 while the host is unreachable. */
export declare function hostPendingDelivery(session: ApplicationSession): number;
/** Observe `hostPendingDelivery(session)` changes. */
export declare function onHostPendingDelivery(session: ApplicationSession, listener: (count: number) => void): () => void;
