# Multi-tab: every tab syncs for itself

Every tab of a page runs its own dedicated owner Worker: its own Chronolog session over the
profile's shared device store, syncing with the page's log service itself. There is no network
leader, no follower state, no stealable network role and no relay of host notifications between
tabs. A tab that is open is connected; closing, hiding or freezing any other tab changes nothing
for it.

## Why

A network leader with followers has every failure mode a role handover can have: a follower waits
for another tab to resume it and for the leader to relay what the host told it. A hidden
follower never takes a free lock after its sibling leaves (so no tab of the profile networks until
a reload), and two tabs of one device that network at once during a handover evict each other's
host sockets. With no role there is nothing to hand over, so no tab can get stuck
waiting.

## Siblings share the store

All tabs of a profile share the device signing key and the device store (`storageId`). Facts one
tab stores reach the others through `tendriller:sync:<profileId>` BroadcastChannel store sync, and
each tab sends them to the log service with its own sync, so a tab's reads and durable writes
never depend on another tab. Detaching a tab closes only its own session; the others keep running.

## Identity: one device key

Direct links (see [WebRTC media](WEBRTC_MEDIA.md)) are hosted per tab: the tab's Worker signs the
rendezvous and the tab holds the `RTCPeerConnection`, its tracks and its data channels
(`startTabRtcHost`), so a tab that closes takes only its own links with it. A link is keyed by the
member's device key, and two tabs of one profile share that key, so another member holds at most one
link to that device at a time: a call is meant to run in one tab of a profile. Chronolog keys
peer links by connection, not by identity, so two links that authenticate the same device key
(two tabs of one remote device) are two ordinary links.

## Tests

- Browser owner (unit, `collaboration/test/tab-lock.test.mjs`): two tabs of one profile each open
  their own session, and detaching one leaves the other's running.
- Chaos: `browser.tabChurn` opens and closes several tabs of one profile, hidden and visible,
  and every open tab must stay connected and converged.
