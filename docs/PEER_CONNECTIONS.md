# Owned peer participation

Chronolog owns authenticated connections and bounded reconnect. No participant is selected to order operations. Peers union signed operations and replay them in canonical author-time order. Tendriller supplies bounded discovery, direct connection introductions and an opaque WebSocket relay through one adapter. Applications install one participation controller.

## One shipping transport path

Use the maintained starter and its public participation helpers. Direct WebRTC is
part of normal setup, not an optional optimization to add later. Both native and
browser participants use `participateApplication` and the shared
`PEER_TRANSPORT_POLICY`. That policy owns the RTC attempt budget, STUN configuration
and automatic encrypted WebSocket fallback. Do not copy another direct/relay
selector into an application or replace the direct opener with a throwing stub.

Native owners use:

```js
import { participateNativeApplication } from '@tendriller/core/native-rtc';
const participation = participateNativeApplication(session, {
  peers: host.peers,
  onTransport: ({ peerId, kind }) => showTransport(peerId, kind),
});
```

The standard session package installs its native RTC dependency automatically.
There is no separate native-RTC archive or manual capability-install step.
Browser applications use the supplied `serveBrowserOwner` and
`openBrowserOwner` composition. Each tab owns its RTC/media handles and its
dedicated session Worker. Workers on the same profile share IndexedDB facts, and
each tab networks for itself as its own connection ([multi-tab](MULTI_TAB.md)). Both event and SQL starters use this route. Direct peer links also support in-band W3C Perfect
Negotiation (`kind: 'rtc'`), mid-session RTP audio/video tracks, custom `app:*`
binary DataChannels, and debounced ICE restart—see
[WebRTC media, custom streams & calls](WEBRTC_MEDIA.md).

### Many participants online

Participation does not link every pair. Chronolog forwards each fact a link delivers to the
session's other links, so a write reaches everyone online as long as the links form one connected
graph. Each device links its overlay neighbours (`session/overlay.mjs`): the online readers'
signing identities sorted into a ring, and from each device the ones at ring distances 1 and three
longer, geometrically spaced chords (both directions), at most 8 neighbours whatever the number
online. Up to 9 online every pair links. Every device computes the same neighbours from the same
directory, so for each pair the lower identity dials and the higher one dials only after a passive
wait. Measured: diameter 3 hops at 30 online, 4 at 100, 6 at 256.

Only peers take part. A device's role is one readiness fact (`readiness.role`, `session/readiness.mjs`):
a `viewer` reads a public log without writing it (not a writer, not an administrator); everyone
else is a `peer`. A viewer opens no discovery or invitation socket, advertises nothing, links
nobody and is linked by nobody: it reads from the host alone, through the edge-cached history head
and segments ([history archive](PROTOCOL.md#history-archive), `host-sync.mjs`), on a 5-10 s poll. Every peer judges the others by the same verified control
state, so a viewer never enters anyone's ring. The role follows membership: a viewer made a writer
becomes a peer at once (it opens its sockets, re-reads the directory and dials its neighbours),
and a writer demoted to reader closes them and goes back to reading the history head.

A device keeps at most 12 links (Chronolog's own limit is 16). A full device takes a new link only
for a neighbour, closing a link that is not one. `participation.preferPeers(ids)` adds peers to link
beside the neighbours (a call's members, for full-mesh media).

Dialing is bounded: at most 3 outgoing dials at once, queued one per peer; peer retries and
passive waits are sync-scheduler tasks. A dial the host refuses (a 429 on `peers/invite`, or a
rendezvous or relay socket refused at its upgrade, reported as `rendezvous_refused` /
`relay_refused` because browsers hide the status) holds every queued dial: 1 s doubling to 60 s,
never sooner than `Retry-After`, stretched by a random 0-25% so refused devices return spread out.
A refused rendezvous never falls back to the relay. Per-peer retries back off the same way (to
2 min), and only a neighbour still wanted is dialed again. A relay link upgrades to direct by
itself: the lower identity retries the promotion after 30 s, doubling to 10 min, while the link
stays relayed. An invite answered `peer_unavailable` drops that hint and re-reads the directory
after 15 s (doubling to 2 min), since a peer whose listener only reconnected keeps its advertisement. The discovery and invitation sockets
reconnect with the same jitter.

With several online members able to admit an arriving device, exactly one acts at once: each
ranks the online members by SHA-256 of the arriving key followed by the member key; the first
admits, the one ranked `r` waits `r × 400 ms` (`ADMISSION_STANDBY_MS`) and stands down when the
host no longer lists the request. A member alone online (the agent-only first visit) admits at once.

### What uses server bandwidth

Direct application commands, queries, content, replication and signals travel
between participants. The host supplies login, signed authority, discovery and
bounded SDP introductions; it does not carry direct application payloads.
The default STUN endpoint discovers usable addresses and does not relay data.
Cloudflare documents that [its public STUN service is free and unlimited](https://developers.cloudflare.com/realtime/turn/faq/).
The shipping policy does not configure a paid TURN service.

If UDP, NAT, browser capabilities or network policy prevent a direct connection,
the same attempt closes its RTC/signaling resources and uses the hosted encrypted
WebSocket relay automatically. This fallback carries application bytes and costs
host bandwidth. An owner cancellation never starts a relay. Reconnect and retry
remain owned by Chronolog's one participation controller; a platform opener which
ignores cancellation retains its physical-opening slot until it settles.

`onTransport` reports a raw `direct` or `relay` selection, with a bounded fallback
reason. It is diagnostic metadata, not evidence that a peer authenticated or an
operation was retained or materialized. Do not report P2P solely because signaling or a data channel opened.
Verify actual application transfer and relay byte counters as described below.

### Improving an existing relay

The session's `reconsiderConnections()` accepts an actual network or RTC-provider
change. It tries a direct-only authenticated replacement while the existing relay
continues to serve the application. A blocked or cancelled candidate never opens
another relay and never changes the device identity, signed operation IDs,
author timestamps or authority. Successful authenticated replacements retire the
old link with a bounded drain of in-flight requests.

The maintained browser owner requests reconsideration when an authorized RTC
provider becomes available, the device comes online, its network interface changes
(where supported), or a visible page resumes. Native participation also responds
to discovery reconnection. A native host with its own operating-system network
notifications can call `await participation.reconsiderConnections()` from those
notifications. Applications must not schedule repeated probes.

Concurrent triggers share one attempt batch. Each peer has a minimum 30-second
cooldown between event-triggered attempts; expiration only permits a later event
and schedules no timer. Ordinary directory changes and application commands do
not trigger upgrades. A healthy direct link is never probed. Failed upgrades leave
the currently usable relay selected.

`await participation.diagnostics()` reads current authenticated links and local
counters, without discovery, synchronization, host HTTP or model dispatch. It
returns direct/relay/unknown routing and bounded fallback reasons with reliable
and live application framing byte counts. These exclude SDP, encryption and
WebSocket/UDP overhead and are not a Cloudflare billing estimate. `unknown` means
a custom transport did not describe its route; it must not be reported as P2P.
While the controller runs, the owned session's own `session.diagnostics()` (and so
every owner attachment, including the browser page facade) returns the same
route-annotated rows; closing the controller restores the session's `unknown` kind.
Read diagnostics when displaying the inspector or explicitly refreshing it;
do not turn the inspector into another polling loop.

The underlying `createPeerIntroductions` API remains the host adapter primitive
for transport qualification and specialized environments. The maintained native
and browser entry points above are the application setup path.

## Observe participation

The controller exposes `status` (`connected`, `disconnected` or `closed`, with connected and pending counts and an error), `onStatus`, `signal`, `closed`, `reconsiderConnections()`, `resume()` and `close()`. The session's `connectedPeers` is reported through its own status. The session closes its controller with its other resources.

The controller reads current signed grants and authenticated peer evidence. Advertisements cannot grant any right. Peers exchange signed operations, retention and history-admission evidence and authority bundles. Merging is idempotent, and every receiver re-verifies it. There is no recovery proposal, approval or loss notice. A late earlier operation arrives as an ordinary fact and the application rederives from a coherent snapshot. Connection loss never blocks local authoring or provisional reads.

Ordinary commands, queries, content and live signals use peer connections. The controller consumes required discovery notifications. A healthy idle participant
does not renew advertisements, scan the host directory or synchronize on a timer.
An initial connection or reconnect advertises once; directory changes and actual
application/link changes trigger the relevant work. Chronolog owns bounded
unavailable-peer retries.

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
