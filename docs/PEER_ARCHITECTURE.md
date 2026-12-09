# Application and host participation

The application has one owned Chronolog session API. Browser Workers, native agents and the page's log service exchange signed facts through transports with explicit roles and interests. Being a server, browser or native agent does not select a different application implementation.

## Normal work

Application state is an authored set of signed facts. Each participant signs, durably stores and locally folds its own writes without waiting for any other participant. The page's log service sequences and settles them, and every device folds the settled facts in the same settled order. Live signals go through the log service (`session.signals`, over `_tendril/log/signals`). Media and custom `app:*` streams go over direct WebRTC links between two members, never facts; direct traffic bypasses the host.

The browser owns durable execution and replication in a Worker. A native agent owns a native session. Both use the same operation/query/status surface and a signing device identity. Tendriller's browser adapter supplies that session to the page. It installs once and has no failover backend.

## Light host role

Facts reach the host on one path: the page's log service (`/_tendril/log/<method>`, Chronolog's `LogService` behind `server/src/log-service.ts`). A session writes with `submitEntries`, reads with `pullAfter`, reconciles unsequenced entries with Negentropy, moves content with `putContent`/`getContent`, and keeps one watch open on `_tendril/log/signals` for pushed notices. The service sequences and settles every write and holds the signed facts; it does not fold application state. Besides that path the host serves release files and the settled release, bounded discovery and connection invitations. The log service relays live signals from a bounded in-memory ring and never stores them. Opt-in hosted MCP and central access are the host-trusted participants: the keys of a hosted grant are generated and sealed by the host, and the central-access keyring is held by the host, so neither is blind.

The host stores the log's signed facts and immutable code. Its separate relay transport forwards bounded opaque ciphertext without retaining application payloads or acquiring a reader grant. The log's genesis and authority facts carry its membership chain, so the creator is not a special bootstrap dependency once any other member is admitted. Code publication is a signed `release` fact on the log, independent of application commands.

## Availability

A resident page means the log and its code remain hosted. It does not require a permanent native process or an always-on peer. An initialized browser or native device stores and materializes writes locally with the host, peers and agents all unreachable. A fresh browser joins on the host's sign-in attestation and still needs its keys from an online member holding them, or from a passkey, Home, invite or central-access keyring. Discovery records are expiring hints. Verify peers and facts through Chronolog.

A hibernatable invitation listener receives only small on-demand connection requests without a heartbeat. Bounded trickle-ICE rendezvous (`tendriller.rendezvous.v2`) exchanges SDP descriptions and candidates, then closes on `connected`; subsequent media tracks, `app:*` binary DataChannels, and ICE restarts negotiate in-band over the authenticated WebRTC link via W3C Perfect Negotiation. A page log's direct links use neither this rendezvous nor the relay. Both members ask for the link, and Chronolog signals it over the log's own signed live signals: in a browser the page's Worker signs and the tab holds the `RTCPeerConnection`, and a native agent does both in its owner process (see [WebRTC media](WEBRTC_MEDIA.md)). When the link does not come up, that member's data keeps syncing through the log service and its media is reported unavailable (Relay, no video). The host's relay pairs reliable and disposable lanes independently for the host's peer primitives. Host transport receipts bound relay egress, and an alarm revalidates account admission at most every 30 seconds. The session owns reconnect for both transports.

If the host disappears, open direct links and local work continue; a new link needs the log service's signals for its rendezvous. With no peer reachable, a session retains its signed writes and delivers them on reconnect. Union is idempotent, so a late earlier write revises provisional outcomes and nothing is merged from an old branch. A write is `finalized()` once the log service settles it, and authoring and provisional reads never wait for that.

## Evidence

Core Worker tests exercise actual account authorization, policy rejection, signed authority and code storage, and restart. Runtime tests cover quiet construction, explicit bindings, sensor cancellation and immutable offline code. Contrib's independent qualification combines packed Chronolog sessions, actual RTC and the public workerd fixture. Distinguish those boundaries from deployment, Internet routing, physical devices and measured operating cost. This documentation edit adds no new qualification result.
