import type { ApplicationSession, HttpSyncLinkResult } from '@chronolog/peer-session';
import type { PeersClient } from '../contract/peers.mjs';

export interface HostSyncHandle {
  readonly last: HttpSyncLinkResult | null;
  readonly signal: AbortSignal;
  /** CAS hashes the host refused on this link, with its reason (`quota`, `size`, `unreferenced`, ...). */
  readonly refusedCas: ReadonlyMap<string, string>;
  /**
   * Join a running synchronization or start one over both sync-v3 scopes; a viewer's is a read
   * of the history head instead (`{ critical: true }`: a control pass beside a running round).
   */
  synchronize(options?: { readonly critical?: boolean }): Promise<HttpSyncLinkResult>;
  /**
   * Envelope digests an adopted snapshot covers (its header's `envelopes.ids`). Until the session
   * holds them, rounds fetch only the envelopes the snapshot does not cover; one background
   * reconcile then fetches the covered ones when the snapshot's verifying replay needs them.
   */
  coverMailbox(ids: Iterable<string>): void;
  /**
   * Public operation IDs an adopted public snapshot covers (its header's `ops.ids`). Until the
   * session holds them, control rounds fetch only the ops the snapshot does not cover.
   */
  coverControl(ids: Iterable<string>): void;
  /** Coverage state per scope (`none`, `covered`, `backfilling`, `held`); diagnostics and tests. */
  readonly coverage: 'none' | 'covered' | 'backfilling' | 'held';
  readonly controlCoverage: 'none' | 'covered' | 'backfilling' | 'held';
  /**
   * Covered facts are fetched only for a provisional snapshot's verifying replay; a trusted one
   * keeps them on the host. `audit()` fetches them, then runs `session.auditSnapshot()`.
   */
  audit(): Promise<'confirmed' | 'rejected' | 'incomplete' | 'none'>;
  /** Close the shared link when the last holder releases it. */
  release(): void;
}

/** This session's one sync-v3 link to its host (`mode: 'always'`), shared by every holder. */
export declare function acquireHostSync(
  session: ApplicationSession,
  /** A viewer (`readiness.role`) reads through `fetchHistoryHead` / `fetchHistorySegment` when the client has them; every public-log session fetches archived history segments with them. */
  peers: Pick<PeersClient, 'syncEndpoint' | 'fetchHistoryHead' | 'fetchHistorySegment'>,
  options?: { readonly holdMailbox?: () => boolean },
): HostSyncHandle;
/** One synchronization through the session's shared link (opened just for it when nothing holds one). */
export declare function synchronizeHost(session: ApplicationSession, peers: Pick<PeersClient, 'syncEndpoint' | 'fetchHistoryHead' | 'fetchHistorySegment'>, options?: { readonly critical?: boolean }): Promise<HttpSyncLinkResult>;
/** Host revisions a synchronization result reports, by scope. */
export declare function syncRevisions(result: HttpSyncLinkResult | null | undefined): { readonly control?: string; readonly mailbox?: string };
/** Facts this session authored that its host has not yet received or refused; stays > 0 while the host is unreachable. */
export declare function hostPendingDelivery(session: ApplicationSession): number;
/** Observe `hostPendingDelivery(session)` changes. */
export declare function onHostPendingDelivery(session: ApplicationSession, listener: (count: number) => void): () => void;
/** One scope of a completed host round. */
export interface HostRoundScope {
  /** The final root fingerprints matched: this device held everything the host held for the scope. */
  readonly converged: boolean;
  readonly pulled: number;
}
/** A host round run through `synchronize()` (completed or failed). */
export interface HostRound {
  /** 1-based, increasing per session in start order. */
  readonly seq: number;
  readonly ok: boolean;
  readonly control: HostRoundScope | null;
  /** Null when the round ran no mailbox scope (public log, or not a reader yet). */
  readonly mailbox: HostRoundScope | null;
  /** The mailbox scope was deferred (`holdMailbox`) during the round, so it proves nothing. */
  readonly mailboxHeld: boolean;
  /**
   * `hostRequestsSent` index of each scope's last request in the round (null when it sent none):
   * a converged scope describes the host as of that request.
   */
  readonly requests: { readonly control: number | null; readonly mailbox: number | null };
  readonly error: string | null;
}
/** Host rounds started for `session` so far. */
export declare function hostRoundsStarted(session: ApplicationSession): number;
/** Sync requests sent to the host for `session` so far (the index space of `HostRound.requests`). */
export declare function hostRequestsSent(session: ApplicationSession): number;
/** The last completed or failed host round of `session`, or null. */
export declare function lastHostRound(session: ApplicationSession): HostRound | null;
/** Observe completed and failed host rounds. */
export declare function onHostRound(session: ApplicationSession, listener: (round: HostRound) => void): () => void;
/** Mailbox envelopes fetched (still ciphertext) while waiting for admission; merged after the snapshot is adopted. */
export interface PrefetchedMailbox {
  readonly envelopes: number;
  merge(session: ApplicationSession): Promise<void>;
}
/**
 * Reconcile the mailbox as if holding `covered` (a prefetched snapshot's envelope ids) and buffer
 * what the host sends instead of merging it. The host serves it to readers and the owner account
 * only; anyone else's request is refused.
 */
export declare function prefetchMailbox(peers: Pick<PeersClient, 'syncEndpoint'>, options?: { readonly covered?: readonly string[]; readonly signal?: AbortSignal }): Promise<PrefetchedMailbox | null>;
