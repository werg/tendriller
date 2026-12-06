import type { ApplicationSession, FramedPeerConnection } from '@chronolog/peer-session';
import type { PeersClient, PeerRendezvous } from '../contract/peers.mjs';
export { PEER_TRANSPORT_POLICY } from '../contract/transport-policy.mjs';
export interface ApplicationTransportFault {
  readonly stage: 'notifications' | 'invitations' | 'directory' | 'advertise' | 'connect';
  readonly code: string;
  readonly revision: number;
  readonly count: number;
  readonly firstAt: string;
  readonly lastAt: string;
  readonly cause?: string;
  readonly retryInMs?: number;
}
export interface ApplicationParticipationStatus {
  readonly phase: 'connecting' | 'connected' | 'disconnected' | 'closed';
  readonly connectedPeers: readonly string[];
  readonly connectionRevision: number;
  readonly pendingConnections: number;
  readonly error: string | null;
  readonly faults: readonly ApplicationTransportFault[];
  readonly routes: readonly ('direct' | 'relay' | 'unknown')[];
}
/** One authenticated physical link. Counters are the session's measured framing; absent fields are unmeasured. */
export interface ApplicationLinkDiagnostics {
  readonly connectionId?: string;
  readonly peerId: string;
  readonly kind: 'direct' | 'relay' | 'unknown';
  readonly reason?: 'direct_failed' | 'direct_timeout';
  readonly sentReliableBytes?: number;
  readonly receivedReliableBytes?: number;
  readonly sentLiveBytes?: number;
  readonly receivedLiveBytes?: number;
  readonly signalRejections?: Readonly<Record<'total' | 'clockSkew' | 'expired' | 'unauthorized' | 'duplicate' | 'capacity', number>>;
}
export interface ApplicationParticipation {
  readonly status: ApplicationParticipationStatus;
  /** Local scheduler activity only; reading this starts no network requests. */
  readonly pendingWork: {
    readonly network: boolean;
    readonly controlSnapshot: boolean;
    readonly checkpoint: { readonly evaluating: boolean; readonly scheduled: boolean; readonly deferred: boolean;
      readonly writing: boolean; readonly auditScheduled: boolean; readonly auditing: boolean };
  };
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  onStatus(listener: (status: ApplicationParticipationStatus) => void): () => void;
  /** The session's per-link diagnostics, annotated with the route this controller selected.
   * While the controller runs, the owned session's own `diagnostics()` returns the same rows. */
  diagnostics(): Promise<readonly ApplicationLinkDiagnostics[]>;
  reconsiderConnections(): Promise<void>;
  /**
   * With many participants online each device links only its overlay neighbours (at most 8;
   * Chronolog forwards facts across them). Also link these online readers, e.g. a call's members
   * for full-mesh media; at most 12 links in all.
   */
  preferPeers(ids: Iterable<string>): void;
  /** Owner extensions: `participation.pendingWork`, `delivery.pending` and `{ topic: 'delivery', state: { pending } }` pushes. */
  readonly extensions: { call(name: string, args?: unknown[]): Promise<unknown>; subscribe(listener: (message: unknown) => void): () => void };
  resume(): Promise<void>;
  close(): Promise<void>;
}
export interface ApplicationTransportOptions {
  readonly peers: PeersClient;
  readonly openDirectConnection: (options: { role: 'offerer' | 'answerer'; signaling: PeerRendezvous; signal: AbortSignal; configuration: RTCConfiguration; timeoutMs: number }) => Promise<FramedPeerConnection>;
  readonly configuration?: RTCConfiguration;
  readonly directTimeoutMs?: number;
  /** Minimum time between relay-to-direct promotion attempts per peer, triggered only by reconsiderConnections(). Defaults to 30 seconds. */
  readonly upgradeCooldownMs?: number;
  /** Minimum healthy link duration before reconnect retry backoff resets to zero. Defaults to 30 seconds. */
  readonly stableLinkMs?: number;
  /** Called for every host page notification (for example admission requests or key wraps), so an admission controller can refresh promptly. */
  readonly onNotification?: (notification: Readonly<{ type: string; rev?: string; publicOps?: readonly string[]; casNodes?: readonly Readonly<{ hash: string; bytes: string }>[] }>) => void;
  /** Delay before the higher identity dials a peer the lower identity should dial. Defaults to 1500 ms. */
  readonly passiveDialDelayMs?: number;
  readonly onTransport?: (event: Readonly<{ peerId: string; kind: 'direct' | 'relay'; reason?: 'direct_failed' | 'direct_timeout' }>) => void;
  /** A snapshot fetch (`peers.fetchSnapshot()`) a cold boot started beside its genesis bootstrap; used instead of fetching again. */
  readonly snapshotPrefetch?: Promise<{ readonly bytes: Uint8Array } | null> | null;
}
/** One viewer read of a page: adopt the host's state snapshot, then one host round (newer ops, archived segments). */
export declare function readPublicPage(session: ApplicationSession, peers: unknown, options?: { readonly signal?: AbortSignal }): Promise<{ readonly snapshot: boolean; readonly round: unknown }>;
export declare function participateApplication(session: ApplicationSession, options: ApplicationTransportOptions): ApplicationParticipation;
