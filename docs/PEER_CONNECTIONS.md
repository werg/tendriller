# Peer connections

The target design, where peers replicate facts to each other and the log service is one more
peer, is in `docs/design/PEER_TO_PEER.md`. This page describes what exists today.

## Facts and signals go through the page's log service

On a page log, every write is a signed fact that the device stores, folds provisionally and sends
to the page's log service (`/_tendril/log/<method>`). The service timestamps it, and every device
pulls the settled entries after its cursor (`pullAfter`) and reconciles the rest with
content-intrinsic Negentropy. Notices and live signals arrive over the `_tendril/log/signals`
WebSocket, which relays signed signal frames to the members listening on the page
([Live application signals](APPLICATION_SIGNALS.md)). A session needs no other peer to author, read
or catch up, and no device relays facts for another: the log service is the only peer
(`session.status.connectedPeers` is 1 while it is reachable, 0 otherwise). See
[Session bootstrap](SESSION_BOOTSTRAP.md) and [Local-first page loading](LOCAL_FIRST.md).

Facts never travel over a direct link today.

## Direct links: `connectLogPeer`

A page's direct link is Chronolog's `connectLogPeer`: one WebRTC connection between two current
members of the page log, signalled over the log's own signed live signals (topic `rtc`), for media
tracks and custom `app:*` streams. In a browser the page's Worker signs the rendezvous
(`connectWorkerLogPeer`) and the tab that opened it holds the `RTCPeerConnection`
(`createWorkerRtcOpener` and `startTabRtcHost` in `session/browser-rtc.mjs`,
[multi-tab](MULTI_TAB.md)); a native page holds both (`openNativeLogPeers`). The Worker and the
native page keep one link per member with `createLogPeerLinks` (`@tendriller/core/log-peers`), and a
link comes up only when both members ask for it. Tab code sees the links as `attachment.rtc`
(`peers()`, `getPeer`, `onPeer`, `connect(peerKey)`). The call room asks for one to each participant
it sends media to ([WebRTC media, custom streams & calls](WEBRTC_MEDIA.md)). A member without a
link stays on the page's log service, which carries its signals but no media.

A selected `direct` or `relay` state is diagnostic metadata, not evidence that a peer
authenticated or that bytes moved; verify actual transfer.

## The one ICE source: `peers/ice`

`POST /_tendril/peers/ice` (an admitted participant, or an agent with `participants:connect`)
answers `{ iceServers, turnEnabled, mediaQuota }`: Cloudflare's public STUN server, plus short-lived
Cloudflare TURN credentials when the host has TURN keys configured and the page owner's plan has
media allowance left. It never fails for an exhausted quota; it answers STUN only. It is the only
ICE policy the host serves. No page code fetches it yet, so a browser link uses the browser's
default `RTCPeerConnection` configuration until pages pass this answer as `configuration` to
`connectLogPeer`.

The host keeps no other peer service: no discovery directory, invitation listener, SDP rendezvous
socket or WebSocket packet relay, and the page runtime has no `host.peers`.
