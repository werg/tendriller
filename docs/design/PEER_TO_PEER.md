# Peer-to-peer pages

Every page meshes. Facts, signals and presence go over links among members, and the log
service is one more peer (`docs/PEER_CONNECTIONS.md`). This document records the design the pages
are built to; it is not a plan.

What it means in Tendriller:

- One ICE policy (`session/ice-policy.mjs` over `peers/ice`) for every link, call media and the SFU.
- One presence (`session.presence`, sections who/activity/call/agent) for the desktop people list,
  window viewers, call participants and agent cards.
- Shared windows are signal groups (`docs/tutorial/shared/helpers/window-group.mjs`); drafts,
  cursors, previews and the Freedoom co-op inputs (leaderless rollback) run on group signals.
- Calls start as a mesh over held links and move to the SFU past six video senders or after a
  failed direct link, when the host has one; otherwise later joiners send audio only.

Not yet verified: two browsers on different networks through TURN (the acceptance test below);
the end-to-end tests run both browsers on one machine.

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
- The mesh dials links itself. Each device keeps a ring neighbourhood of at most 8 online
  readers, ordered by key (full mesh up to 9), Dials are queued, three at once, with jittered backoff.
- Topic links. When two members subscribe to the same group topic, the mesh links them too,
  bounded per group, so a group's traffic never crosses members outside it.
- Each link carries three lanes: a renegotiation lane, a reliable `facts` channel and an unreliable
  `live` lane.
- One ICE policy: `peers/ice` (STUN, plus TURN within the owner's plan), fetched once per page and
  cached under the credential TTL, passed as `configuration` to every `connectLogPeer`.

### Facts

- On link open, the two sides reconcile over the `facts` channel with Negentropy
  (`LogSession.exportNegentropyItems`), exchanging `StoredLogEntry` values: the public fact or the
  encrypted envelope. A member sends only labels the other may read.
- New local facts, and facts received from a neighbour, are pushed to the other neighbours, with
  per-link de-duplication.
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

## Chronolog OS root

There is no uid 0; privilege is the log's administrator capability. A Desktop's `sudo` is a vote
among the members present: `DESKTOP_SUDO` (`docs/tutorial/templates/desktop/setup.mjs`) sets
`voters: 'members'` and `minQuorum: 2`, so guests' ballots never carry it and two members must agree.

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
