// Direct WebRTC links of a native page (the agent program's `owner.rtc`), kept apart from
// `log-peers.mjs` so browser bundles of that module never reach Werift. Werift loads on the first
// link, so an agent that never opens one does not load it.
import { createLogPeerLinks } from './log-peers.mjs';

/**
 * The page's direct peers for a native session (the agent program's `owner.rtc`): links open in
 * this process over `connectNativeLogPeer`, so the signing key stays with the session. A peer
 * handle carries `media` (Werift tracks), `streams` (`app:*` data channels) and `live`.
 */
export function openNativeLogPeers(app, { native, configuration, timeoutMs } = {}) {
  let loading = null;
  const connectNative = () => loading ??= import('@chronolog/peer-session/webrtc-native').then(module => module.connectNativeLogPeer);
  return createLogPeerLinks(app, {
    ...(timeoutMs ? { timeoutMs } : {}),
    open: async (peer, { signal, timeoutMs: limit }) => (await connectNative())(app, {
      peer, signal, timeoutMs: limit, ...(native ? { native } : {}), ...(configuration ? { configuration } : {}),
    }),
    handle: link => Object.freeze({
      peerId: link.peerId,
      connectionId: link.connectionId,
      transportKind: 'direct',
      media: link.connection.session.media,
      streams: link.connection.session.streams,
      live: link.connection.live,
      signal: link.connection.signal,
    }),
  });
}
