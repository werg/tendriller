import type { ApplicationSession } from '@chronolog/peer-session';
import type { PeersClient } from '../contract/peers.mjs';
import type { HostRound } from './host-sync.mjs';

/** Initial catch-up state of a page session, forwarded to the tab as `session.status.history`. */
export type HistoryState = 'awaiting-admission' | 'catching-up' | 'current' | 'unknown';
export declare const HISTORY_STATES: readonly HistoryState[];
export interface HistoryInputs {
  readonly admissionPhase?: string | null;
  readonly keysReady?: boolean;
  /** Latest host round with requests after admission and key arrival: converged (`current`) or not (`behind`). */
  readonly verdict?: 'current' | 'behind' | null;
  /** Outcome of the latest host round of any kind; null before one completed. */
  readonly hostReachable?: boolean | null;
  readonly connectedPeers?: number;
}
/** Pure derivation of `history` from the admission phase and host-sync convergence. */
export declare function deriveHistory(inputs?: HistoryInputs): HistoryState;
/**
 * Whether a completed host round proves this device held everything the host held.
 * `after`: only scopes whose last request in the round has a larger `hostRequestsSent` index count. */
export declare function roundConverged(round: HostRound | null | undefined, options: { readonly mailboxRequired: boolean; readonly after?: number }): boolean;
export interface HistoryTracker {
  readonly value: HistoryState;
  subscribe(listener: (value: HistoryState) => void): () => void;
  close(): void;
}
/** Track `history` for an owner-side session; requests a host round when the device becomes ready. */
export declare function trackHistory(session: ApplicationSession, options?: {
  readonly admission?: { readonly state?: { readonly phase?: string } | null; subscribe?(listener: (state: unknown) => void): () => void } | null;
  readonly peers?: Pick<PeersClient, 'syncEndpoint'> | null;
  readonly synchronize?: (() => Promise<unknown>) | null;
  readonly minRetryMs?: number;
  readonly maxRetryMs?: number;
}): HistoryTracker;
