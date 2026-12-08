export interface PeerSocket {
  readonly readyState: number;
  binaryType?: string;
  readonly bufferedAmount?: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}
/** Optional HTTPS introductions, never application relay routes or credentials. */
export interface PeerIntroductionEndpoint { readonly url: string }
export interface PeerBootstrap { readonly version: 2; readonly endpoints: readonly PeerIntroductionEndpoint[] }
export declare class PeerConnectionError extends Error { readonly code: string; constructor(code: string, message: string) }
/** Caller must authenticate application peers and grants independently of these transport hints. */
export declare function validatePeerBootstrap(value: unknown): PeerBootstrap;

export interface PeerDescription { readonly type: 'offer' | 'answer'; readonly sdp: string }
export interface PeerIceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
  readonly usernameFragment?: string | null;
}
export type PeerRendezvousMessage =
  | PeerDescription
  | { readonly kind: 'candidate'; readonly candidate: PeerIceCandidate | null }
  | { readonly kind: 'connected' };
export interface PeerRendezvousOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly socket?: (url: string, protocols: readonly string[]) => PeerSocket;
}
export interface PeerRendezvous {
  readonly ready: Promise<Readonly<{ session: string; role: 'offerer' | 'answerer' }>>;
  readonly messages: AsyncIterable<PeerRendezvousMessage>;
  readonly stats: Readonly<{ sentBytes: number; receivedBytes: number; sentDescriptions: number; receivedDescriptions: number; sentCandidates: number; receivedCandidates: number; closed: boolean }>;
  send(message: PeerRendezvousMessage): Promise<void>;
  close(): void;
}
export interface PeersClient {
  recoveryBackup(): Promise<{ readonly enrollment: string | null; readonly accountStorage: boolean; readonly passkeyStorage: boolean; readonly hosted: boolean; readonly passkey: boolean }>;
  recoveryBackup(input:
    | { action:'forget' | 'remove-hosted' | 'open-passkey'; enrollment:string }
    | { action:'save-passkey'; enrollment:string; sealed:string }
    | { action:'save-hosted'; enrollment:string; seed:string }
    | { action:'open-hosted'; enrollment:string; attestation:import('./authority.mjs').AuthorityRecord }
  ): Promise<{readonly saved?:boolean; readonly removed?:boolean; readonly sealed?:string; readonly box?:import('./key-envelope.mjs').KeyEnvelope}>;

  /** Immutable initial-page snapshot; reading it performs no host request. Null for clients without an injected snapshot. */
  readonly initialBootstrap: PeerBootstrap | null;
  /** Explicitly fetch current host configuration. Ordinary peer connection/recovery uses initialBootstrap. */
  bootstrap(): Promise<PeerBootstrap>;
  setBootstrap(hints: PeerBootstrap): Promise<PeerBootstrap>;
  /** Explicit lookup on join/reconnect. No background polling is installed. */
  discover(options?: { readonly signal?: AbortSignal }): Promise<PeerDirectory>;
  /** Socket-bound availability hints. Peer authentication and authority are verified independently. */
  advertise(advertisement: PeerAdvertisement, options?: { readonly signal?: AbortSignal }): Promise<PeerAdvertisementPresence>;
  withdraw(peerId: string, options: { readonly instance: string; readonly signal?: AbortSignal }): Promise<void>;
  /** Receive ready on each watch connection, then directory-change invalidations. No idle polling. */
  watchDiscovery(peerId: string, options: PeerDiscoveryWatchOptions & { readonly instance: string }): PeerDiscoveryWatcher;
  /** Hibernatable connection invitations; no heartbeat or application traffic. */
  listenInvitations(peerId: string, options: PeerInvitationOptions & { readonly instance: string }): PeerInvitationListener;
  /** On-demand late-join/reconnect hint. Peer authentication remains independent. */
  /** Delivers `invitation` to the connection `options.instance` of `peerId` only. */
  invite(peerId: string, invitation: PeerInvitation, options: { readonly instance: string; readonly signal?: AbortSignal }): Promise<void>;
  rendezvous(channel: string, peerId: string, options?: PeerRendezvousOptions): PeerRendezvous;
  /** Two isolated binary lanes through the authenticated opaque relay. */
  relay(channel: string, peerId: string, options: PeerRelayOptions): PeerRelay;
}
export declare const PEER_RENDEZVOUS_PROTOCOL: 'tendriller.rendezvous.v2';
export declare const PEER_RENDEZVOUS_LIMITS: Readonly<{ descriptionBytes: number; candidateBytes: number; maxCandidates: number; messageBytes: number; sessions: number; sessionsPerDevice: number; pageSessions: number; pageSessionsPerParticipant: number; maxPageSessions: number; lifetimeMs: number }>;
export declare function validatePeerDescription(value: unknown): PeerDescription;
export declare function validatePeerIceCandidate(value: unknown): PeerIceCandidate | null;
export declare function createPeerRendezvous(socket: PeerSocket, options?: PeerRendezvousOptions): PeerRendezvous;
export declare function createPeersClient(options: {
  readonly base: string;
  readonly initialBootstrap?: PeerBootstrap;
  readonly request: (path: string, options?: { method?: 'PUT' | 'DELETE' | 'POST'; body?: unknown; signal?: AbortSignal }) => Promise<unknown>;
  readonly protocols?: readonly string[];
  readonly socket?: (url: string, protocols: readonly string[]) => PeerSocket;
}): PeersClient;
import type { PeerAdvertisement, PeerAdvertisementPresence, PeerDirectory } from './discovery.mjs';
export * from './discovery.mjs';
export * from './authority.mjs';
import type { PeerInvitation, PeerInvitationOptions, PeerInvitationListener } from './invitations.mjs';
export * from './invitations.mjs';
import type { PeerRelay, PeerRelayOptions } from './relay.mjs';
export * from './relay.mjs';

export { createPeerIntroductions } from './introductions.mjs';

import type { PeerDiscoveryWatchOptions, PeerDiscoveryWatcher } from './discovery-watch.mjs';
export * from './discovery-watch.mjs';
