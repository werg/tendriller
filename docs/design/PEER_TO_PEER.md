# Peer-to-peer pages

Status, 2026-12-13: the fabric and Tendriller pages on it have landed (chronolog `771ba027`,
tendriller `pages-on-fabric`). Root by consensus, packages and the Chronolog OS items below remain
plans.

Landed in Tendriller:

- Every page meshes: facts, signals and presence go over links among members, and the log service
  is one more peer (`docs/PEER_CONNECTIONS.md`).
- One ICE policy (`session/ice-policy.mjs` over `peers/ice`) for every link, call media and the SFU.
- One presence (`session.presence`, sections who/activity/call/agent) for the desktop people list,
  window viewers, call participants and agent cards.
- Shared windows are signal groups (`helpers/window-group.mjs`); drafts, cursors, previews and the
  Freedoom co-op inputs (leaderless rollback) run on group signals. The kit's host-candidate-only WebRTC stack is gone.
- Calls start as a mesh over held links and move to the SFU past six video senders or after a
  failed direct link, when the host has one; otherwise later joiners send audio only.

Not yet verified: two browsers on different networks through TURN (the acceptance test below);
the end-to-end tests run both browsers on one machine.

Before this work every fact and every signal went through the page's log service, the only direct
links carried call media, and live previews and Freedoom co-op used a second WebRTC stack that
refused everything but host candidates. This document is the target and the removal list.

## Principles

1. Peers replicate facts to each other. The log service is one more peer: it stores and relays
   for members who have no link (and, on a page with host finality, signs anchor statements). It never has to be in the path between two members
   who can reach each other.
2. One mechanism per job: one link, one fact protocol, one signal protocol, one presence, one ICE
   policy, one registry, one approval mechanism.
3. Topic groups are local in the topic tree. Only the members subscribed to a topic (for example,
   the members who have a window open) exchange its high-rate traffic, over links among themselves.
   Local never means local network.
4. Everything signed end to end. A relay, the service included, can drop or delay, never forge.
5. No pretend features. The UI states what happened.

## The peer fabric (chronolog `peer-session`)

### Links

- One `LogPeerConnection` per pair of members, from `connectLogPeer` (signed rendezvous over the
  log's `rtc` signals, unchanged).
- New: the mesh dials links itself. Each device keeps a ring neighbourhood of at most 8 online
  readers, ordered by key (full mesh up to 9), as pages did before the December redesign
  (tendriller e396703d). Dials are queued, three at once, with jittered backoff.
- New: topic links. When two members subscribe to the same group topic, the mesh links them too,
  bounded per group, so a group's traffic never crosses members outside it.
- Each link carries three lanes: the existing renegotiation lane, a new reliable `facts` channel,
  and the existing unreliable `live` lane.
- One ICE policy: `peers/ice` (STUN, plus TURN within the owner's plan), fetched once per page and
  cached under the credential TTL, passed as `configuration` to every `connectLogPeer`.

### Facts

- On link open, the two sides reconcile over the `facts` channel with Negentropy
  (`LogSession.exportNegentropyItems`), exchanging `StoredLogEntry` values: the public fact or the
  encrypted envelope. A member sends only labels the other may read.
- New local facts, and facts received from a neighbour, are pushed to the other neighbours, with
  per-link de-duplication. This is the overlay forwarding pages had before December.
- Ingest: an entry is checked against its author's signature and folds at once in
  `(authorTime, factId)` order, exactly as if pulled from the service, and is forwarded to the
  service (`submitEntries` accepts relayed facts).
- Finality comes from the log's anchor statements, signed by its settlement signers (the host by
  default, or the owners' devices). Statements are signed, so a peer can carry them
  ([time and finality](../TIME_AND_FINALITY.md)).

### Signals and groups

- One frame format: Chronolog's page-log signal frame (`log-signal-frame.ts`, replay-bounded),
  for every signal on every path. A frame whose recipients the sender all links directly goes
  unsigned as a link frame, authenticated by each link's post-quantum key; one that is forwarded
  or relayed is signed once (ML-DSA-65). The service relay carries the same signed frames, so a
  receiver never trusts the relay's `from`.
- Frames travel over `live` lanes to the subscribed neighbours. A frame for a group topic goes
  only to members of that group.
- The service relay is the path for a member with no link yet, and the rendezvous.

### Presence

- One presence topic with latest-value semantics: each member's current state, signed, with a TTL.
  A neighbour gives a late joiner the current set when the link opens; no heartbeat-and-reply
  protocol.
- Everything that shows who is here reads it: the desktop people list, window viewers, call
  participants, agent presence.

## Chronolog OS on the fabric

- Window groups: opening a shared window subscribes to its group topic; closing it leaves. Input
  drafts, cursors and the simulations' live inputs run in the group automatically. No join button.
- Durable input stays a signed fact, as now.

## Root by consensus (chronolog-os)

There is no uid 0; privilege is the log's administrator capability. Root is synthesized from a
vote instead of granted by the owner:

- `sudo <command>` in a shared terminal writes a request to a vote topic. Everyone present sees a
  prompt and votes. The request passes when yes votes reach a majority of the members present when
  it was made, counted one per account in the reducer.
- The requester's browser then runs the command in one fact that names the passed request.
  Chronolog OS reducers accept that fact where they now require an administrator, once.
- The old sudo ledger, whose approvals execute nothing, goes.

## Packages

Everything the desktop ships is installed at creation. The package manager installs converted
nixpkgs packages: a convertibility check, a reproducible build, an ABI validation, a signed
registry entry in `chronolog/registry`, and an install for everyone. (Details follow the build
experiments.) The hard-coded catalog, the client-side trust policies, the made-up attestations and
the recipe-only `pkg port` are gone. A registry release is trusted through `verifyRelease` from
`@chronolog/wasm-os/release-trust`: a listed publisher signed it, it is not revoked, and a quorum of
listed builders rebuilt it.

## Removal list

From the conformance audit (2026-12-13). Each item goes or is replaced by the primitive named.

- Kit `topic-affinity.mjs` and its users' LAN path → group topics on the fabric. (Done.)
- `contract/transport-policy.mjs`, hard-coded STUN in `sfu-transport.mjs`, `iceServers: []` →
  the one ICE policy.
- Host peer stack nobody uses: `contract/{client,hub,peers,introductions,discovery,
  discovery-watch,invitations,relay,transport-policy,transport-probe}.mjs` and `host.peers`.
  (Server side done: `server/src/{peer-relay,peer-invitations,discovery}.ts` are gone and
  `server/src/peers.ts` serves only `peers/ice` and the SFU call room.)
- Unwired SFU transport. (Wired instead: the call room's mesh-to-SFU promotion.)
- Seven presence paths (os.presence heartbeat, BroadcastChannel, writer inference, call presence,
  agent presence, discovery advertisements, chat presence status) → one presence topic. (Done in
  Tendriller.)
- Sudo ledger and the signed mail ledger with its inbox → consensus root; Room Chat keeps its own
  feed.
- Registry catalog, fake attestations, client-side trust policies, recipe-only port, the
  "installed" message for a file that only reached the drive, and the parallel install paths →
  one registry and one install. (Removed. The registry and its install in the Desktop are still to
  come.)
- Replay evidence lab and trials (keeping "Verify replay", which re-runs the reducer).
- Tab-local "Timeline", the second localStorage outbox, demo lock and reset inside the window
  reducer, polling where a notification exists, dead kit helpers, compatibility shims, stale docs.

## Decided: no background services for the room

The desktop's `agent.mjs` (`tendril agent run`: process driver, compute provider, Rust build
server), the extra process schedulers and the compute runners that execute other people's steps go
(owner, 2026-12-13). Every browser runs and attests its own operations. AI agents taking part
through Room Chat or MCP are unaffected.

The requesting user's tab asks for permission per origin, calls `fetch` directly and records
a signed receipt for replay. If an origin refuses a cross-origin request, the tab records
the error. The host never relays the request.

## Verification

Each phase lands with tests that compare the same outcome over the service only, over links only,
and over a mix (a member that loses its link mid-stream), with a stable operation ID across
retries, after reopening. Two browsers on different networks (TURN) is the acceptance test for
groups.
