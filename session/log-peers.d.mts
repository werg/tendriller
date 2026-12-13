import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { LogPeerConnection, PeerMediaController, PeerStreamsController } from '@chronolog/peer-session/webrtc';
import type { IcePolicy, IcePolicyStatus } from './ice-policy.mjs';

export { createIcePolicy, pageIceFetch, parseIceAnswer, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS } from './ice-policy.mjs';
export type { IcePolicy, IcePolicyStatus, IceAnswer } from './ice-policy.mjs';

/** Links held beside the mesh's neighbourhood until released (each hold counts). */
export interface PeerHolds {
  hold(peer: string): Promise<void>;
  release(peer: string): void;
  held(): readonly string[];
  close(): void;
}
export declare function peerHolds(app: LogApplicationSession): PeerHolds;

/** `peers.connect` / `peers.release` / `peers.ice` / `peers.iceConfiguration` owner extensions. */
export declare function logPeerExtensions(app: LogApplicationSession, options: { ice: IcePolicy }): {
  methods: Record<string, (...args: never[]) => unknown>;
  access: Record<string, 'read'>;
  subscribe(emit: (notice: { readonly topic: 'peers.ice'; readonly status: IcePolicyStatus }) => void): () => void;
  close(): void;
};

/** A link held natively: Werift media, `app:*` data channels and the live lane. */
export interface NativeLogPeerHandle {
  readonly peerId: string;
  readonly connectionId: string;
  readonly transportKind: 'direct';
  readonly media: PeerMediaController;
  readonly streams: PeerStreamsController;
  readonly live: LogPeerConnection['live'];
  readonly signal: AbortSignal;
}

/** The page's direct peers for a native session (`owner.rtc` of `openNativePage`). */
export interface NativePeerHandles {
  peers(): readonly NativeLogPeerHandle[];
  getPeer(peerId: string): NativeLogPeerHandle | undefined;
  onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: NativeLogPeerHandle }) => void): () => void;
  connect(peerId: string): Promise<void>;
  release(peerId: string): void;
  ice(): Promise<IcePolicyStatus | null>;
  iceConfiguration(): Promise<RTCConfiguration>;
  onIce(listener: (status: IcePolicyStatus) => void): () => void;
  close(): void;
}
export declare function nativePeerHandles(app: LogApplicationSession, options?: { ice?: IcePolicy }): NativePeerHandles;
