# Multi-tab: every tab networks for itself

Every tab of a page runs its own owner Worker, its own Chronolog session over the profile's
shared device store, and its own participation: host sync, discovery presence, the invitation
listener and peer links. There is no network leader, no follower state, no stealable network
role and no relay of host notifications between tabs. A tab that is open is connected; closing,
hiding or freezing any other tab changes nothing for it.

## Why

The leader design had every failure mode a role handover can have. A follower is paused
(`PARTICIPATION_PAUSED`) and depends on another tab to resume it, and on the leader to relay what
the host told it. The chaos runs hit both: a hidden follower never took a free lock after its
sibling left (so no tab of the profile networked, until a reload), and two tabs of one device
that networked at once during a handover evicted each other's host sockets (the host kept one
discovery and one invitation listener per device identity, and a new one replaced the old). With
no role there is nothing to hand over, so there is no paused state to get stuck in.

## Identity: one device key, one instance per tab

Peer links between page sessions are not on the page log yet; the per-tab network address below
applies to the host's peer primitives (discovery, invitations, relay), which page data does not use.

All tabs of a profile share the device signing key and store (`storageId`), as before. Each
participation controller draws a random **instance** id at start (`crypto.randomUUID()`, never
persisted). A tab's place on the network is its **address**, `identity` plus `instance`:

- The discovery watch and the invitation listener open with `?peerId=<identity>&instance=<id>`.
  The host replaces a listener only for the same address. Another tab of the same device is an
  ordinary second listener, never a conflict.
- An advertisement carries its instance (`{ peerId, instance, storageId, routes }`) and its
  invitation route names it (`{ kind: 'invitation', peerId, instance }`). An invitation names the
  requester's instance (`{ channel, requesterPeerId, requesterInstance }`) and is delivered to the
  one listener at the recipient's address.
- Chronolog already keys peer links by connection, not by identity, so two links that
  authenticate the same device key (two tabs of one remote device) are two ordinary links.

## Peers: an overlay over addresses; siblings link through the store

The overlay ring (`session/overlay.mjs`) is built over addresses, ordered by instance (random), so
one device's tabs are spread around the ring. A tab dials the addresses it wants, never an address
of its own identity. Its sibling tabs are already linked through the shared store: facts one tab
stores reach the others through `BroadcastChannel` store sync, and from there go to their own
links and host sync. The degree bound holds per tab (at most `OVERLAY_LIMITS.links`), so N tabs
across M devices cost O(N·M) links in total, not O((N·M)²). Directory reads list at most
`PEER_DIRECTORY_LIMITS.peers` presences.

Host sync runs in every tab, so a tab's reads and durable writes never depend on a peer link or
on another tab. Peer links add host-independent fan-out and calls (`preferPeers` maps a call
member's identity to its addresses).

Presence for admission ranking (`onlinePeersOf`) stays a set of identities, so a device with
three tabs open counts once.

## Host capacity

Leases are still counted per budget (account), with an allowance of `perBudget + perDevice ×
admitted devices`. The per-device allowance of every per-tab resource (sync link, presence,
invitation listener) is `CONNECTIONS_PER_DEVICE` (8, `contract/discovery.mjs`) times its one-tab value, so several tabs of one
device do not exhaust or evict each other. A device that opens more tabs than that has its extra
tabs refused (`peer_directory_full` / `peer_listener_full` / 429). Those tabs keep retrying with
backoff, and their host sync still runs within the sync allowance. A device that opens hundreds
of tabs holds at most its allowance. The per-device relay (16) and rendezvous (8) allowances are
doubled for tabs dialing at once; the page pools for both already grow with presences, which
count per tab, and the overlay bounds dials and links per tab.

## Duties: once per device

Device-level duties that write to the log (auto-admitting a pending device, org departures and
attestation refreshes; `session/admission.mjs`, `asDeviceDuty`) run
under a Web Lock named for the device and log (`tendriller:duty:<storageId>:<logId>`). The tab
that holds the lock refreshes the shared store before it decides, so a sibling's admission is
seen and is not repeated. Duties that only read (admission notices, the pending list) run in
every tab.

## What is gone

- Chronolog `coordinateNetworkLeader`, the `network-role` owner message and
  `WorkerOwned.setNetworkActive`.
- Tendriller participation's `setActive` / `active` / `networkActive`, the host-notification
  `BroadcastChannel` relay, the page worker's `setNetworkActive`, and the history tracker's
  handoff case (a round closed because another tab took the role).

## Tests

- Participation (unit): two controllers sharing one identity open two listeners each, and both
  link a third device. Closing either tab leaves the other linked.
- Host (unit): two tabs of one device hold two presences and two listeners without replacing
  each other. An invitation reaches only the addressed instance. The per-device allowance
  refuses a connection past the allowance.
- Admission: two tabs of one administrator admit a pending device once.
- Chaos: `browser.tabChurn` opens and closes several tabs of one profile, hidden and visible,
  and every open tab must stay connected and converged.
