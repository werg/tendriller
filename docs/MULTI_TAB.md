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
host sockets (the host keeps one discovery and one invitation listener per device identity, and a
new one replaces the old). With no role there is nothing to hand over, so no tab can get stuck
waiting.

## Siblings share the store

All tabs of a profile share the device signing key and the device store (`storageId`). Facts one
tab stores reach the others through `tendriller:sync:<profileId>` BroadcastChannel store sync, and
each tab sends them to the log service with its own sync, so a tab's reads and durable writes
never depend on another tab. Detaching a tab closes only its own session; the others keep running.

## Identity: one device key, one instance per tab

Direct links (see [WebRTC media](WEBRTC_MEDIA.md)) are hosted per tab: the tab's Worker signs the
rendezvous and the tab holds the `RTCPeerConnection`, its tracks and its data channels
(`startTabRtcHost`), so a tab that closes takes only its own links with it. A link is keyed by the
member's device key, and two tabs of one profile share that key, so another member holds at most one
link to that device at a time: a call is meant to run in one tab of a profile. The per-tab network address below applies to the host's peer primitives (discovery,
invitations, relay), which page logs do not use.

Each tab draws a random **instance** id at start (`crypto.randomUUID()`, never persisted). A
tab's place on the host's peer network is its **address**, `identity` plus `instance`:

- The discovery watch and the invitation listener open with `?peerId=<identity>&instance=<id>`.
  The host replaces a listener only for the same address. Another tab of the same device is an
  ordinary second listener, never a conflict.
- An advertisement carries its instance (`{ peerId, instance, storageId, routes }`) and its
  invitation route names it (`{ kind: 'invitation', peerId, instance }`). An invitation names the
  requester's instance (`{ channel, requesterPeerId, requesterInstance }`) and is delivered to the
  one listener at the recipient's address.
- Chronolog keys peer links by connection, not by identity, so two links that
  authenticate the same device key (two tabs of one remote device) are two ordinary links.

## Host capacity

Leases are counted per budget (account), with an allowance of `perBudget + perDevice ×
admitted devices`. The per-device allowance of every per-tab resource (sync link, presence,
invitation listener) is `CONNECTIONS_PER_DEVICE` (8, `contract/discovery.mjs`) times its one-tab value, so several tabs of one
device do not exhaust or evict each other. A device that opens more tabs than that has its extra
tabs refused (`peer_directory_full` / `peer_listener_full` / 429). Those tabs keep retrying with
backoff, and their host sync still runs within the sync allowance. A device that opens hundreds
of tabs holds at most its allowance. The per-device relay (16) and rendezvous (8) allowances are
doubled for tabs dialing at once; the page pools for both already grow with presences, which
count per tab.

## Tests

- Browser owner (unit, `collaboration/test/tab-lock.test.mjs`): two tabs of one profile each open
  their own session, and detaching one leaves the other's running.
- Host (`server/test/discovery.public.test.ts`, `server/test/peer-invitations.public.test.ts`, `server/test/participant-fairness.public.test.ts`): two tabs
  of one device hold two presences and two listeners without replacing each other. An invitation
  reaches only the addressed instance. The per-device allowance refuses a connection past the
  allowance.
- Chaos: `browser.tabChurn` opens and closes several tabs of one profile, hidden and visible,
  and every open tab must stay connected and converged.
