import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { LogPeerConnection, PeerMediaController, PeerStreamsController } from '@chronolog/peer-session/webrtc';
import type { IcePolicy, IcePolicyStatus } from './ice-policy.mjs';

export { createIcePolicy, pageIceFetch, parseIceAnswer, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS } from './ice-policy.mjs';
export type { IcePolicy, IcePolicyStatus, IceAnswer } from './ice-policy.mjs';

/** Links held beside the mesh's neighbourhood until released (each hold counts); `session`: that session of `peer` only. */
export interface PeerHolds {
  hold(peer: string, session?: string | null): Promise<void>;
  release(peer: string, session?: string | null): void;
  held(): readonly { readonly peer: string; readonly session: string | null }[];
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
  /** The session of `peerId` this link goes to (a device's tabs and processes are linked each on its own). */
  readonly peerSession: string;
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
  /** The link to `peerSession` of `peerId`; without a session, the one of its sessions linked first. */
  getPeer(peerId: string, peerSession?: string | null): NativeLogPeerHandle | undefined;
  onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: NativeLogPeerHandle }) => void): () => void;
  connect(peerId: string, peerSession?: string | null): Promise<void>;
  release(peerId: string, peerSession?: string | null): void;
  ice(): Promise<IcePolicyStatus | null>;
  iceConfiguration(): Promise<RTCConfiguration>;
  onIce(listener: (status: IcePolicyStatus) => void): () => void;
  close(): void;
}
export declare function nativePeerHandles(app: LogApplicationSession, options?: { ice?: IcePolicy }): NativePeerHandles;
