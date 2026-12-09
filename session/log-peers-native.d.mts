import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { NativeRtcOptions } from '@chronolog/peer-session/webrtc-native';
import type { LogPeerLinks, NativeLogPeerHandle } from './log-peers.mjs';

/** The page's direct peers for a native session (`owner.rtc` of `openNativePage`), over `connectNativeLogPeer`. */
export declare function openNativeLogPeers(app: LogApplicationSession, options?: {
  native?: NativeRtcOptions;
  configuration?: RTCConfiguration;
  timeoutMs?: number;
}): LogPeerLinks<NativeLogPeerHandle>;
