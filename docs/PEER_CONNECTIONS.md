# Peer connections

Every page runs on Chronolog's peer fabric: its members' devices link to each other directly and
exchange facts, live signals and presence over those links, and the page's log service is one more
peer that timestamps facts and serves whoever no link reaches. `docs/design/PEER_TO_PEER.md` has the
design.

## The page mesh

`openLogPage` (`@tendriller/core/log-page`, used by the page Worker, `openNativePage` and every agent)
opens the page's `LogApplicationSession` with `peers` on: the mesh is on for every page, and only a
session over [the relay](RELAY.md) turns it off. A device dials its neighbours (the online members its presence lists), the
members that share a signal group with it (a shared window, a call) and any member it asks for, over
one WebRTC connection per pair, signalled through the log's own signed live signals (topic `rtc`).

Over a link the two devices:

- push each other the facts they author and receive, so a write reaches a linked member even while
  its pull from the log service is slow or failing (the service still timestamps every fact and
  stays the durable record and the catch-up path);
- route live signals of the topics both joined, and presence frames
  ([Live application signals](APPLICATION_SIGNALS.md));
- carry media tracks and `app:*` streams for an application that asks for a link
  ([WebRTC media, custom streams & calls](WEBRTC_MEDIA.md)).

`app.peers.list()` names each link with why it exists (`neighbour`, `group:<topic>`, `requested`,
`accepted`) and its fact counters; the transport inspector shows it
([Transport diagnostics](TRANSPORT_DIAGNOSTICS.md)). A device that has no link to anyone still
authors, reads and catches up through the log service alone.

In a browser the page's Worker holds the session and signs the rendezvous, and the tab holds the
`RTCPeerConnection`s (`createWorkerRtcEndpoint` and `tabLogPeers` in `session/browser-rtc.ts`,
[multi-tab](MULTI_TAB.md)); a native page holds both (`nativePeerHandles` in
`@tendriller/core/log-peers`, Werift). Tabs of one browser profile are one device: they share its
key, so they never link to each other. Each tab still runs its own session (`session.signals.session`)
with its own links: another member links every tab on its own (one `peers.list()` entry and one handle
per session, `peerSession`), and presence shows the device once (`presence.entries()`) with each
session apart (`presence.members()`).

## Asking for a link: `attachment.rtc`

Tab code sees the page's links as `attachment.rtc` (`owner.rtc` natively):

- `peers()`, `getPeer(peerKey, peerSession?)`, `onPeer(listener)`: the open links (one per linked
  session of a device, each with `peerSession`), with their `media` and `streams`; without a session,
  `getPeer` returns the device's first listed link;
- `connect(peerKey, peerSession?)`: hold a link to a member, or to that session of it (resolves once
  it is open; rejects when it could not be made even through TURN, or `LOG_PEERS_DISABLED` without a
  mesh) and `release(peerKey, peerSession?)` to let it go;
- `ice()`, `onIce(listener)`, `iceConfiguration()`: the page's ICE policy status
  (`{ turn, sfuAvailable, expiresAtMs, mediaQuota, error }`) and its current `RTCConfiguration`.

The call room holds a link to each participant it exchanges media with
([WebRTC media](WEBRTC_MEDIA.md)): to the session whose presence is in the call (`callParticipants`
over `presence.members()` names it), never to another tab of the participant's device. A selected `direct` or `relay` candidate is diagnostic metadata,
not evidence that a peer authenticated or that bytes moved; verify actual transfer.

## The one ICE policy: `peers/ice`

`POST /_tendril/peers/ice` (an admitted participant, or an agent with `participants:connect`)
answers `{ iceServers, turnEnabled, turnUnavailable, expiresAtMs, sfuAvailable, mediaQuota }`: Cloudflare's public
STUN server, plus short-lived Cloudflare TURN credentials when the host has TURN keys configured and
the page owner's plan has media allowance left; `expiresAtMs` is when the credentials lapse (a
STUN-only answer stands ten minutes); `sfuAvailable` says whether the deployment has Cloudflare
Realtime SFU credentials (`CF_REALTIME_*`) and the owner's plan allows it. An exhausted quota is
never an error: the answer is STUN only, and `turnUnavailable: { reason, message }` says why
(`media_quota_exhausted`, `turn_unmetered`, `claim_required`, `turn_unconfigured`,
`turn_upstream_error`). TURN relay is charged to the page owner from Cloudflare's TURN analytics;
see [How media is metered](PRICING.md#how-media-is-metered).

`createIcePolicy` (`session/ice-policy.ts`) is the page session's only ICE source: Chronolog's mesh
calls its `ice()` before every dial, so links, the call room's media and the SFU connection all use
it. It caches the answer until five minutes before it lapses; when the host cannot be asked, dials
get the last answer's STUN servers without TURN, `status().error` says why, and the host is asked
again after 15 seconds.

The host keeps no other peer service: no discovery directory, invitation listener, SDP rendezvous
socket or packet relay. The SFU control plane (`/_tendril/peers/sfu/*`) serves calls only, when
`sfuAvailable`.
