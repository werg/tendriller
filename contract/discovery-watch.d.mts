import type { PeerSocket } from './peers.mjs';
/** Terminal provider-neutral failure: consumers must not replace this subscription automatically. */
export declare class PeerDiscoveryWatchError extends Error {
  readonly code: string;
  readonly retryable: false;
  constructor(code: string, message: string);
}
/** `rev` is the host revision vector `<nonce>.<control>.<admissions>.<directory>.<mailbox>`. */
export type PeerDiscoveryNotification = Readonly<{ type: 'ready' | 'changed'; rev?: string }> | PeerAdmittedNotification;
/**
 * Pushed to a waiting device by the control commit that admitted it: the vector plus that
 * commit's public control ops and the public CAS nodes they name (hex). Public facts the device
 * could read through control sync; its session verifies and replays them.
 */
export type PeerAdmittedNotification = Readonly<{
  type: 'admitted';
  rev: string;
  publicOps: readonly string[];
  casNodes: readonly Readonly<{ hash: string; bytes: string }>[];
}>;
export type HostRevisionScope = 'control' | 'admissions' | 'directory' | 'mailbox';
export declare const HOST_REVISION_SCOPES: readonly HostRevisionScope[];
export interface HostRevisionTracker {
  /** Record the scope revision (`<nonce>.<count>`) a host response was read at. */
  observe(scope: HostRevisionScope, revision: unknown): void;
  forget(scope: HostRevisionScope): void;
  /** Scopes among `scopes` that `notification` invalidates (all of them without a vector). */
  stale(notification: PeerDiscoveryNotification | undefined, scopes?: readonly HostRevisionScope[]): HostRevisionScope[];
}
export declare function createHostRevisionTracker(): HostRevisionTracker;
export interface PeerDiscoveryWatchOptions {
  readonly signal?: AbortSignal;
  /** This connection's instance (required by `PeersClient.watchDiscovery`). */
  readonly instance?: string;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
  /** Random source for the 0-25% reconnect jitter (tests: `() => 0`). */
  readonly random?: () => number;
  readonly maxRetryMs?: number;
  /** Optional failure-only authenticated self check; reject with HTTP status on refusal. Never called while healthy. */
  readonly probeAccess?: (options: { readonly signal: AbortSignal }) => Promise<unknown>;
  readonly socket?: (url: string, protocols: readonly string[]) => PeerSocket;
}
export interface PeerDiscoveryWatcher {
  /** Resolves only after the first server ready frame, never just WebSocket open. */
  readonly ready: Promise<void>;
  /** Each reconnection emits ready again; changed frames are coalesced invalidations. */
  readonly notifications: AsyncIterable<PeerDiscoveryNotification>;
  readonly closed: Promise<Readonly<{ code: number; reason: string }>>;
  close(): void;
}
export declare const PEER_DISCOVERY_PROTOCOL: 'tendriller.discovery.v1';
export declare const PEER_DISCOVERY_WATCH_LIMITS: Readonly<{ messageBytes: number; admittedBytes: number; openTimeoutMs: number; retryMs: number; maxRetryMs: number }>;
export declare function validatePeerDiscoveryNotification(value: unknown): PeerDiscoveryNotification;
export declare function validatePeerDiscoveryWatchOptions(options?: PeerDiscoveryWatchOptions): { timeoutMs: number; retryMs: number; maxRetryMs: number };
export declare function createPeerDiscoveryWatcher(openSocket: () => PeerSocket, options?: PeerDiscoveryWatchOptions): PeerDiscoveryWatcher;
