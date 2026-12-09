# Peer connections

## Application data goes through the page's log

On a page log, every write is a signed fact that the device stores, folds provisionally and sends
to the page's log service (`/_tendril/log/<method>`). The service sequences and settles it, and
every device pulls the settled entries after its cursor (`pullAfter`) and reconciles the rest with
content-intrinsic Negentropy. Notices and live signals arrive over the `_tendril/log/signals`
WebSocket. A session needs no peer to author, read or catch up, and no device relays facts for
another: the log service is the only peer (`session.status.connectedPeers` is 1 while it is
reachable, 0 otherwise). See [Session bootstrap](SESSION_BOOTSTRAP.md) and
[Local-first page loading](LOCAL_FIRST.md).

A page log has no peer-to-peer replication of facts: no overlay ring of neighbour links, no
device-to-device relay and no relay fallback for application data. Nothing in a page's setup opens
peer links for its data.

## The peer transport primitives

The host keeps its peer transport primitives (`contract/peers.mjs`, `contract/introductions.mjs`):
bounded discovery, invitations, SDP rendezvous and the encrypted WebSocket relay, with the shared
`PEER_TRANSPORT_POLICY` (RTC attempt budget, STUN configuration, relay fallback). Page logs do not
use them.

A page log's direct link is Chronolog's: WebRTC between two current members, signalled over the
log's own signed live signals, for media and custom `app:*` streams, never for facts. In a browser
the page's Worker signs the rendezvous (`connectWorkerLogPeer`) and the tab that opened it holds the
`RTCPeerConnection` (`createWorkerRtcOpener` and `startTabRtcHost` in `session/browser-rtc.mjs`,
[multi-tab](MULTI_TAB.md)); a native page holds both (`openNativeLogPeers`). The Worker and the
native page keep one link per member with `createLogPeerLinks` (`@tendriller/core/log-peers`), and
a link comes up only when both members ask for it. The call room asks for one to each participant it
sends media to ([WebRTC media, custom streams & calls](WEBRTC_MEDIA.md)). A member without a link
stays on the page's log service.

The default STUN endpoint discovers usable addresses and does not relay data. Cloudflare documents
that [its public STUN service is free and unlimited](https://developers.cloudflare.com/realtime/turn/faq/).
The shipping policy configures no paid TURN service. When a direct connection cannot be made, the
attempt falls back to the hosted encrypted WebSocket relay, which carries those bytes and costs host
bandwidth. A raw `direct` or `relay` selection is diagnostic metadata, not evidence that a peer
authenticated; verify actual transfer and relay byte counters as described below.

## Host transport primitives

`host.peers.discover()`, `advertise(advertisement)` and `withdraw(peerId)` use the shared participant discovery facet. An advertisement contains exactly `{peerId,storageId,routes}`. These bounded routing hints exist only while their authenticated discovery
WebSocket is connected. They carry no execution profiles, eligibility claims,
authority proofs, application operations or secrets. Independent retained coverage is verified after connection.

`host.peers.watchDiscovery(peerId, {signal})` opens the receive-only hibernating
`peers/discovery/watch` channel using `tendriller.discovery.v1`. Its bounded
notifications are `{type:"ready"}` and `{type:"changed"}`. `ready` precedes
advertising and is repeated only after a real reconnect; `changed` invalidates
one directory read. The normal `createPeerIntroductions` adapter supplies this
channel as the session discovery port
`notifications({signal}): AsyncIterable<{type:"ready"|"changed"}>`.
Use that adapter rather than constructing another availability loop.

Advertisements contain no TTL and return `{advertisement}`; directory entries
have the same shape. An advertisement requires its existing same-principal
subscription. Closing, replacing or revoking that subscription removes its
availability. Reconnect re-advertises the same retained signing identity; it
does not create a device or change membership. Presence and small connection
attachments survive Durable Object hibernation without heartbeats, pending
HTTP requests or expiry alarms. Routing hints are retained in bounded SQLite
rows and checked against the current sockets on every read. Large routes never
enter the small WebSocket attachment.

`listenInvitations(peerId)` opens a hibernatable host socket without a heartbeat. `invite(peerId,{channel,requesterPeerId})` sends one small `ephemeral/invite` action. Pending requests are bounded, coalesced and acknowledged when consumed. Revoked credentials and cancellation close the listener.

`rendezvous(channel,peerId)` pairs authorized participants over `tendriller.rendezvous.v2`. Its `ready` result assigns offerer or answerer; callers must use that result. Each sends one bounded SDP `description` plus trickled ICE `candidate` frames, and the exchange closes when both sides report `connected`. Pending rendezvous are bounded per page and per account, scaled by the participants online and the account's admitted devices (`PEER_RENDEZVOUS_LIMITS`, [Traffic budgets](OPERATIONS.md#traffic-budgets-and-free-tier-operation)). Binary frames, repeated descriptions, role confusion, foreign session IDs and expired pairs are rejected. `createPeerIntroductions` handles these details for the owned controller; once the authenticated link is open, later media tracks, `app:*` DataChannels, and ICE restarts negotiate in-band via Perfect Negotiation (see [WebRTC media](WEBRTC_MEDIA.md)).

`relay(channel,peerId,{remotePeerId,signal})` opens separate reliable and disposable WebSocket lanes. It returns `{reliable,live,ready,signal,close}`. Attach `frameWebSocketPeerConnection` synchronously, then await its readiness: the facade strips relay admission and receipt controls and forwards binary packets without an application payload queue. The four sockets must match one reciprocal peer pair and session. Disconnect, malformed traffic or cancellation closes the entire pair.

The relay bounds packet size, outstanding bytes/packets, admission per principal and host, and packet rate. Unpredictable recipient receipts release transport credit only after the recipient receives a packet. Reliable traffic has bounded control reserve; live traffic has a separate window negotiated with `liveWindow` (bounded by the public `PEER_RELAY_LIMITS`) and a bounded ordered local queue (1 MiB), so a multi-piece signal is paced by receipts instead of refused piece by piece; it is never retried, and expired signals are still dropped by Chronolog. WebSocket uses TCP, so dispatched live packets can still wait for TCP retransmission; signal expiry remains enforced by Chronolog.

Local credentials are checked on every packet. Full host/account policy has a 30-second admission lifetime. Idle sockets do not renew it or schedule authorization alarms: the next packet or receipt starts one shared policy check before any further forwarding. Its lease starts before the query, and every asynchronous boundary rechecks local credentials, the owner, socket membership and transport deadlines. Other traffic waits in arrival order in a transient queue whose byte/event budgets are derived from both peers’ public reliable and live windows. A five-second timeout, revocation, disconnect or overflow closes the session and discards queued traffic; a late policy result cannot reopen it. The underlying D1 query cannot be cancelled but its late result is ignored.

Pairing and stalled receipt deadlines are 30 seconds and a paired connection lasts at most one hour. These alarms remain even when account authorization is dormant. These are transport lifetimes; the session owns subsequent reconnects. The host does not decrypt, execute or durably store relayed application payloads, and the relay receives no application reader grant. WebSocket attachments contain only bounded transport metadata; an idle relay has no pending application promise or server timer.

The adapter supports invitation routes and already-open rendezvous channels. Raw discovery may also name HTTPS introduction endpoints for another explicitly supplied transport. `bootstrap()` reads host endpoint hints, `setBootstrap(value)` updates them, and an injected initial snapshot requires no HTTP read. Display links have no introduction permission.

## Qualification

The public `@tendriller/engine/testing` fixture supplies authenticated sockets through real workerd upgrades, including `relaySocket(channel,peerId,remotePeerId,lane)`. `hostTraffic` records HTTP requests/body bytes and separate SDP, invitation and relay upgrades/frame bytes. Snapshot it around ordinary application work to distinguish control requests from relayed ciphertext. Direct traffic continues when the host disappears; relayed traffic needs the relay and incurs host bandwidth. Release qualification must exercise the default native/browser starter over real RTC, exchange an authored operation and its materialized read, content and live signals, and measure no relay application payload after connection. Also force RTC failure to verify automatic fallback, cancellation, page-provider loss and shared/elected owner reattachment. Independent native/browser scenarios must report their actual selected transport, relay payload byte deltas and source revisions. Local Workerd/socket tests do not establish real Internet reachability or operating cost.
