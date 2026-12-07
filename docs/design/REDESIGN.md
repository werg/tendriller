# Redesign brief: a small kernel, two kinds of facts, one authority system

> Status: proposal (2026-12-07). Scope: `chronolog`, `tendriller`, `tendriller-contrib`.
> Pre-publication: breaking changes, no compatibility aliases, storage cut over in place.

## 1. What this is for

Chronolog and Tendriller already do something unusual: sovereign, end-to-end encrypted,
local-first applications whose rules (code, membership, privacy, consensus) live on the log
itself, hosted by a server that cannot read them. The capabilities are right. The construction
has accreted: about 55k lines in `materializer` and `peer-session`, about 42k in the Tendriller
server, a dozen control topics with special cases, three snapshot formats, two exporters, and a
`blindHostMode` flag that changes kernel behaviour.

This brief keeps every user-facing promise and every on-log capability, and rebuilds the
construction around a few primitives. It is deliberately not cautious about the current
structure: nothing stays because it exists. It is careful about what users and applications
rely on.

### 1.1 What must not get worse

| Expectation | Today | Required after |
| --- | --- | --- |
| Boot | genesis + control state in 1 RTT | 1 RTT, including the best acceptable checkpoint |
| Device enrollment | 1 RTT with a fresh proof | 1 RTT, **with no member online** |
| Login | OAuth sign-in, passkeys, recovery, Personal Home | same flows |
| Offline authoring | sign and materialize before any I/O | unchanged |
| Catch-up | snapshot bootstrap, then replay | checkpoint in the boot reply; reconcile only the suffix |
| Control op cost | O(change) | O(change), and the host evaluates it without a VM fold |
| Privacy | per-group encryption; blind host; paranoid mode | unchanged or stronger |
| Sovereignty | each log chooses admission, keys, consensus, seals, code | unchanged; more of it becomes explicit and composable |

### 1.2 Capabilities that must translate

Every row of this table needs a home in the new design (section 9 gives each one). The phase-0
acceptance suite (section 10) turns it into end-to-end tests before anything is deleted.

- **Execution:** pinned reducers (QuickJS-NG, pure WASM), scoped packages, `@chronolog/pack`,
  deterministic fuel and stack limits, `chronolog/sql` with RLS and user DDL, the standard
  library (crdt, text, ledger, queue, votes, workflow, fs, audit, quotas, schema, guards), commands
  and queries, `simulate`, guarded preconditions, effects with stable identities, outbox.
- **Rules about rules:** `$reducers` upgrades and freezing, `$seals` (reducer pins, frozen and
  append-only paths, private seals), templates and `planReducerSync`.
- **Membership:** attested (OAuth), open, multisig and custom admission; roles and scopes;
  invites; guardians and social recovery; passkey keyrings; Personal Home recovery; agent grants;
  `$authority` grants with 1-hop and 2-hop cross-log delegation (Team Home, Personal Home);
  paranoid mode; member expiry; revocation with rollback of invalidated work.
- **Privacy:** key groups (flat, TreeKEM), declared groups by person and role, private groups,
  row-level group boxes, padding and anonymous authors, rotation on removal and rotation debt,
  peerless invitation capsules, encrypted attachments with retention, private releases and
  confidential branches.
- **History and consensus:** history admission schedules (seven kinds), checkpoints, partition
  settlement with Raft and Tendermint engines, settled read views, finality, equivocation evidence.
- **Derivations:** builds, publications, state and control snapshots, `$builders` claims,
  challenges and sanctions, replay step proofs, witnesses, sequence proofs.
- **Cross-log:** mounts, observations with coverage joins, verified sharing, outbox messages,
  forks (open and closed, reviewed imports, merge), federated SQL.
- **Publishing:** `$publications` releases, branch views with per-participant routing and read
  rules, private releases, reserved path roots, the CAS mirror, Git source (`chronolog/source`).
- **Live:** signals, presence, WebRTC media, tunnels.

## 2. The model in one page

There are three primitives and one evaluation rule.

1. **Content.** Bytes named by hash, with typed links (one Merkle object model). Programs,
   inputs, state pages, trees, blobs and outputs are all content. Content carries no authority.
2. **Facts.** Signed statements by a principal, each carrying a **label** (who may read it) and an
   **author time**. There are exactly two kinds:
   - **Commands** ask a program to change state. Their meaning depends on what ran before them,
     so they are **sequenced**: selected, ordered and folded.
   - **Assertions** state something: a grant, a revocation, a key box, a binding of a topic to a
     program, a seal, a release, a claim about a derivation, a retention reference, a fork notice.
     Their meaning depends only on **which** assertions exist and **when** they take effect, never
     on delivery or fold order. They **accumulate**: they are a set, queried by time.
3. **Programs.** Hash-pinned deterministic code (QuickJS-NG or pure WASM, metered by fuel), with
   native **jets** recognized by hash and checked for equivalence against the program they replace.

**Evaluation.** A log's meaning at a cut is:

```text
assertions(cut)                       -- a set; validity is a time-indexed query
commands(cut) -> select -> order -> fold(programs bound by assertions) -> state
```

A **derivation** is not a primitive: it is content describing `(program, input cut)`, and its
output is content. A **claim** that a derivation yields an output is an assertion. A **checkpoint**
is a claim about the fold. A **snapshot** is a claim plus the output content.

### 2.1 Why the split matters

Today every fact, including control facts, goes through one ordered fold. That forces the host to
replay a QuickJS fold of the control topics (`replayBlindHostControl`), forces control snapshots
to exist, and makes catching up on membership cost as much as replaying it.

Assertions need no fold. An assertion set is **self-certifying**: each element carries its
signature and its authority chain, and validity is a query over the set. So:

- the blind host evaluates authority with an index, not a VM;
- a thin client verifies membership from the assertions that bear on it, without history;
- assertion sets merge by union, so syncing them is set reconciliation with no replay step;
- checkpoints only ever need to cover commands.

### 2.2 Time, not order

Assertions are unordered but not timeless. Each has an author time and, where it matters, an
explicit effective interval (`from`, `until`). A query asks "can principal P do action A on
resource R **at time t**?" A command is checked at its own author time.

This preserves today's semantics exactly where they matter:

- **Late revocation.** A revocation arriving late with an earlier effective time changes the
  answer for commands after that time. Those commands are re-evaluated, just as a late earlier
  command rewinds the suffix today.
- **Ties and cycles.** "A revokes B" and "B revokes A" at the same instant are decided
  deterministically by `(effective time, hash)`. An assertion's validity is evaluated against
  assertions effective strictly before it, so the recursion is well-founded.
- **Backdating** is bounded the same way it is today, by history admission: selection policies
  (section 5) apply to assertions too. A checkpoint that settles time T rejects any later-arriving
  assertion effective before T that it did not cover.

Non-monotone policies ("at most five administrators", "first claimant wins") stay possible: they
are deterministic queries over a time-ordered set. They cost re-evaluation when a late assertion
lands, which is no worse than today.

## 3. Encryption is on-log

To be precise about "encryption as a layer": encryption stays **on the log**, and a log keeps
differently encrypted parts that some consumers cannot see. What changes is that the kernel stops
switching modes on it.

### 3.1 Labels

Every fact carries a **label**: `public`, or a key group. A labelled fact is stored and synced as
ciphertext. Key groups, their policies, epochs and lockboxes are **assertions** (in `public`, or
inside another group's label for private groups). A group is on-log in every sense: its creation,
membership intent, rotations and boxes are signed, replicated, authority-checked facts.

State is partitioned by label, as it is now (`public` plus one partition per group, combined into
`stateRoot`). The information-flow rule is the only kernel rule about encryption:

> A fold in partition L may read partitions whose label is at most L: `public`, and L itself.

A peer evaluates every partition it holds keys for. **The blind host is simply the peer that holds
none.** It evaluates the public partition and the public assertions with the same code, and the
`blindHostMode` flag, the control-only replay path and the "public operations read only `$*`
topics" special case all disappear into the flow rule.

### 3.2 Why not leave encryption entirely to applications?

Because the label is what lets one log serve many audiences: the host routes and retains
ciphertext it cannot read; a reader of group A replicates group B's facts without opening them;
consensus can settle one partition and not another. All of that requires the log to know each
fact's label. So the label is kernel-visible; the cryptography behind it is not hardwired.

### 3.3 Cryptography is upgradeable code

Encryption suites, lockbox constructions and signature verifiers become **pinned modules selected
by assertions**: WASM programs with native jets. A group's policy names its suite by module hash.

- **Fixing a broken construction** means: publish a new suite module, rotate affected groups into
  an epoch under it, and optionally run a **rewrap derivation** that re-encrypts retained ciphertext
  for readers who still hold access (today's reconnect rewrapping, generalized).
- **Old history stays verifiable,** because old suites remain addressable by hash. A log can also
  assert a suite **deprecated after time T**, so no new facts under it are accepted.
- **The kernel's own rules** (fact codec, flow rule, fuel schedule) get the same treatment. A log's
  genesis pins a **kernel ruleset** by hash. A governed **transition** assertion moves the log to a
  new ruleset at a cut. Verifiers keep old rulesets as content, so history before the cut is checked
  under the rules it was written under. This is the strong upgrade primitive: nothing that defines
  meaning is unpinned, and nothing pinned is unchangeable unless a seal says so.

## 4. One authority system

Today authority is spread across `$admission` (roles, scopes, invites, guardians, host attestations,
log targets, signal rules), `$authority` (grants and delegation), `$publications` (publisher and
branch read rules), `$keys` (group admins), `$seals`, `$builders` (who may claim), `ctx.can`, SQL
`chronolog_can`, and host roles. They become one capability system.

### 4.1 Shape

- **Principals:**
  - keys (`pk:`);
  - accounts, vouched for by an issuer (`account:<id>` via a host attestation);
  - named sets defined by assertions (roles, groups, teams);
  - **other logs** (`log:<id>`: whatever that log's authority grants);
  - keyrings and recovery credentials, which are keys derived from a passkey or code.
- **Capabilities** are `(action, resource)` pairs with caveats: time window, audience (target log),
  partition, rate, and arbitrary pinned-predicate caveats for the custom cases.
- **Grants** are assertions: `issuer grants subject capability C with caveats, effective [from, until)`.
  A grant is valid if its issuer holds C (or a capability that attenuates to C) at the grant's
  effective time. Chains end at the log's **roots**, which genesis names (a key set, a threshold, or
  a policy program).
- **Revocations** are assertions with an effective time.
- **Seals** are irrevocable revocations: "no principal, including roots, holds capability C on
  resource R from time T". Freezing `$reducers`, pinning a topic's program and sealing a policy are
  all seals. (Path seals, `frozen` and `append-only` JSON paths, are value invariants, not
  capabilities: they are declared by assertion and checked by the fold.)
- **Policies** are pinned programs that decide capabilities from assertions where a plain grant
  chain is not enough: M-of-N approval, guardian recovery, vouching on open logs, "an attested
  device of an owner account is a member". The presets `attestedAdmission`, `openAdmission` and
  `multisigAdmission` become policy bundles, and `createAdmission` hooks become policy programs.

One query serves everyone: `can(principal, action, resource, at)`. Reducers call it as
`ctx.can(...)`, SQL calls `chronolog_can(...)`, the host calls it to decide pushes, publication
routes and branch reads, and the sync layer calls it to decide who receives which labels.

The query result also says **how** the capability is enforced: `cryptographic` (key possession,
signatures) or `host` (an honest host is assumed, as for branch read rules on public trees). Today
that distinction is implicit, and implicit enforcement is where privacy bugs hide. Paranoid mode
becomes a policy that refuses every `host`-enforced path.

### 4.2 Membership without anyone online

Self-admission is the default shape, not a special flow:

1. The log's policy asserts, at genesis: "a device attested by issuer H for account A holds
   `member` (with the owner's roles), for attestations issued within 10 minutes of the join".
2. A new device signs a **join assertion** carrying H's attestation. It is valid as soon as it
   exists: validity is a query. No agent or member needs to run `admitMember`.
3. **Keys** come from a box someone sealed in advance:
   - an owner's **keyring**: passkey-derived, boxed at every rotation using public keys only;
   - a **recovery credential**: Personal Home;
   - an **invitation capsule**: a grant plus boxes to the invitee's key.
   The device opens the box and asserts boxes to its own wrap key ("grantGroupBoxes" today).
4. If no box exists for it (no passkey, no recovery), the device is a member without keys until any
   key holder comes online. That is today's behaviour, minus the admission round trip.

The honest-admitter clock bound that the self-admission design note worried about is replaced by
two explicit checks: the join's author time must fall inside the attestation window, and the
host's ingest receipt (an assertion by H) bounds when the join was first seen. Logs that want human
approval (paranoid, multisig) say so in policy; the same machinery requires a co-signature.

### 4.3 Delegation across logs

A principal can be another log: "log L's `member` grants confer my `writer`", with a capability
mapping. This covers Team Home to subsidiary page, Personal Home to device, and 2-hop Team Home to
Personal Home to device.

Evidence for a cross-log grant is the **chain of assertions** from L, plus L's assertion-set root at
a cut showing no revocation up to that cut. Because assertions are self-certifying, this is far
smaller than today's `operation-sequence/v1` replay of L's public history: the verifier checks the
chain's signatures and a non-revocation path, not a fold.

Freshness is explicit. A cross-log capability is valid "as of L's cut C". A later revocation in L
revises the target's capabilities and dependent writes when it arrives, exactly as source changes
revise them today. A target can require a maximum staleness for sensitive capabilities.

### 4.4 Privacy of the authority graph

Public assertions reveal who holds what to the host, as public `$admission` does today. Any
assertion can instead carry a group label: private groups, sealed seals and confidential branch
routes are then labelled assertions that only holders evaluate. The host enforces only what it can
see. A query against an assertion it cannot read reports the capability as not host-enforceable.

## 5. A small kernel in four stages

The kernel is the evaluation rule from section 2 and nothing else. Each stage is a pinned program
with a narrow interface, so it can be replaced, tested alone and, later, implemented twice.

| Stage | Input | Output | Pluggable programs |
| --- | --- | --- | --- |
| **Select** | fact set, evidence assertions | the admitted cut, per partition | history admission kinds: `open`, `signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`; committee certificates from Raft/Tendermint |
| **Order** | admitted commands of a partition | a sequence | `chronological` `(authorTime, author, opId)`; `proposalOrder`; committee-certified order |
| **Fold** | sequence, bound programs, prior state | state, outcomes, effects | reducers, `chronolog/sql`, the standard library |
| **Authorize** | assertions, query | answer and enforcement kind | the authority evaluator and policy programs |

The kernel itself is:

- the fact codec and signature check;
- the flow rule;
- fuel accounting;
- the CAS interface;
- the four stage interfaces;
- rewind and replay of a suffix.

Target size: under 5,000 lines excluding the VMs and SQLite. Everything named after a `$` today
becomes either an assertion kind with a standard policy, or a standard program.

**Consensus partitions** fit without special cases: a partition whose order stage is
"committee-certified" and whose select stage requires the committee's certificates. Native Raft and
Malachite engines stay as certificate producers outside the kernel, as now.

## 6. Derivations, claims and checkpoints

One record type and one verification path replace the snapshot, checkpoint, replay-output,
replay-state, control-snapshot and fork-bootstrap formats.

- **Derivation** (content): `{ program, inputs: cut, params, limits }`. A cut is
  `{ partition, selection policy, coverage root }`: a Merkle set root of the admitted command ids.
- **Output** (content): a state root and its pages.
- **Claim** (assertion): `signer claims derivation D yields output O`. Who may claim what is a
  capability like any other (today's `$builders`).
- **Verification**, chosen by the **consumer's** policy, not the producer's: replay; M-of-N claims;
  a step-proof challenge; a committee certificate. A disagreement produces a **challenge**
  assertion, and a quorum-confirmed verdict produces a **sanction**: a revocation of the signer's
  claim capability.

Translated:

| Today | New |
| --- | --- |
| state snapshot bundle v6 | claim + output content, served together |
| control snapshot | gone: assertions need no snapshot |
| admission checkpoint, notary checkpoint | claim over a cut under a select policy |
| replay output, replay state, replay steps | output, plus step commitments as derivation params |
| fork bootstrap | a derivation whose input is the parent's cut |
| build, page publication | unchanged in kind; the same record |
| local materialized cache | a self-claim, trusted only by its own device for display |

Tendriller's current safety rule is kept as the default policy: a snapshot may drive explicit
provisional display at once, but verified state requires replay. Logs and consumers can choose
claims instead, per derivation kind. That is a sovereignty decision, stated on the log.

## 7. One sync protocol

Facts and content are both hashes, so there is one protocol: reconcile sets, pull referenced
content. It replaces sync-v3 recon, the mailbox path, host-sync coverage and separate CAS pulls.

- **Keys are time-prefixed:** a fact's sync key is `(author time, hash)`. Range fingerprints then
  align with time, and a checkpoint covering everything up to T makes every range below T a
  one-message equality check. Today's ranges are hex prefixes of ids, which cannot exploit this.
- **Three set kinds per log:** assertions (small, synced first), commands per label (synced once the
  authority query allows that label), and content (pulled by reference, never pushed, as now).
- **Boot is one round trip:** genesis, the authority-relevant assertions (or their root plus the
  slice the client needs), and the **best acceptable checkpoint claim** for the client's policy,
  chosen by the host from its assertion index. The client starts lazy-fetching output pages and
  reconciles only commands above the checkpoint.
- **Checkpoint discovery** is an index query: "newest claim for this log and partition signed by a
  principal my policy trusts". Hosts and peers answer it the same way. In the average case the
  suffix above the newest checkpoint is small, so catch-up is fetching state pages lazily plus a
  short reconcile.
- **Live push** and per-link de-duplication stay. Retention receipts become assertions.
- **Transports** (WebRTC, WebSocket, HTTP fallback) carry the same messages. The host is a peer
  with a durable store, not a separate protocol.

Performance gates before cutover: cold open, warm open, boot RTT count, catch-up on a 100k-op log
with a checkpoint 1k ops behind, and convergence after partition. Each is measured against the
current `bench` numbers in Chronolog's `PERFORMANCE.md`.

## 8. A thin host and features as packages

The Tendriller server is split by responsibility. Each part is application-neutral.

| Service | Does | Does not |
| --- | --- | --- |
| **Identity** | OAuth sign-in, host attestations (issued as assertions), passkey broker, recovery storage, account and team directory, billing | hold page keys or evaluate page state |
| **Log host** | store and reconcile ciphertext facts; evaluate public assertions (`can`) for pushes, routing and retention; index checkpoint claims | run reducers or replay a control fold |
| **Content mirror** | serve public content and retained ciphertext; serve release trees named by release assertions | decide what is retained beyond assertions |
| **Web front** | origin isolation, subdomains and custom domains, directory URLs, publication routing by `can` | interpret applications |
| **Relay** | introductions, TURN credentials, SFU promotion | see content |

Hosted MCP stays what it is: a host-trusted peer, opt-in, never described as blind.

Everything else becomes a package over the session API, with no server code of its own beyond
generic storage:

- the Project Hub and session pages;
- tunnels;
- the starter bar and forks UI;
- branch switchers;
- the Git remote and `chronolog/source`;
- outbound connections (Tier A);
- push-notification subscriptions;
- agent requests.

Where a feature needs host help today (hub streams, publication watch, setup watch), it gets a
generic primitive instead: "notify on new assertions matching a query".

Teams keep their host directory, but a team's authority is entirely its Team Home log's
assertions (section 4.3).

## 9. Translation table

Each current mechanism and where it goes.

| Today | New home |
| --- | --- |
| `$reducers` | binding assertions `(topic -> program, from T)` under capability `bind:<topic>`; private bindings are labelled assertions |
| `$seals` reducer pins | seals (irrevocable revocation of `bind:<topic>`) |
| `$seals` path seals, private seals | invariant assertions checked by the fold, labelled when private |
| `$admission` roles, scopes, invites, guardians, expiry | grants, policies and caveats |
| `$admission.logTargets`, fork grants | capabilities on `log:<id>` principals |
| `$admission` signal rules | capability `signal:<topic>`, checked for ephemeral messages |
| `$admission.schedule` | select-stage policies, per partition and time range |
| `$admission.activateConsensus` | an assertion switching a partition's select and order programs |
| `$authority` grants, carry, controller rotation | grants and policies; controller rotation is root rotation under a threshold policy |
| host attestation, auto-admission by online members | issuer assertions plus self-admission (section 4.2) |
| passkey keyring, Personal Home recovery, invitation capsules | pre-sealed boxes plus grants |
| `$keys` groups, epochs, lockboxes, TreeKEM DAGs | group and box assertions; DAG nodes are content |
| member policies, declared groups | policy assertions inside the group's label |
| private groups, group-box rows | labelled assertions; row boxes stay in the application |
| rotation on removal, rotation debt, minimum write epoch | a removal policy requiring a rotation assertion; the debt is a query result |
| `$publications`, branch routes, branch read rules, retain | release, route and retain assertions; reads via `can` with enforcement kind `host` |
| private releases, confidential branches | labelled release assertions; ciphertext content |
| `$mounts` | cross-log references: `(log, query, cut, evidence policy)` |
| observations, verified sharing, witnesses | cross-log references with replay or proof evidence |
| outbox | effect assertions in the source, admitted by the target's policy for `log:<source>` |
| `$forks`, fork origin, reviewed imports, merge | a fork is a log whose genesis derivation reads the parent's cut; notices and inclusion grants are assertions; imports keep provenance |
| `$builders`, claims, challenges, sanctions | claim capabilities, challenge assertions, sanction revocations |
| `$retention` | retention assertions |
| snapshots, checkpoints, replay formats | derivations and claims (section 6) |
| sync-v3, mailbox, host-sync coverage, CAS pulls | one sync protocol (section 7) |
| `blindHostMode`, `replayBlindHostControl`, control snapshots | gone: a zero-key peer under the flow rule |
| `ctx.can`, `chronolog_can`, host role checks | one `can` query |
| signals | unchanged; authorized by `can` |
| reducers, SQL, standard library, packages, fuel, WASM | unchanged |

## 10. Plan

Each phase lands green in both repos, deletes what it replaces in the same change, and keeps the
acceptance suite passing. Storage cuts over in place (fresh D1, new Durable Object class names).

0. **Acceptance suite.** Turn section 1.2 into end-to-end tests written against the session API, CLI
   and browser flows, not internals, so they survive the rewrite. Record performance baselines.
   Write a short formal spec of section 2 (facts, time-indexed assertions, flow rule) and extend the
   TLA+ model to the select, order and fold stages.
1. **Facts and labels.** One fact codec with two kinds and a label. Facts become content. The kernel
   splits into the four stage interfaces with today's behaviour behind them. Delete
   `blindHostMode` by applying the flow rule.
2. **Authority.** Build the assertion index and the `can` evaluator (a pinned program with a native
   jet). Move every `$` topic onto assertions (section 9), starting with `$admission` and
   `$authority`, then `$keys`, `$seals`, `$publications`, `$forks`, `$builders`, `$retention`,
   `$mounts` and `$reducers`. Ship self-admission. Delete the control fold, control snapshots and
   `replayBlindHostControl`.
3. **Derivations.** One derivation, claim and verification path. Delete the other formats. Add
   checkpoint discovery to the assertion index.
4. **Sync.** Time-prefixed reconciliation; boot with a checkpoint; one protocol over every transport.
   Delete the mailbox protocol and host-sync coverage machinery. Gate on the performance baselines.
5. **Thin host.** Split the server (section 8). Move features to packages. Replace feature-specific
   host endpoints with assertion-query notifications.
6. **Upgradeable crypto and rulesets.** Suites as pinned modules with jets; ruleset transitions;
   rewrap derivations; suite deprecation.
7. **Second kernel.** Optionally, a Rust/WASM implementation of the kernel stages, differentially
   tested against the TypeScript one on generated histories.

Each phase should remove more code than it adds. Rough target at the end: kernel under 5k lines;
`peer-session` reduced to session composition and transports; the Tendriller server under half its
current size.

## 11. Risks and open questions

- **Time-indexed authority under backdating.** Section 2.2 relies on selection policies to bound
  backdated assertions, as today. Open logs without checkpoints accept backdated revocations within
  the author's own authority. Decide whether to add a maximum backdating skew per capability.
- **Assertion growth.** Expired and revoked assertions accumulate. Compaction by claim (a checkpoint
  of the assertion set) gives up self-certification for clients who accept it. Make that a consumer
  policy, as for commands.
- **Policy expressiveness and cost.** Plain grant chains are cheap to index; arbitrary policy
  programs are not. Keep policies pure and fueled, cache their results by the assertions they read,
  and measure host evaluation cost on large rosters before cutover.
- **Information flow beyond two levels.** The rule allows reading `public` and the fold's own group.
  Facts readable by two groups' intersection need nested encryption. Defer until an application
  needs it.
- **Non-revocation proofs across logs.** Section 4.3 needs an efficient absence proof in L's assertion
  set. A Merkle set keyed by `(subject, capability)` gives logarithmic proofs; the key layout must be
  fixed early.
- **The concurrent agent.** Phases 1 to 3 touch the kernel, session and snapshot modules another agent
  edits daily. Coordinate phase boundaries, or pause that work during them.
