import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { LogPeerConnection, PeerMediaController, PeerStreamsController } from '@chronolog/peer-session/webrtc';

export declare const LOG_PEER_TIMEOUT_MS: 30000;

/** One peer's direct link: `direct` once connected, `relay` (with why) when the attempt failed. */
export interface LogPeerLink {
  readonly peerId: string;
  readonly connectionId: string;
  readonly phase: 'connecting' | 'connected' | 'failed';
  readonly kind: 'direct' | 'relay' | 'unknown';
  readonly reason: 'direct_failed' | 'direct_timeout' | null;
}

/** A direct connection held natively: Werift media, `app:*` data channels and the live lane. */
export interface NativeLogPeerHandle {
  readonly peerId: string;
  readonly connectionId: string;
  readonly transportKind: 'direct';
  readonly media: PeerMediaController;
  readonly streams: PeerStreamsController;
  readonly live: LogPeerConnection['live'];
  readonly signal: AbortSignal;
}

export interface LogPeerLinks<Handle = never> {
  /** Ask for a link to `peerId` (the other device asks for one too); resolves once it is up. */
  connect(peerId: string): Promise<void>;
  disconnect(peerId: string): Promise<void>;
  links(): readonly LogPeerLink[];
  onLinks(listener: (links: readonly LogPeerLink[]) => void): () => void;
  peers(): readonly Handle[];
  getPeer(peerId: string): Handle | undefined;
  onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: Handle }) => void): () => void;
  close(): Promise<void>;
}

export declare function directFailureReason(error: unknown): 'direct_failed' | 'direct_timeout';

export declare function createLogPeerLinks<Connection extends { readonly signal: AbortSignal; close(): Promise<void> }, Handle = never>(app: LogApplicationSession, options: {
  open(peerId: string, options: { readonly signal: AbortSignal; readonly timeoutMs: number }): Promise<Connection>;
  handle?: ((link: { readonly peerId: string; readonly connectionId: string; readonly connection: Connection }) => Handle) | null;
  timeoutMs?: number;
}): LogPeerLinks<Handle>;

/** `rtc.connect` / `rtc.links` owner extensions, served by a page Worker to its tab. */
export declare function logPeerExtensions(links: LogPeerLinks<unknown>): {
  methods: Record<string, (...args: never[]) => unknown>;
  access: Record<string, 'read'>;
  subscribe(emit: (notice: { readonly topic: 'rtc'; readonly links: readonly LogPeerLink[] }) => void): () => void;
};
