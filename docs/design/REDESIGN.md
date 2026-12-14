# Redesign brief: facts, clocks, a Datalog authority, and a small kernel

> Status: committed direction (2026-12-07). Scope: `chronolog`, `tendriller`, `tendriller-contrib`.
> Pre-publication: breaking changes, no compatibility aliases, storage cut over in place,
> delivered as **one cut**.
>
> Superseded in part (2026-12-13): the clock and settlement sections (the hosted sequencer, the
> `throughMs` watermark and its lag, `arrival` order, timestamp receipts) no longer describe
> Chronolog or Tendriller. Every fact now sorts by its signed `(authorTime, factId)`, and finality
> comes from anchor statements signed by the log's settlement signers (by default a page's host;
> its owner and admin devices when the page chose `finality: 'owners'`). See
> [time and finality](../TIME_AND_FINALITY.md). Other sections are kept as written.

## 1. Purpose and promises

Chronolog and Tendriller already provide sovereign, end-to-end encrypted, local-first
applications whose rules (code, membership, privacy, consensus) live on the log, served by a host
that cannot read them. The capabilities are right. The construction has accreted:

- every control fact goes through an ordered VM fold;
- the blind host replays that fold;
- authority is spread over a dozen mechanisms;
- three snapshot formats and two exporters exist;
- a `blindHostMode` flag changes kernel behaviour.

This brief rebuilds the construction from first principles. It keeps every user-facing promise
and every on-log capability. It keeps nothing just because it exists today.

**Speedy by default, super-secure by opt-in.** The default fast path trusts a blind service for
availability, sequencing, time, and (when thin-booting) claimed authority and checkpoint roots —
never with decryption keys. Clients can verify authority roots asynchronously in the background,
and every step of service trust is an on-log choice that a log can harden or remove (section 10).

### 1.1 Expectations that must hold

| Expectation | Required |
| --- | --- |
| Boot | one round trip: genesis, an authority proof, and a checkpoint |
| Device enrollment | one round trip, with no member online (self-admission; keys included immediately when a pre-sealed keyring, recovery, or invite box exists) |
| Login | OAuth sign-in, passkeys, recovery and Personal Home keep working as today |
| Offline authoring | facts are signed and materialized locally before any network I/O |
| Catch-up | O(new facts) from the newest checkpoint; lazy state pages |
| Control cost | authority decisions are index lookups, never a VM fold |
| Privacy | per-group encryption; the service holds no keys; Paranoid preset |
| Sovereignty | each log chooses its admission, keys, clocks, consensus, seals, fuel/gas policy, code and service providers |

### 1.2 Capabilities that must translate

Section 12.5 maps each of these to its new home. The acceptance suite (section 13) turns the list
into end-to-end tests before the cut.

- **Execution:**
  - pinned reducers (QuickJS-NG, pure WASM), scoped packages and `@chronolog/pack`;
  - deterministic fuel and stack limits;
  - `chronolog/sql` with RLS and user DDL;
  - the standard library: crdt, text, ledger, queue, votes, workflow, fs, audit, quotas, schema, guards;
  - commands and queries, `simulate`, guarded preconditions;
  - effects with stable identities, outbox.
- **Rules about rules:** reducer upgrades and freezing, seals (bindings, frozen and append-only
  paths, private seals), templates and reducer sync.
- **Membership:**
  - attested, open, multisig and custom admission;
  - roles, scopes, invites, guardians and social recovery;
  - passkey keyrings, Personal Home recovery, agent grants;
  - cross-log delegation: Team Home and Personal Home, 1-hop and 2-hop;
  - member expiry, revocation, Paranoid mode.
- **Privacy:**
  - key groups (flat and TreeKEM), declared groups by person and role, private groups,
    row-level group boxes;
  - padding and anonymous authors;
  - rotation on removal and rotation debt;
  - peerless invitation capsules;
  - encrypted attachments with retention;
  - private releases and confidential branches.
- **History and consensus:**
  - history admission (`open`, `signed-frontier`, `threshold-quorum`, `member-quorum`,
    `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`, `pinnedFrontier`);
  - checkpoints;
  - partition settlement with Raft and Tendermint engines, several settled scopes in one log;
  - settled read views, finality, equivocation evidence.
- **Derivations:** builds, publications, snapshots, builder claims, challenges and sanctions,
  replay step proofs, witnesses, sequence proofs.
- **Cross-log:** mounts, observations with coverage joins, verified sharing, outbox messages,
  forks (open and closed, reviewed imports, merge), federated SQL, template upgrades from
  upstream, tryouts, SQL branches, joint settlement across owners.
- **Publishing:**
  - releases and branch views with per-participant routing and read rules;
  - reserved path roots;
  - private releases;
  - the content mirror;
  - Git source (`chronolog/source`) and the Git remote.
- **Live:** signals, presence, WebRTC media, tunnels, notifications and agent wakeups.

## 2. The principle: classify meaning by what it needs

The **CALM theorem** (Consistency As Logical Monotonicity) says a computation can be evaluated
consistently without coordination exactly when it is **monotone**: more facts only add
conclusions. Anything non-monotone needs an order. Every piece of on-log meaning falls into one
of three classes:

| Class | Meaning | Examples | Needs |
| --- | --- | --- | --- |
| **Sets** | monotone: facts only add conclusions | grants, key boxes, claims, retention references, notices, seals | the facts |
| **Registers** | keyed and non-monotone: latest wins, or revocable | revocations, releases, routes, program bindings, policy settings, rate windows | the facts and **a clock** |
| **Folds** | the next value depends on a computed prior value | balances, SQL with constraints, CRDT documents, every application reducer | the facts, a clock, code, prior state, keys |

Only sets are CALM in the strict sense. Registers, revocations, and Datalog negation and
aggregates are not monotone. They become cheap because a **clock** fixes them: with a clock,
a register's value at position N is **final** once every fact up to N is known. A clock is a
settlement contract (section 4): the hosted sequencer and a BFT committee are the same object. Coordination is
paid once, by whoever runs the clock, instead of on every evaluation. A thin-client proof of
absence ("not revoked") likewise needs a root at some position: one coordination point, chosen
by the verifier's rules. Without a contract (peer-to-peer, Paranoid), positions are author
times and registers stay revisable, which is correct but not free.

So the fast path is **CALM for sets, plus one clock for everything non-monotone**. Sets and
registers together need an index, never a VM, and, given a clock, never a rollback. Only folds
need state. Folds keep a total temporal order per domain, so stateful application code keeps
today's ergonomics (section 6).

The architecture follows from this:

- **Make the clock an on-log settlement contract** (section 4), so registers are cheap for anyone,
  and one log can run several consensus regimes side by side.
- **Express every set and register in one Datalog authority** (section 5), evaluated by anyone,
  including a service that holds no keys.
- **Keep folds for application state** (section 6), with views as their read interface.
- **Use derivations to move results down the ladder** (section 7): a claim turns an expensive
  fold or view result into a cheap set fact.
- **Reduce cross-log work to imports and forks** (section 8), defined by rules on both sides.
- **Pin semantics, take implementations off the shelf** (section 12.1): whatever defines meaning is
  pinned on-log; where a proven engine, algorithm or protocol fits, we adopt it rather than write
  our own, and native jets keep the hot paths fast.

## 3. Facts, labels and content

### 3.1 Content

Content is bytes named by hash, with typed links: one Merkle object model. Programs, rule sets,
state pages, trees, blobs, derivation records and outputs are content. Content carries no
authority.

**Authenticated sets and keyed maps** — a cut's coverage, settlement deltas, authority relation
indexes, exported lookup views, and mergeable SQL tables — are stored as **prolly trees**:
content-defined, history-independent Merkle search trees. The same set or keyed map has the exact
same root whatever order its entries arrived in, whatever transaction batching produced it, and
whichever evaluator (SQL/DBSP or the Ascent jet) computed it. Roots computed by different peers,
indexers and sequencers are directly comparable, two trees diff in time proportional to their
difference, and per-entry leaf hashing with blinded sibling hashes provides true selective
disclosure. Internal fold execution (SQLite-CAS) keeps its 4 KiB Merkle-paged store for
transactional SQL, projecting exported lookup views into prolly trees at commit.

### 3.2 Facts

A fact is a signed, immutable statement by a principal. It is itself content. Every fact has:

- an **author** and an **author time**, both visible by default (section 10 covers hiding them);
- a **target**, signed with the fact, chosen by the author:
  - `log`: exactly one log (the strict default, as today);
  - `lineage`: one log and its descendants (opt-in for mergeable command domains only);
  - `family`: every log descended from one root (opt-in for mergeable command domains only).
  **Authority assertions are always `log`-targeted**, never `lineage` or `family`, preventing
  cross-fork replay or context confusion on grants, revocations, seals and contracts. A log admits
  a command fact whose target is wider than itself only if an import rule allows facts of that
  scope from that lineage, and the author holds the capability in the destination. A fact is never
  admitted where its author did not include it, and its identity is the same in every log, so
  duplicates collapse. Wider targets are what make union merges possible (section 8.5);
- a **label**: `public`, or a key group;
- one or more **parts**, each either:
  - a **command** for a fold: a topic and an input; or
  - an **assertion** for the authority: a relation and a tuple.

A fact may carry both kinds of part. A Git push that publishes, for example, carries a commit
command and a release assertion.

**Assertions never depend directly on command outcomes.** Commands depend on assertions, and
never the other way round, except through views at settled and verified cuts (section 6.3). This
keeps the authority evaluable without any fold and avoids pending tri-state authority answers or
retroactive position rewrites.

When a policy must hold only if a command succeeded ("this release counts only if this commit was
accepted"), it uses a **lookup view** over the domain's verified cut — either an
application-exported view (for example, a `published` table in the source repository's SQL) or
every domain's built-in **`outcome` lookup view** (`outcome(FactId, PartIdx, Status, Usage)`,
section 6.2). Rules read `view(Domain, outcome(Fact, Part, accepted, _))` at the last settled and
verified cut. Outcome-gated authority therefore needs no separate conditional-assertion fact class,
and its lag (up to one checkpoint interval of the domain) is explicit.

For **atomic in-app reducer upgrades and migrations** (installing reducer v2 and running v2's
migration and postconditions in one all-or-nothing step), the domain fold provides a built-in
**`upgrade(topic, newProgramHash, migrationInput)`** command (section 6.1), authorized by
`can(author, bind, topic)` and `NOT seal(bind, topic)` — so binding activation, schema migration,
and `verify(before, after, tx, ctx)` postconditions commit or roll back together inside the fold
without any cycle with the authority.

### 3.3 Labels and encryption

Encryption is on-log. A labelled fact is stored, sequenced and synced as ciphertext. Key groups,
their policies, epochs and lockboxes are assertions. Private groups are assertions under another
group's label. Data under a label is a **partition**; section 3.4 divides partitions into
domains.

The kernel has one rule about encryption, the **flow rule**:

> A fold in partition L reads only partitions whose label is at most L: `public`, and L itself.
> An assertion under label L is evaluated only by holders of L.

A participant evaluates everything it holds keys for. **A service with no keys is simply a
participant that holds none.** It evaluates the public partition and public assertions with the
same code. There is no blind-host mode, no control-only replay, and no rule that public
operations may read only `$*` topics.

### 3.4 Domains

A **domain** is a set of topics inside one label, with its own clock (section 4). Each label has a
default domain holding its topics. A log may carve further domains out of a label, for example a
`ledger` domain settled by a committee while `notes` stays in the default domain. A whole-log
domain (a blind committee ordering every fact of every label, today's `log` scope) is also
allowed, and then it is the only domain.

Domains are disjoint, and the kernel enforces their isolation, as it does for settlement scopes
today:

- A fact's command parts write one domain only (`cross_domain_write`).
- The fold of a non-default domain reads the authority and its own topics, nothing else. This is
  what lets a settled domain's result depend only on what its own clock settles.
- A default domain follows the flow rule: the default domain of a group also reads the public
  default domain.

Domains are the unit of consensus, order, stability and checkpoints. A label is the unit of
encryption. Partition roots combine per domain into the log's `stateRoot`.

### 3.5 Upgradeable cryptography and rules

Nothing that defines meaning is hardwired:

- **Encryption suites, lockbox schemes and signature verifiers** are pinned modules: WASM with
  native **jets**, recognized by hash and equivalence-tested against the module they replace.
  - A group's policy names its suite by hash.
  - Fixing a broken scheme means publishing a new suite, rotating groups onto it and running a
    **rewrap derivation** for retained ciphertext.
  - Suite floors are seals, so a principal who can rebind a suite cannot downgrade it.
  - Old suites stay addressable, so history written under them stays verifiable.
  - **Runtime execution tiers:** Node and browser participants compile and run any pinned WASM
    suite dynamically under `chronolog:wasm`. Constrained serverless hosts (Cloudflare Workers,
    where dynamic `WebAssembly.compile` is disallowed) ship statically bundled native/WASM jets
    for supported suites and **fail loudly** with an explicit unsupported-suite error naming the
    required `suiteHash` when asked to evaluate an unknown suite; logs adopting a new suite before
    host jet support arrives fall back to a Node/native service participant.
  - Two **2027-ready post-quantum** group-key suites ship at the cut (zero classical-only Ed25519
    or X25519 anywhere): today's **Key-Tagged TreeKEM** (flat and tree distribution, pure FIPS 203
    ML-KEM-768 + FIPS 204 ML-DSA-65 + AES-256-GCM), and **PQ-MLS** (RFC 9420 TreeKEM, key
    schedule, handshake commits and external commits instantiated strictly with **ML-KEM-768 +
    ML-DSA-65 + AES-256-GCM + SHA-256**, compiled to pure deterministic WASM). MLS needs a
    delivery service that orders handshake commits; the sequencer clock is exactly that, MLS
    groups keep their handshake messages in an `arrival`-ordered key domain, and validating MLS
    commits and post-removal exclusion runs through the pinned MLS suite. A member offline for
    longer than the group keeps epochs for rejoins with an **external commit**, authorized by its
    keyring or recovery box, the same path as self-admission. MLS becomes the default suite for
    groups once the IETF post-quantum MLS ciphersuite codepoint is finalized and qualified; until
    then Key-Tagged TreeKEM is the default and PQ-MLS is opt-in (strictly post-quantum from day
    one, with no classical-only fallback).
- **The kernel ruleset** (fact codec, flow rule, fixed `UsageVector` counter definitions, Datalog
  semantics) is pinned by hash at genesis. A governed **transition** assertion moves the log to a
  new ruleset at a settled position. Verifiers keep old rulesets as content, so history is checked
  under the rules it was written under. Per-domain **cost schedules** and **fuel/gas policies** are
  ordinary on-log registers (section 6.5), so a log can tune or seal its pricing, budgets and fee
  economics without a kernel ruleset transition.

## 4. Clocks are settlement contracts

A **clock** assigns positions to facts in a domain (section 3.4) and makes non-monotone answers
final. Every clock is a **settlement contract**: the generalization of today's
`$admission.consensus` contract, its settlement statements and its pluggable consensus drivers.
The hosted sequencer, a Raft or Tendermint committee and an external notary are the same object
with different verifiers and committees.

### 4.1 Contracts

A contract is an on-log record bound to one domain:

```text
contract {
  domain, epoch,
  verifier:  a rule set (section 5), plus an optional pinned predicate program,
  config:    committee, threshold, fault assumptions, profile, engine identity,
  order:     authored | arrival | an order program (section 4.3),
  authority: linked | co-settled (section 4.4),
  takeover:  the recovery clause (section 4.7)
}
```

| Kind | Committee | Final per | Typical use |
| --- | --- | --- | --- |
| **Sequencer** | one principal, threshold 1 (the hosted service, a home server, an agent) | statement (conditional on non-takeover, section 4.7) | the Tendriller default as briefed (superseded: see the status note) |
| **Committee** | Raft (crash-tolerant majority) or Tendermint (`n = 3f + 1`, `2f + 1` threshold) | certified height | settled ledgers, governance |
| **Notary or external** | a custom verifier: an external finalized chain, a timestamping notary | its own rule | anchoring |
| **None** | no contract: positions are author times, `(authorTime, author, factId)` | never (revisable) | peer-to-peer, Paranoid |

The verifier is ordinary authority rules, so services and thin clients check settlement evidence
with the same evaluator and proofs as membership. The standard quorum verifier is one aggregate
rule:

```datalog
settled(S) :- statement(S, Contract, Epoch),
              count(Signer : signs(Signer, S), committee(Contract, Epoch, Signer)) >= threshold(Contract, Epoch).
```

**Height-stratified verification.** Because contracts, committees, thresholds and rule-set bindings
are themselves assertions in the authority domain, verifying the authority domain's own clock is
explicitly height-stratified in the kernel rather than a flat circular fixpoint: statement `h + 1`
is verified by evaluating the contract verifier rule against the authority state settled strictly
at height `h` (under the rule set pinned at `h`). Only after `h + 1` passes does the kernel ingest
its delta into the authority relations to produce state `h + 1`. Engine-specific detail (Raft
terms, Tendermint rounds) stays inside the drivers; the on-log evidence is threshold signatures
over a statement. Today's history admission kinds (`signed-frontier`, `threshold-quorum`,
`member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`, `pinnedFrontier`)
become contract verifiers too, and the time-scoped `$admission.schedule` becomes a sequence of
contract epochs.

**Lifecycle.** A domain's first contract is fixed at genesis or activated later by a governed
assertion (today's `activateConsensus`). A successor epoch carries the complete next contract:
the old contract verifies the commit, and the new contract verifies a readiness proof over the
same statement; both are required before activation. Editing other state, or a backdated
command, cannot replace the verifier of an already settled epoch.

### 4.2 Settlement statements

A clock produces **settlement statements**, signed as its verifier requires:

```text
statement {
  log, domain, contract, epoch, height, predecessor,
  from, to,        -- positions covered by this statement
  throughMs,       -- the watermark: the authored-time interval this statement closes
  delta,           -- prolly-tree root of the newly received fact ids (ordered under arrival order)
  time,            -- the clock's reading, a trusted time for rules that want one
  links,           -- exact committed dependency cut: authority statement + activated imported source/local-domain cuts (section 4.4)
  successor?, context
}
```

**Eligibility** keeps today's settlement semantics. For successive watermarks T0 and T1, the
first interval containing a fact's author time decides it:

- a fact received by that interval's statement is eligible; authorization and the fold can still
  reject it;
- a fact authored in a closed interval but omitted from it is **clamped** by default: placed at
  the current watermark with its original author time kept for display, so offline work is never
  lost, only reordered. A contract may choose **reject** instead (ledgers, strict domains);
- a future-dated fact received early stays a candidate for its own later interval;
- a rewrapped envelope establishes timely inclusion only if a representation of the same original
  was selected.

**Equivocation.** Two valid conflicting statements signed by the **same epoch's committee** for the
same height stop advancement and become **equivocation evidence**, itself an assertion; the log's
rules can revoke the offending signer automatically. A pinned session never rewinds across a
conflict. Equivocation is distinct from **epoch supersession** during a liveness takeover (section
4.7), which fences an unreachable epoch without accusing a partitioned primary of cryptographic
equivocation.

**Availability.** A statement is evidence of membership, not of bytes. A settled read stays
pending until the selected originals are available and computed (and, for private domains,
opened with keys).

**Size.** The delta is a prolly-tree root, so statements stay small whatever the batch size, and
committees agree on the root. Today's 65,536-input and 8 MiB delta limits go away; fetch and fuel
limits still apply.

### 4.3 Fold order

A clock fixes *which* facts are in; a domain's **order** fixes the sequence its fold sees:

- **`authored`** (the default): `(authorTime, author, factId)`, exactly as today. Everything
  authored before the watermark is final: no rewind can reach below it. Above the watermark, a
  late earlier fact rewinds the suffix, as today. The default watermark lag is short (minutes,
  set per contract), because clamping means a long offline period costs order, not data.
- **`arrival`**: the order fixed inside each ordered delta. A sequencer fixes it trivially; a
  committee fixes it as part of agreement. Nothing rewinds after settlement. Two offline devices'
  edits are ordered by when they reconnect. Suits queues and workflows.
- **Order programs:** today's pinned interpreters (`order-key`, `append-only`, custom `derive`,
  `proposalOrder`) remain as pinned order-stage programs per domain. Private group subsequences
  still merge around public anchors; the anchors are the links.

The watermark lag (how far `throughMs` trails the clock's time) is a contract setting: a short
lag gives fast finality but rejects or clamps more offline work; a long lag keeps a longer
revisable window.

### 4.4 Domains, links and authority

Domains are disjoint (section 3.4), and each domain has exactly one clock at a time. A log can
therefore run several regimes at once: an open, sequenced default domain for notes and chat, a
Tendermint-settled `ledger` domain, a team-sequenced private group.

**The authority domain.** Public assertions form the authority domain, with its own clock (by
default the sequencer). Service ingress, routing and thin-client proofs use positions on this
clock.

**Links and exact committed dependencies.** Every statement's `links` commits the exact dependency
cut for its batch: the authority statement plus any activated local-domain view cuts and imported
source-log positions (sections 6.3, 8.2). Within a domain, order is total; within a single
settlement batch, facts apply in deterministic delta order so each fact observes authority
assertions applied by earlier facts in the same batch. Historical settled commands always replay
against the exact dependency cut committed at their height (if evidence for a committed dependency
is missing, evaluation stays pending rather than substituting an older or newer local cut). Across
domains, order is the partial order the links define. The fold of a domain reads authority at one
of two positions, chosen in its contract:

- **Linked** (default for sequenced domains): authority at the linked authority position. The
  domain's finality for authority answers is the authority clock's finality.
- **Co-settled** (default for committee domains, matching today, where every scope's committee
  settles the public control ops): the committee validates and settles **authority statements**
  in its own deltas, and `can` inside the domain is evaluated at the latest authority statement
  the committee settled. Order is therefore the same as on the authority clock; only the lag
  differs. The committee refuses an equivocating authority clock, so a BFT ledger never accepts a
  forked authority from a weaker party.
- **Co-settled, censorship-resistant** (opt-in): the committee may also settle authority facts the
  authority clock has not yet sequenced, applying them in committee order. When the authority
  clock later sequences them, the domain keeps its own order. Answers in this mode name both
  positions.

A link must be fresh: a statement whose `time` exceeds its linked authority statement's `time` by
more than the contract's `maxLinkLag` is invalid. Both times are signed clock readings, so the
check is deterministic.

**No atomic writes across domains.** A fact's command parts belong to one domain; the kernel
rejects a fact that writes two (`cross_domain_write`). A fact's assertion parts go to the
authority domain and command parts to their domain, which is consistent because assertion parts
never depend directly on command outcomes. Domains communicate through **effects** and local view
imports (section 6.3): domain A emits an effect, and domain B imports it at A's settled position
under an import rule, the same mechanism as cross-log messages (section 8.2).

A log on one sequencer, the Tendriller default as briefed, has one clock and one domain per label: one total
order over everything, and trivial links.

### 4.5 Producing clocks: services and drivers

Clocks are produced outside the kernel. The kernel only verifies statements.

- **Sequencer:** the holder of the sequencer contract's key signs statements as facts arrive. The
  hosted service is the default holder; a home server, an agent or an always-on device can hold it
  instead.
- **Committees:** today's drivers, unchanged in substance: `attachConsensusDriver`, the Rust WASI
  reactor and native adapters around `raft-rs` and Malachite, the protocol safety journal, fenced
  signing, durable epoch readiness and old-signing closure. Their output is threshold signatures
  over the statement above. Blind committee members order ciphertext without keys.

Service roles are capabilities granted on-log, not properties of a server:

- **`sequence`**: be the committee of a sequencer contract;
- **`index`**: claim authority and checkpoint roots (section 7);
- **`store`**: retain facts and content (retention rules decide what);
- **`relay`**: forward live traffic;
- **`deliver`**: match notices to subscriptions (section 9).

**Performance paths are general.** Any participant holding these capabilities provides them, and
clients choose whose statements and claims to accept through ordinary rules. The hosted service
is the default holder, not a special case in the code.

### 4.6 Fresh reads

Local reads are always available and explicit. A **fresh read** is one clock primitive: obtain a
barrier position from the clock, then serve the read once the domain is applied up to it.

- sequencer: one request for the current position;
- Raft: ReadIndex plus the applied settlement watermark;
- Tendermint: an ordered, invocation-bound read challenge.

Without quorum or connectivity, a fresh read stays pending; local read semantics never change.

### 4.7 Failover and takeover

Committees tolerate faults inside their protocol. A single sequencer cannot, and today a dead
single authority can never sign the terminal commit its successor needs. Every contract therefore
carries a **takeover clause**:

- **Governed takeover** (immediate): M-of-N named principals, for example the page's
  administrators, sign a successor epoch at the last height they have verified, naming a new
  committee. This is a deliberate decision, available at any time.
- **Timed takeover** (automatic, opt-in): after a locally observed period `T` with no statements
  (there is no global on-log wall clock; `T` is a signer policy, not an on-log proof), a named
  standby (another service, or an agent) may sign the successor epoch alone. `T` is long by
  default (hours), so a slow or briefly partitioned sequencer does not trigger it.
- The takeover statement is verified by the clause's own rule against the pre-takeover authority
  state, not by the old committee, and it bumps the epoch: every verifier that has seen it fences
  and ignores old-epoch statements above the takeover height.

**Revocation fences, competing takeovers, and committee restrictions:**

- **No self-resurrection of revoked recovery authority:** revoking a recovery principal (standby
  or administrator) advances a monotonic **recovery fence** in the authority domain. Any verifier
  that has already observed a valid statement advancing the recovery fence (or revoking signer `S`)
  **rejects** any takeover signed by `S` anchored at an earlier height. Timed single-signer
  takeover is therefore limited to clients that never observed the revocation before partitioning;
  logs that cannot accept that risk use intersecting M-of-N governed takeover or committees.
- **Competing takeovers:** two valid conflicting takeover statements anchored from the same
  pre-takeover epoch halt advancement as a **takeover conflict** (never silently resolved by
  arrival order), requiring a higher-threshold governed recovery or out-of-band pin.
- **Committee finality protection:** committee contracts (Raft or Tendermint) that release
  irreversible effects **prohibit** any weaker recovery path from superseding a certified prefix;
  governed recovery is permitted only if the committee is permanently dead and strictly at or
  above the highest certified height.

**Supersession vs. equivocation, and what a split brain can and cannot do.** A returning or
partitioned old sequencer can keep signing for clients that only talk to it. It cannot forge or
lose facts, which are signed by their authors; facts it sequenced above the takeover height are
simply re-sequenced in the new epoch when those clients reconnect. What it can falsify is
**finality** above the takeover height for the clients it isolated. Once a valid takeover epoch
activates, old-epoch statements above the takeover height are marked **superseded** and a
returning primary must join the new epoch rather than continue. They are **not** treated as
slashable cryptographic equivocation (which requires two conflicting statements *within the same
epoch*), so a network partition or premature standby cannot falsely frame and auto-revoke an
honest primary. Therefore:

- outcomes final under a single sequencer are labelled as resting on that sequencer's honesty and
  on non-takeover;
- a domain whose irreversible effects must not depend on one party uses a committee contract,
  which has no single point that can equivocate or be superseded by a partition.

A log with two services names an ordered standby list in the clause. A log with no standby can
still take over through its members, and at worst falls back to no contract (author time).

### 4.8 Offline and provisional answers

Offline authoring is unchanged. A device signs, evaluates locally in its domain's order and shows
the result as provisional. An outcome becomes final when a statement's watermark passes its author
time (`authored` order) or when a statement includes it (`arrival` order). If the final order
differs from the local one, the fold rewinds as it does today. "Provisional" means "above the
watermark"; "accepted" means settled.

## 5. One authority, in Datalog

### 5.1 The language

Authority, admission, key distribution, publishing rules, history selection and rate limits are
all written in one language: **Datalog** with:

- stratified negation;
- stratified aggregation (`count`, `min`, `max`, `sum`);
- deterministic **ordered ranking** (`rank` by position, for capped redemptions such as invite
  `maxUses`);
- **tumbling rate windows** (`floor(time / window)` with deterministic bucket expiry/GC for
  coarse, `O(1)` ingress rate limiting so authority state stays `O(active window)`, never
  `O(all history)`; application-level continuous token buckets with refill, variable costs and
  cooldowns remain in `chronolog/quotas` as a standard-library fold reducer/helper);
- clock comparisons;
- a fixed value model (scalars, bytes, canonical CBOR records with typed field access) and a small
  set of pure builtins (`attests(issuer, payload)`, `derives(drv, output)`, caveat checks, and
  pinned-suite verification hooks such as MLS commit/exclusion validation).

Its **surface syntax follows Biscuit's** authorization language (facts, rules, checks, with
explicit scoping of whose facts a rule trusts), with Zanzibar-style relation tuples as the data
model. Its useful properties:

- it always terminates;
- it can be indexed;
- it can be maintained incrementally as facts arrive (semi-naive evaluation);
- every conclusion has a **provenance**: the facts that derived it.

**Base relations** come from assertions. Examples:

```datalog
grant(Issuer, Subject, Capability, Resource, Caveats, From, Until).
revoke(Issuer, GrantHash, From).
member_attestation(Issuer, Device, Account, IssuedAt, Expires).
statement(Statement, Contract, Epoch).
signs(Signer, Statement).
settles(Statement, Domain, Height, From, To, ThroughMs, Delta).
claim(Signer, Derivation, Output).
seal(Capability, Resource, From).
binding(Topic, Program, From).
cost_schedule(Domain, Schedule, From).
release(Branch, Tree, From).
```

Imported relations come from views (section 6) and from other logs (section 8). Alongside `can`,
the authority derives **`fuel_budget(Principal, Topic, Budget)`** (section 6.5), governing
per-invocation fuel caps, `unmetered` allowlists, tumbling fuel quotas, and prepaid gas-limit
checks.

**Rule sets** are content. A log binds rule sets with register assertions under the
`bind:rules` capability. Seals can freeze them.

Today's presets become rule sets: `attestedAdmission`, `openAdmission`, `multisigAdmission`, the
history admission kinds and consensus verifiers (section 4.1), `defineReducer` capability checks,
branch read rules and builder trust.
`createAdmission` hooks become rules.

For the rare policy that Datalog cannot express, a rule may call a **predicate program**: pinned,
pure and fueled, memoized by its inputs as a derivation. The authority marks every answer that
depended on one, so a service can refuse to evaluate them, or charge for them.

**Imports are base relations at a position.** A relation imported from another log or domain is a
snapshot at a named settled position, never a live recursive dependency. Recursion over imported
relations is ordinary recursion over that snapshot, and two logs importing from each other cannot
form a cross-log fixpoint: each import names a position of the other that cannot depend on the
importer's later state.

**Ingress profile.** The compiler classifies every rule as **incremental** (its maintenance is
`O(|affected derived tuples|)` through indexes and maintained aggregates, bounded by ingress
fan-out and fuel limits — not scanning base relations, though high-fan-out revocations of large
delegation subtrees still do work proportional to affected derivations) or **scanning**. Rules used
at ingress, in `can` checks a service performs, and in thin-client proofs must be incremental, and
proof-producing negation (`NOT EXISTS`) must target an exact-key lookup or a committed projection;
the compiler rejects rule sets that violate either constraint. Scanning rules remain available in
folds and claims.

### 5.2 The evaluator: SQLite/Ascent evaluation with prolly-tree roots

The authority separates **evaluation** from **authenticated commitment**:

- **General evaluation on SQLite-CAS:** the authority does not bring a new general-purpose engine
  to the trust root. Custom rule sets run on the deterministic, fuel-metered **SQLite-CAS** that
  already executes application SQL:
  - **Relations are SQLite tables**, base relations filled from assertions, derived relations
    maintained by rules. View-exported application relations (section 6.2) join directly against
    them in the same engine.
  - **A pinned compiler** turns a rule set into SQL: one statement per rule and stratum,
    `NOT EXISTS` for stratified negation, `GROUP BY` for stratified aggregation, window ranking for
    ordered `rank`, recursive CTEs for linear recursion, and a semi-naive fixpoint driver for
    non-linear recursion.
  - **Incremental maintenance follows DBSP**: relations are Z-sets (rows with integer weights),
    each rule has a derived delta query, and a new or retracted fact propagates as weighted deltas.
    Retraction is the same operation as insertion, with negative weight. Recursive strata use
    delete-and-rederive (DRed) within the stratum — note that recursive deletion runs on the
    **primary sequenced hot path** as well as under author-clock rewind, because inserting a
    `revoke` fact retracts `active_grant` tuples via `NOT EXISTS` and must retract transitively
    derived `can` tuples.
  - **Retraction is bounded.** Under a contract, everything below the watermark is final, so base
    facts below it never rewind (only new assertions such as revocations retract derived tuples).
    The evaluator keeps a snapshot of its relations at the latest watermark and, when a window's
    revisions would cost more than recomputing the window, recomputes from that snapshot instead.
  - **Fuel** covers the whole evaluation, because it is SQLite work.
- **Native and WASM jet (Ascent):** the standard rule sets (the admission presets, history
  admission kinds, publishing and builder rules) also compile ahead of time to Rust with
  **Ascent**, built to pure WASM and native code, equivalence-tested against the SQL path. On
  Cloudflare Workers, the Log Service Durable Object runs statically bundled Ascent jets over
  native DO SQLite + prolly-tree chunks (avoiding double-SQLite WASM overhead on cold wakes) and
  **fails loudly** with an explicit unsupported-ruleset error if asked to evaluate a non-jetted
  custom rule set or predicate program; Node/native service participants run the full SQL/DBSP and
  dynamic WASM path.
- **Canonical prolly-tree commitment:** at each settled authority height, both the SQL/DBSP
  evaluator and the Ascent jet commit proof-relevant base and derived relations into the **same
  canonical prolly tree**, producing `authorityRoot`. Because prolly trees are content-defined and
  history-independent, every indexer computes the exact same `authorityRoot` regardless of whether
  it used SQLite or Ascent, regardless of transaction batch size, and regardless of deletion
  history.
- **Historical `@ position` queries:** retaining CAS-shared prolly-tree snapshots
  (`authorityRoot @ height`) lets linked domain folds, replays and cross-log imports query
  `can(...) @ position` at arbitrary historical heights simultaneously without perturbing tip DBSP
  state.
- **On-demand provenance (out of hashed state):** hashed authority relations store pure tuple sets
  only — no provenance columns enter `authorityRoot`, eliminating provenance storage bloat and
  canonical-derivation-selection drift. When a thin-client or cross-log proof is requested, the
  indexer reconstructs a minimal deterministic provenance proof on demand via top-down search over
  the indexed relations at that height.

A small reference interpreter, written directly from the specification, checks both the SQL/DBSP
path and the Ascent jet in differential tests on generated rule sets and fact histories —
including **resource-exhaustion boundary parity** (identical accept/exhausted outcomes under tight
fuel limits via logical `UsageVector` parity across SQL, native jets, WASM jets, cold starts and
warm caches).

### 5.3 One query

Every check uses one query:

```text
can(principal, action, resource) @ position
```

| Caller | Form |
| --- | --- |
| reducers | `ctx.can(action, resource)` |
| SQL | `chronolog_can(action, resource)`, usable in RLS |
| services | ingress, routing, serving, retention, delivery |
| sync | which labels a peer receives |
| signals | who may send on a topic |

Each answer carries:

- its position, and the cut of any view it used;
- its **enforcement kind**: `cryptographic` (signatures, key possession) or `service` (an honest
  service is assumed, for example branch read rules on a public tree);
- its **provenance proof**.

Making enforcement explicit is a privacy feature. The Paranoid preset refuses every
`service`-enforced path.

### 5.4 Proofs for thin clients and other logs

An authority answer at position N can be checked without history:

1. The supporting facts from the on-demand provenance, each signed.
2. **Non-membership proofs** for negated atoms (for example, "no revocation of this grant up to
   N"), against the prolly-tree relation index.
3. An **authority root** (`authorityRoot`) at N, claimed by an `index` principal the verifier
   trusts.

Proof-relevant relations are committed into canonical **prolly trees** keyed by their declared
proof key (for example, `revoke` keyed by grant hash). Because prolly trees are content-defined
and history-independent:

- every proof-relevant relation declares its **proof key** (an ordered canonical tuple) and its
  keying mode in the rule set:
  - **hash-keyed** (`H(domain_sep || key)`, the default for exact-match lookups and privacy-sensitive
    relations such as revocations, accounts, or invoice IDs): an absence neighbour proof brackets
    two opaque 256-bit hashes, disclosing zero plaintext identifiers;
  - **order-keyed** (for relations that intentionally support range queries): an absence neighbour
    proof brackets the two adjacent keys in sort order;
- an **inclusion proof** is the prolly-tree Merkle path to the entry (with per-entry leaf hashing
  and blinded sibling hashes, so no neighboring values are disclosed);
- an **absence proof** is a neighbour proof against an exact-key or committed projection (enforced
  by the ingress-profile compiler for proof-producing `NOT EXISTS`);
- the prolly-tree chunking and key encoding are fixed in the specification — completely decoupled
  from SQLite's internal B-tree page format, freelist state or transaction batching — so the SQL
  path and the Ascent jet produce bit-identical `authorityRoot`s;
- a tiny pure-JS **prolly proof verifier** checks inclusion and absence proofs in kilobytes of
  code without running SQLite or WASM.

**Trust is in the core model.** A thin client that checks a proof against an index root trusts the
principal that claimed the root for **inclusion completeness** (that no relevant revocation, seal
or binding change was omitted). Because a dishonest root could suppress a revocation and accept a
malicious code binding, thin clients may verify authority roots asynchronously in the background
(or set the Data Path axis to Hardened to refuse service-claimed roots altogether). That is the
same trust choice a checkpoint asks for, governed by the client's own rules.

### 5.5 Membership without anyone online

Self-admission is the normal path:

1. The log's rules say: "a device attested by issuer H for account A, joining within the
   attestation window by the authority clock's `statement.time`, holds the account's member roles".
   Under an author clock (no sequencer), attestation self-admission is disabled or strictly
   bounded so a self-admitting device cannot backdate its join before a concurrent revocation or
   hardening change.
2. The device signs a **join** assertion carrying the attestation.
3. The sequencer settles it at position N and checks freshness against `statement.time`. Membership
   is final at N. No agent or member is involved.
4. **Keys** come from boxes sealed in advance:
   - an owner's passkey **keyring**: boxed at each rotation using public keys only;
   - a **recovery credential**: Personal Home;
   - an **invitation capsule**: a grant plus boxes to the invitee's key.
   The device opens the box and asserts boxes to its own wrap key.
5. Without any box, the device is a member without keys until a key holder comes online, as
   today, minus the admission round trip.

**Removal** at position M is final at M. The sequencer rejects the device's later facts **at
ingress** and closes its connections. Authority is evaluated at the settled position, so a
removed device's offline work that arrives after M is rejected even if it was authored earlier.
That is the default under a sequencer; a log that wants to honour such work can instead
authorize commands at their author time, provided it is above the watermark.

**Rotation:** a removal rule requires a rotation assertion from a key holder (verified by lockbox
absence in Datalog for flat/TreeKEM groups, or by the pinned MLS suite for MLS commits). Until it
exists, the sequencer rejects writes to the affected groups under the exposed epoch. The epoch is
visible in default fact metadata, so the check is a lookup; when an honest offline device
reconnects with edits encrypted under a superseded epoch, the client automatically fetches the new
epoch key, re-encrypts (rewraps) and re-submits them so honest offline work is not lost.

**Hardening and downgrade guard:** hardened admission is a rule-set choice: require a keyring box
(intermediate hardening), or require a member co-signature or M-of-N (Paranoid, no keyrings).
The default governance rule set also enforces a **downgrade guard**: weakening any hardened trust
axis (section 10) requires an owner-account administrator whose recorded attestation carries
`subject: 'device'`, so a compromised admin agent cannot silently downgrade a hardened log.

### 5.6 Delegation across logs

A principal can be another log:

```datalog
can(P, write, Doc) :- imported(TeamHome, member(P)), project_doc(Doc).
```

Here the rule maps another log's `member` relation to this log's capability.

The evidence is the source log's provenance proof, plus an authority root at a source position.
That covers:

- Team Home to subsidiary page;
- Personal Home to device;
- 2-hop Team Home to Personal Home to device.

Freshness is explicit: "as of the source's position N". A newer root that shows a revocation
revises dependent capabilities. Sensitive rules can require a maximum staleness.

### 5.7 Privacy of the authority graph

Public assertions show the service who holds what, as public `$admission` does today. Any
assertion can instead be labelled, and is then evaluated only by holders. The service enforces
only what it can see. An answer that depends on labelled facts reports itself as not
service-enforceable.

## 6. Folds and views

### 6.1 Folds

Application state is folds, unchanged in substance:

- reducers in QuickJS-NG or pure WASM;
- SQLite-CAS with FTS5 and `sqlite-vec`;
- the standard library, extended with **Automerge** (pure WASM) as a reducer package for rich
  documents beyond `chronolog/text`;
- fuel and stack limits (section 6.5);
- atomic in-app reducer upgrades via the built-in **`upgrade(topic, newProgramHash, migrationInput)`**
  command (authorized by `can(author, bind, topic)` and `NOT seal(bind, topic)`), which loads the
  new program, runs its migration and domain-local **`verify(before, after, tx, ctx)`**
  postconditions inside one fold transaction, and commits or rolls back binding and state together
  so no intervening command ever observes incompatible code and state;
- effects with stable identities;
- `simulate` and guarded preconditions.

A domain's fold consumes its commands in a **total order**: by default authored order with the
clock's watermark for finality, or arrival order or an order program where the domain chooses it
(section 4.3). Application code therefore keeps a single, chronological sequence to reason about,
with rewind, `simulate` and preconditions working as today. The fold reads program bindings and
`can` answers from the authority at the linked or co-settled position (section 4.4).

### 6.2 Views

A **view** is a named, pinned, pure read of one domain at a cut: the counterpart of an
Ethereum view function. Views are the only read interface to fold state:

- **for applications:** what `defineQuery` does today;
- **for the authority:** views export relations, for example `project_role(Project, Actor, Role)`;
- **for other logs:** mounts and observations are views read at a cut, with evidence;
- **for notifications:** notification views compute notices (section 9).

Views come in two kinds:

| Kind | Example | Verified by |
| --- | --- | --- |
| **Lookup** | a keyed SQL table exported to a prolly tree, or a domain's built-in `outcome` view | a prolly-tree inclusion or absence proof against a claimed view root: a few kilobytes, verified in pure JS without SQLite WASM, with per-entry leaf hashing and blinded sibling hashes so neighboring rows and SQLite freeblocks are never disclosed. |
| **Computed** | a join, an aggregate | replay, or a claim (section 7) |

Every domain exports one built-in lookup view: **`outcome(FactId, PartIdx, Status, Usage)`**,
recording whether each settled command part was accepted or rejected together with its
deterministic `UsageVector` (section 6.5, recorded even on `vm:fuel_exhausted` rollback). Policies
that gate an authority decision on a command outcome read `outcome` (or an application-exported
lookup view) at the domain's last verified cut (section 3.2).

Applications should export authority-relevant data as keyed lookup views (maintained as prolly-tree
projections alongside SQLite-CAS at commit — the same prolly structure used for authority roots,
fact sets, and 3-way SQL state merges). This is how SQL extends the global authority system instead
of competing with it: the application keeps its roles in SQL, a lookup view projects them into a
prolly tree, rules reason over them, and RLS asks `chronolog_can`.

### 6.3 Stratification

The rule that keeps authority evaluable and free of cycles:

- **Inside** the fold of domain D, `can` may use view relations over D's **current working
  state**. Order exists there, so nothing is circular.
- **Everywhere else** (services, other domains, other logs, thin clients), view relations come
  from the **exact verified cut committed in the statement's `links`** strictly before the
  position being decided: a cut whose inputs are settled and whose computation is verified
  (section 7). Every replica therefore evaluates the same command against the exact same view cut
  regardless of local network arrival order; if evidence for the committed cut is not yet
  available, evaluation stays pending rather than substituting a different cut. Each answer names
  that cut.

View-backed authority outside the fold is therefore as fresh as the latest verified cut. That cost
is explicit, not hidden, and it is kept small by **claim cadence**:

- for public domains, the service's `index` role claims the state root at every statement, so the
  lag is the statement interval (seconds);
- for private domains, any online key holder claims opportunistically when it has computed a
  settled cut. Its fold is already done, so a claim is one signature;
- rules may require a maximum lag (`maxCutLag`), and answers report the lag they had.

**Reading another domain of the same log** is a local import: `ctx.import(domain, view, args)`
returns the view at that domain's latest verified cut linked from the reader's position. It needs
no cross-log evidence, because the same participant holds both domains. This keeps domain
isolation without forcing applications through effects for plain reads.

### 6.4 Stability

Two kinds of evidence are kept apart. **Settlement** certifies inputs: which facts are in a cut.
**Claims** certify computation: what those facts produce (section 7). A stable result needs both.
Today's stability levels carry over, stated per domain and per answer:

| Stability | Requires |
| --- | --- |
| `provisional` | local evaluation; above the watermark, or no contract |
| `membership` | the inputs are settled; future interpretation dependencies may still change meaning |
| `prefix` | settled inputs, a prefix-stable order (`authored` with a time primary, `arrival`, `append-only`), complete computation, and a **closed environment** |

A domain declares `environment: 'on-log'` to close its environment. Then every external input is
refused unless it is itself settled and verified: observations and mounts (as today), and also
cross-log authority imports (section 5.6) and view-backed rules over other domains (section 6.3).
Answers that used an unsettled import drop to `membership`.

`settledReadView` captures a domain's settled frontier, included facts, bindings and computed view
together, as today. Every `prefix` answer also carries the **contract's fault model** (for
example, fault-tolerant BFT/Raft committee finality vs. single-sequencer finality conditional on
sequencer honesty and non-takeover, section 4.7). **Irreversible effects** are released only from a
`prefix` capture meeting the release program's required fault model, by a sealed release program
in the same domain, as `createSessionEffects` requires today.

### 6.5 Sovereign fuel and gas policy

Fuel and gas policy is on-log and sovereign, structured in three layers so a log can scale from
Tendriller's default free-app caps to full smart-contract gas economics **without double-wrapping
the runtime**:

1. **Fixed resource counters + declarative `CostSchedule` (the native `FuelMeter` jet):**
   The runtime (`QuickJS-NG`, `chronolog:wasm`, `SQLite-CAS`, prolly trees, and host bridges)
   tracks a small, fixed deterministic **`UsageVector`**:
   `{ wasmOps, jsTicks, sqlSteps, pageReads, pageWrites, casBytes, bytesHashed, sigVerifies }`.
   An on-log register (`cost_schedule(Domain, Schedule, From)`) binds a declarative integer weight
   table (~12 weights plus WASM opcode-class weights). At invocation start, the kernel passes the
   active `CostSchedule` into the single native/WASM **`FuelMeter` jet** (`remaining -= count *
   schedule[kind]`): native speed, zero extra VM layers, and instrumented WASM modules are cached
   by `(moduleHash, wasmWeightTableHash)`. Native jets (such as ML-DSA-65 or Ascent) charge the
   exact same logical `UsageVector` units as their pinned WASM counterparts, preserving bit-exact
   fuel parity across platforms. Weighting `pageWrites` and `casBytes` gives native storage-growth
   gas without extra runtime machinery.
2. **Budgets and quotas (`fuel_budget` in Datalog):**
   The authority derives `fuel_budget(Principal, Topic, Budget)` using the same rules as `can`:
   - *Default apps:* constant per-domain/per-topic `maxFuel`, plus an optional `unmetered`
     allowlist (cleared and sealable under Paranoid mode).
   - *Role and quota apps:* per-role tiers or tumbling-window fuel caps
     (`sum(Fuel : used(P, Bucket, Fuel)) <= WindowCap`).
   - *Prepaid smart-contract gas:* a command fact declares `gasLimit` and `maxFeePerGas`; rules
     check prepaid balance or paymaster sponsorship via a lookup view and cap
     `Budget = min(fact.gasLimit, domain.perFactMaxFuel)`.
3. **Optional `fee_policy` fold hook and per-statement gas limits:**
   Every executed command records its deterministic `UsageVector` (and `totalFuel`) in the
   built-in `outcome` view — including when it aborts with `vm:fuel_exhausted` (state mutations
   roll back cleanly, while `totalFuel == Budget` is preserved so failed commands cannot run for
   free). A domain that wants sovereign fee economics (EIP-1559 dynamic base fees, separate CPU
   vs. storage pricing, paymasters, fee splits to sequencers/committee/treasury, and a
   `perStatementMaxFuel` block gas limit) binds an optional pinned **`fee_policy` hook** inside
   its domain fold that runs once before (escrow + block limit check) and once after (exact debit
   from `UsageVector`, unused-gas refund, fee credit) each command.

**History safety, seals and local verifier ceilings:** because `cost_schedule`, `fuel_budget`
rules and `fee_policy` bindings are on-log registers, historical cuts always replay under the
schedule active at their position, and seals can freeze a domain's gas schedule, metered mode or
fee curve. Separately, every service and foreign verifier enforces its own local safety ceiling
(`verificationMaxFuel`), refusing loudly to execute or sequence a log whose `unmetered` policy or
`perStatementMaxFuel` exceeds what that node is willing to run.

## 7. Derivations: the bridge down the cost ladder

A **derivation** is a memoized pure function: `hash(function, inputs, params, limits) → output`.
A **claim** is the set assertion `claim(signer, derivation, output)`. Derivations exist to turn
expensive results into cheap facts:

| Result | Derivation | Becomes |
| --- | --- | --- |
| a fold's state at a cut | checkpoint | a claimed state root, used for catch-up |
| the authority's relations at a position | index | a claimed authority root, used for thin proofs |
| a computed view at a cut | view result | a claimed relation, which rules can import |
| a build (content in, content out) | build | a claimed output tree, memoized forever |
| a fork's initial state | fork bootstrap | a claim over the parent's settled cut; forks are O(1) when the claim is accepted |
| re-encrypted ciphertext | rewrap | new ciphertext for current readers |

A checkpoint is a claim about the computation of a **settled** cut: settlement says which facts,
the claim says what they produce. The two are signed by different principals for different
reasons and are never substituted for each other.

**Verification is the consumer's choice,** stated in its rules:

- replay;
- M-of-N claims from trusted signers;
- a step-proof challenge.

A disagreement produces a **challenge** assertion. A confirmed verdict produces a **sanction**:
a revocation of the signer's `claim` capability.

**Builds have no special role.** A release is a register assertion pointing at a tree. Whether a
branch requires a verified build is a rule:

```datalog
servable(Branch, Tree) :- release(Branch, Tree, _), claim(B, Drv, Tree), trusted_builder(B).
```

Checking it is a lookup, so a service can enforce "serve only reproducibly built trees" cheaply.

This replaces the state snapshot bundle, the control snapshot, admission and notary
checkpoints, replay outputs, replay states, replay steps and fork bootstrap formats with one
record and one verification path.

## 8. Imports and forks

Cross-log communication, cross-log control and forking are one subject: one log using what
another log settled. Today they are separate mechanisms (observations, mounts, the outbox,
`$authority` delegation, witnesses, page forks, SQL branches, tryouts, template upgrades), each
with its own evidence and limits, and delivery between logs is manual. The redesign reduces them
to **imports** and **forks**, both defined on-log.

### 8.1 What runs on-log

Nearly all of this is rules, contracts and pinned programs, evaluated by every participant:

| On-log (rules, contracts, programs) | Participant processes (outside the kernel) |
| --- | --- |
| export policies: who may import what (source authority) | delivering notices and evidence (`deliver`, `relay`) |
| import rules: what an import confers (target authority) | fetching content and proofs |
| verifying a foreign log's statements, by running that log's pinned contract verifier | producing claims (evaluating derivations) |
| following, merge acceptance, fork policies | consensus drivers producing statements |
| joint facts across logs (section 8.6) | |
| cross-log links and their staleness bounds | |
| the saga library for logs on different clocks | |

Verifying another log needs nothing but content: its genesis, its contract (a pinned rule set),
its statements and the evidence. Every participant can check every import itself.

### 8.2 Imports

A log imports one of three things from another log, always **at a settled position** of the
source:

| Import | Replaces | Evidence |
| --- | --- | --- |
| **Relations** (authority) | `$authority` delegation; Team Home, Personal Home | provenance proof plus the source's authority root at the position |
| **View results** | observations, mounts, witnesses | the source's settlement statement, verified computation, and a lookup proof |
| **Effects** (messages) | the outbox | the effect's stable identity in a source view, at a settled cut |

Two sovereign rule sets meet:

- **The source decides disclosure.** An export is a named view or relation with an audience:
  `can(Target, read, export(Name))`. Withdrawing an export is a revocation; retained evidence
  can still prove it existed.
- **The target decides meaning.** An import rule maps imported tuples to local conclusions, for
  example `can(P, write, Doc) :- imported(TeamHome, member(P)), project_doc(Doc).`

**Evidence is the target's choice,** stated in its rules:

- **Lookup proof** over a claimed prolly-tree view or authority root: a few kilobytes of Merkle
  path nodes with per-entry leaf hashing, hash-keyed exact-match entries (for sensitive
  identifiers, section 5.4), and blinded sibling hashes, verified in pure JS without SQLite WASM.
  This is true **selective disclosure**: sharing "Alice is a member" or "invoice 42 is paid"
  reveals nothing else — no adjacent plaintext identifiers, no adjacent rows, and no SQLite page
  freeblocks. The target trusts whoever claimed the root, and answers name that principal. By
  default the target trusts the **source's own `index` principals**: a target that imports a log
  already trusts its governance, so trusting the indexers that governance appoints adds no new
  party. Stricter rules can require M-of-N independent indexers, or **spot-check replay**: the
  target replays randomly chosen intervals it is allowed to see, and a mismatch becomes a
  challenge and sanction against the claimer (section 7).
- **Replay** of the source cut: high assurance, and it discloses the source history the replay
  needs, as `full-replay` does today. The source's export policy must permit it.
- **Sequence proofs** (risc0) for the narrow statements they support.

**Positions, exact dependency commits and freshness.** Every import enters the target through an
ordered activation committed in the target statement's `links` ("source at settled position N",
section 4.4). Rules can bound staleness ("at most 10 minutes behind"), and a fresh cross-log read
uses the source clock's barrier (section 4.6). A newer source position (such as a later
revocation) enters via a subsequent activation and governs **future** target commands and live
views — it never retroactively reinterprets an already-settled target prefix whose committed
dependency was an earlier source cut. If evidence for a committed dependency cut is missing,
evaluation stays pending rather than substituting an older cut. In a domain with a closed
environment, only settled and verified imports are allowed (section 6.4).

**Cross-log links.** A fact may carry a link "after A@N": it is admitted only once the target has
A's settled position N. This gives causal order and read-your-writes across logs, with the same
staleness and equivocation handling as links between domains.

**Rules across logs.** Datalog rules can join relations imported from several logs ("member of
Team Home and assignee in the Project log"). Federated SQL stays for UI reads over several logs'
views.

**Delivery is push.** A target subscribes to an export's tag (section 9). The `deliver` role wakes
it on a new source position, and any holder of the evidence may forward it: the source, the
service, or a peer. No hand-run bridge (`followObservation`, `followParent`) is needed.

**Messages** are effects with stable identities. The target imports them into an inbox domain
under an import rule such as "accept `message` effects from `log:<source>` addressed to us".
Payloads reference content, so the outbox's batch and leaf limits go away. Delivery
de-duplicates by effect identity, as today.

### 8.3 Cross-log control

A log may choose to be governed in part by another log, through imports in its own rules:

- **Authority:** Team Home members are this page's writers; a Personal Home grants this device.
- **Code:** "my binding for topic X is upstream log U's latest release", with automatic following,
  an approval rule, or a delay.
- **Constraints:** "the organization's minimum policy applies here", for example a required
  trust axis or suite floor.
- **Coordination:** a Hub log's assignments drive session pages.

The controlled log stays sovereign: it chose the import, it can drop it under its own rules, and a
seal can make the choice permanent (an organization can require that at admission to the org).

### 8.4 Forks

A fork starts from a parent cut and a bootstrap derivation over it. Two base-cut modes cover both
durable shared forks and offline local speculation:

- **Settled and verified cut** (required for persistent, ephemeral, or shared forks): genesis
  names the parent's settled cut and bootstrap derivation.
- **Exact local cut, possibly provisional** (for in-memory/local offline `session.simulate`,
  `session.forkSql`, and no-contract logs): captures current locally materialized state including
  unsynced local writes without contacting a clock, sharing Merkle state with explicit provisional
  stability.

Every fork-like feature sits on three axes (plus its base-cut mode):

| Axis | Choices |
| --- | --- |
| **Scope** | the whole log, one domain, one topic |
| **Lifetime** | in memory, local, ephemeral (a tryout that expires unless kept), persistent |
| **Following** | none, all, or an import rule (for example only the code domain) |

| Today | As a fork |
| --- | --- |
| `session.simulate` | in memory, local cut, whole log, no following, discarded |
| `session.forkSql` | in memory or local, local cut, one topic |
| tryouts | ephemeral, settled cut, whole log |
| page forks, closed and open | persistent, settled cut, whole log, following none or all |
| template instances and upgrades | persistent, settled cut, following the upstream's code domain only |

Publication branches (`P~<branch>`) stay registers: they are views over one log's state, not
separate logs.

**Creation in O(1) for full-history forks.** Content is shared Merkle data, so a full-history fork
references the parent's state root and checkpoint claim instead of copying state. If the fork's
rules accept the claim, creation is instant; replay verification can run in the background if the
rules ask for it. (Clean/snapshot forks that strip deleted history perform a disclosure-scoped
reconstruction below, scaling with live state.)

**Retention follows references, not logs.** A persistent fork's genesis carries its own retention
facts for the parent root it starts from, charged to the child's own owning account/quota, so its
`store` principals keep that content alive independently of the parent. Stores count retention per
content root per owning log across all logs; deleting or expiring the parent removes only the
parent's references without letting a child fork block parent deletion or pin storage on the
parent's quota. A persistent fork becomes **durable** once one of its `store` principals confirms
it holds the parent root's closure; until then the UI shows it as pending. Ephemeral and in-memory
forks skip this step.

**Domain forks.** Non-default domains read only authority and their own topics, so one domain can
be forked cleanly: fork the ledger to try a migration, or fork the code domain to stage an
upgrade.

**Identity.** The signed origin chain stays: an origin commits the parent, the settled cut, the
bootstrap derivation and the child's effective genesis, and the fork may rewrite rules, keys,
bindings and seals for itself. Existing seals bind the parent only.

**Following** is an import rule plus a subscription, so it is automatic and covers control as
well as application data when the rule says so. Today's "the author must be a writer in the
parent's current membership" becomes an imported authority relation.

**Private forks.** Two explicit privacy modes:

- **Full-history fork (inherited epochs):** for forks meant to carry full prior history (such as
  cloning a private Git repository), a child group may **inherit** parent epochs: the child's group
  keys wrap the parent epoch keys it starts from, giving its readers (including future members
  added to the child) access to the shared historical ciphertext without re-encryption. Later
  parent rotations do not reach the child.
- **Snapshot / clean fork (disclosure-scoped reconstruction):** simply re-encrypting raw SQLite-CAS
  pages does **not** erase deleted parent secrets, which can persist in SQLite freeblocks,
  unallocated page space and FTS shadow tables. When a fork must share only permitted live state
  at the cut without exposing deleted parent history, removed topics, disallowed audit tables or
  sibling topics that shared the parent's group key, the clean-fork derivation **reconstructs**
  the permitted live schema, rows and FTS indexes into a fresh SQLite-CAS database, traverses only
  the child-permitted content closure, and encrypts that fresh state and closure under a new child
  epoch key (scaling with live state rather than O(1)).

**Template upgrades** become fork-following of the code domain. An unmodified downstream page
follows automatically. A diverged page gets an ephemeral domain fork with a three-way source
merge, shown as a preview, before the page adopts it.

### 8.5 Merging

Three merge modes, chosen by the destination's rules:

- **Provenance import** (today's): the destination re-signs selected operations, keeping the
  originals as provenance. Authors are never impersonated.
- **Union merge:** command facts may target a **lineage** or **fork family** instead of one log
  (section 3.2; authority assertions remain strictly `log`-targeted). Merging is then admitting a
  set of the original command facts: authors and author times are preserved, and the fold order is
  deterministic. The destination's rules alone decide admission, so a fact cannot enter a log whose
  rules do not accept it.
- **State merge:** a three-way merge of SQL rows between fork and parent, with conflicts surfaced
  to the application, following Dolt's design. Row differences come from queries over both states;
  logs that merge often export **prolly-indexed lookup views/tables** (section 6.2), whose diffs
  are cheap.

### 8.6 Atomicity across logs

- **Shared clock:** if domains in two logs share one settlement contract (the same sequencer or
  committee), a **joint fact** is settled at one position in both. Three clear modes (new
  multi-log coordination primitives; today's `ApplicationSpace` manages shared-device session
  leases rather than cross-log transactions):
  - **Admission-atomic:** acceptance depends only on each log's authority at that position, which
    every participant can evaluate (public authority, or labels it holds). Both logs accept or
    both reject, decided at settlement.
  - **Coupled fold execution:** when synchronous single-step execution across two folds is
    required, participants hold both domains' state and keys (hosted together via
    `ApplicationSpace` sessions sharing a clock) and run a coupled multi-domain transaction
    coordinator over them.
  - **Deterministic two-phase commit (mutually blind folds):** when acceptance depends on fold
    outcomes in logs whose participants do not share keys or state (a balance check in each log),
    a unique transaction ID triggers a **prepare** step in each log: emitting `ready` acquires a
    durable **reservation/lock** (preventing concurrent local spends between `ready` and `commit`).
    An ordinary authority rule commits the transaction irrevocably once both logs' `ready` views
    are settled and verified before deadline `K` on the shared clock; otherwise it aborts
    irrevocably at `K` and releases reservations. Progress (non-blocking completion) holds whenever
    the shared clock continues to advance.
  - A shared contract is governed jointly: its activation, and any takeover, must be accepted by
    each participating log's own rules.
- **Different clocks:** a standard **saga** library on-log: prepare, commit and compensate
  effects, with each step an import under the participants' rules. No atomicity is claimed, only
  eventual completion or compensation.

## 9. Notifications

Notifications are on-log, verifiable by recipients and blind to the service. There are two
sources and three delivery layers.

### 9.1 Sources

- **Intent notices** are computed by the **sender** at authoring time. The application's pinned
  **notification view** runs over the command input and produces notices, for example
  "mentions @review-pilot" or "assigned to Alice". For encrypted facts, Layer-2 opaque tags ride
  in a signed **outer notice header** (outside the ciphertext, bound to the fact hash, group epoch
  and pinned notification-view hash) so the blind deliverer can match tags without decrypting.
  Recipients recompute the exact pinned view version named in the header after decrypting (so an
  honest offline sender using an older notification view before an upgrade is never falsely
  flagged, and epoch rewraps re-bind the header). A notice that doesn't match is ignored, and the
  sender is flagged.
- **Outcome notices** depend on fold results, for example "your request was approved". A
  participant holding the domain emits them as **effects** after materialization, with stable
  effect identities, so a revised outcome retracts or supersedes them rather than duplicating
  them. Any device or agent with the keys can do this. A rule says which participants should.

### 9.2 Delivery layers

1. **Position wakeups** (always available, content-free): "new facts on log L, label G, after
   position N". These drive live UI refresh, background sync and agent wakeups.
2. **Opaque tags** (the default for targeting):
   - A notice names recipients by tag: `HMAC(notify key, selector)`, for example a handle, an
     account or a role.
   - The notify key is derived from the group's current epoch, so removed members cannot compute
     tags after rotation.
   - **Epoch-rotation wakeup fallback:** because rotating a group epoch changes every derived tag,
     every epoch rotation emits a Layer-1 position wakeup to subscribed devices and agents so
     sleeping Web Push clients and offline agents wake once, sync the new epoch key, and
     re-register their new tags rather than deadlocking silently.
   - Subscribers register the same tags in **subscription** assertions, sealed to the `deliver`
     principal.
   - The deliverer matches tags without learning what they mean. It can see recipient fan-out and
     that a tag recurs; **Hardened Metadata (Paranoid)** therefore disables Layer-2 opaque tags and
     uses Layer-1 position wakeups only (section 10).
   - Sending notices is the capability `notify`, with Datalog rate limits.
   - A wrong notice is **provable**: the notification view is pinned and the fact is on the log, so
     any holder of the label can recompute it. A recipient asserts `bad_notice(fact)` evidence,
     another holder can confirm it, and rules revoke the sender's `notify` capability after K
     confirmed bad notices.
3. **Sealed previews** (opt-in content): a short payload encrypted to each recipient's wrap key,
   forwarded blindly to Web Push, an agent route or a socket.

**Effects for the Hub and agents:**

- `@handle` wakeups wake exactly the handle's subscribers and never its siblings, because tags are
  per handle, not per key.
- An agent's receive route is a subscription.
- "Notify on app-defined meaningful updates" is a notification view.
- The feature-specific service endpoints (hub streams, publication and setup watches, the MCP
  inbox) become subscriptions.
- Imports, fork following and template upgrades subscribe to the source export's tag, so new
  source positions arrive by push (section 8.2).

## 10. Trust axes and the Paranoid preset

Hardening is three independent axes. **Paranoid** is the preset that sets all three to hardened
(with explicit approval on Admission — no passkey keyrings). Agents and advanced users can set
each axis on its own. There is no separate "strict" mode: it was only the admission axis.

| Axis | Default (speedy) | Intermediate / Hardened (opt-in) |
| --- | --- | --- |
| **Admission:** who can become a member | service attestation, self-admitted | **Intermediate:** keyring box required. **Hardened (Paranoid):** member co-signature or M-of-N (passkey keyrings disabled) |
| **Data path:** what clients take on service trust | sequencer clock, service index and checkpoint roots, `service`-enforced read rules, hosted MCP, service-brokered connections | author or committee clock; replay or member claims only; `service`-enforced paths refused; hosted MCP refused |
| **Metadata:** what the service sees | author, author time, labels, sizes, opaque notification tags | encrypted outer envelopes hide author time (inner values kept for key holders) and use anonymous authors with mailbox tags; padding; no public branding; Layer-1 wakeups only (Layer-2 opaque tags off) |

**Axis interaction rules:**

- **Metadata + clocks:** Hardened Metadata hides `author` and `authorTime` on outer encrypted
  envelopes while preserving inner values for key holders' folds. Any blind clock ordering
  hardened-metadata partitions therefore uses `arrival` order (or causal links) rather than
  `authored` watermarks over outer `authorTime`. Public control assertions cannot simultaneously
  hide `author`/`authorTime` from a blind verifier and run an unsequenced author clock; under
  Paranoid, public control assertions either stay minimal with visible ordering fields or use a
  committee clock in `arrival` order.
- **Admission + Data Path:** combining Hardened Admission with the default (service-trusted) Data
  Path still relies on the service's claimed `authorityRoot` for revocation freshness unless
  clients verify authority locally (asynchronously or by hardening the Data Path axis).
- **Downgrade guard:** all three axes are governed and sealable on-log like everything else.
  Weakening any axis from hardened requires an owner-account administrator whose recorded
  attestation carries `subject: 'device'` (enforced by the default governance rule set), so a
  compromised admin agent cannot downgrade a hardened log.

## 11. Sync, boot and catch-up

### 11.1 One protocol

Facts and content are hashes, so there is one protocol over every transport (WebRTC, WebSocket,
HTTP).

**Sequenced catch-up:**

- "Facts after position N" in a domain, with settlement statements and their delta roots as
  integrity checks.
- O(new facts) with no fingerprinting.
- Assertions first, then commands for the labels the client may receive (`can`), then content by
  reference, pulled lazily as today.

**Set reconciliation:**

- For peer-to-peer links, a client's own unsequenced facts, and logs on the author clock.
- The algorithm is **Negentropy** (range-based set reconciliation, specified, with existing JS,
  C++ and Rust implementations), used as a library in the transport layer. It replaces sync-v3's
  hand-written range fingerprints.
- Ranges are always keyed by a **content-intrinsic key**: `(authorTime, factId)` (or `(0, factId)`
  when outer `authorTime` is hidden) — never by a local or sequencer-assigned position that the
  other peer may not hold, ensuring identical range boundaries on both sides. Sequenced catch-up
  uses position cursors above; Negentropy reconciles unsequenced sets.
- Where both sides hold the prolly tree of a set (section 3.1), they can instead diff the trees
  directly, which is cheaper for large, mostly equal sets.

**Live push** with per-link de-duplication, as today. Retention receipts become set assertions.

### 11.2 Boot

One round trip returns:

1. genesis;
2. the latest settlement statement of the authority domain and — when the caller is a returning
   authenticated principal (carrying a verifiable key/session proof) — the latest settlement
   statement of each readable domain and the prolly-tree authority proof for this principal at that
   position (an unauthenticated brand-new device receives public genesis and public authority state
   in RTT #1 and self-admits in RTT #2);
3. the **best acceptable checkpoint** for the client's rules, chosen with an index lookup:
   "newest checkpoint claim for this domain by a principal my rules trust";
4. facts after the checkpoint's position.

State pages load lazily.

### 11.3 Late earlier facts

A checkpoint covers a range of **positions**, not a time prefix. A fact that arrives late with
an early author time lands after the checkpoint:

- **Under `authored` order with a contract,** the fact is either above the watermark, and the
  rewind stays inside the revisable window above the newest final checkpoint, or below it, and is
  rejected or clamped. Checkpoints taken at the watermark are never rewound past. This is the
  average case, and it costs nothing extra.
- **Under `arrival` order,** the position is the order, so nothing is rewound.
- **Without a contract** (no watermark), the fact may order before the checkpoint's tail, and
  the client rewinds to an earlier checkpoint. `index` principals keep a **ladder** of
  checkpoints, roughly logarithmically spaced, so a rewind costs one more fetch.

### 11.4 Performance gates

These gates are optimization targets during development and release blockers at the cut, measured
against today's numbers in Chronolog's `PERFORMANCE.md`:

- cold open and warm open;
- round trips for boot and enrollment;
- catch-up on a 100k-fact log with a checkpoint 1k facts behind;
- authority checks per second on a service with a 10k-member roster, plus high-fan-out delegation
  revocation, `rank` updates, proof production and retained historical root overhead;
- a cold service wake (Durable Object) with no replay;
- convergence after a network partition.

## 12. The kernel, the service and packages

### 12.1 Building blocks we adopt

The rule: **pin whatever defines meaning; take implementations off the shelf where a proven one
fits.** Anything compiled to deterministic pure WASM can be pinned on-log and runs under
`chronolog:wasm`, with fuel metering, NaN canonicalization and the stack cap added
automatically. Things that only move bytes do not define meaning and stay ordinary libraries.

| Need | Building block | Role | On-log? |
| --- | --- | --- | --- |
| authority syntax | **Biscuit** language design | surface syntax for rules, facts and checks | the compiler is pinned |
| fold & custom-rule SQL | **SQLite-CAS** (ours) | transactional fold execution, general Datalog-to-SQL, fuel | yes |
| incremental maintenance | **DBSP** theory (Z-sets) + DRed | delta propagation with recursive retraction | yes, in the compiler |
| authority jet | **Ascent** (Rust Datalog) | statically bundled native & WASM jets for standard rule sets | yes, as a pinned jet |
| policy semantics | **Cedar**-style formal specification | precise, checkable semantics for the language | specification |
| authenticated sets, authority roots & lookup views | **prolly trees** | history-independent roots, selective-disclosure proofs & SQL diffs | yes |
| set reconciliation | **Negentropy** | sync over unsequenced sets (intrinsic-keyed) | no (transport) |
| group keys | **OpenMLS** (MLS, RFC 9420) | second group-key suite, sequenced by the clock | yes, as a pinned suite (client/Node) |
| rich documents | **Automerge** | reducer package | yes, as a package (client/Node) |

**Bundle partitioning & Workers execution:** heavy client/agent third-party WASM packages
(`OpenMLS`, `Automerge`) are never bundled into the Cloudflare Workers host. Workers ship the
statically bundled Ascent and cryptographic jets, core codecs and prolly verifier, **plus the
static `quickjs-ng` and `sqlite-cas.wasm` fold engines** (as today's hosted MCP participant already
uses) so Workers can execute ordinary public-domain folds/checkpoints and opt-in hosted MCP even
with all user peers offline. Because Workers forbid dynamic `WebAssembly.compile`, Workers **fail
loudly** when a log requires an unjetted custom rule set, predicate program, custom WASM reducer,
or unrecognized WASM crypto suite, with Node service participants providing the universal dynamic
WASM fallback.

**Requirements for pinning any third-party WASM:**

- built reproducibly, as a build derivation with builder claims, so the pinned hash can be checked;
- no threads, no SIMD, no imports for time, randomness or I/O;
- deterministic hashing (Rust's default `HashMap` seeds randomly; use a fixed hasher);
- a declared memory maximum and deterministic allocator growth;
- floating point only where NaN canonicalization makes it deterministic;
- an equivalence test suite against the specification or the module it replaces;
- dependencies vendored and locked (`Cargo.lock`, `package-lock.json`), updated only by an explicit
  reviewed change;
- a **determinism gate** in the build: the WASM validator rejects SIMD, threads and unlisted
  imports; a Rust lint forbids randomly seeded hashers; differential runs compare the WASM module
  with its native jet on generated inputs. A dependency that changes behaviour fails the build,
  and logs keep running the module hash they pinned.

### 12.2 The kernel

The **core kernel** (target under 4,000 lines) is:

- the fact and content codecs;
- signature checks through pinned suites and jet dispatch;
- the flow rule;
- height-stratified settlement statement verification and domain isolation;
- the fold engine (VM hosting, parameterized `FuelMeter` jet with `UsageVector`, optional
  `fee_policy` hook, rewind, replay, order programs and path-seal invariants);
- the view interface (including built-in `outcome` views and stability captures).

Three cleanly factored sibling engine packages sit directly beside it (combined core + engines
target under 8,000 lines, excluding the VMs and SQLite):

- **prolly trees** (canonical sets, authority roots, lookup-view projections, inclusion/absence
  proofs, diffs);
- **authority** (Biscuit-style Datalog parser, stratifier, Datalog-to-SQL/DBSP+DRed compiler,
  on-demand provenance search, Ascent jet bridge);
- **derivations** (memoized derivation evaluation, claims, challenges, sanctions).

Everything with a `$` today becomes relations, rule sets or standard programs. Consensus drivers
and engines stay outside the kernel: they produce statements, and the kernel verifies them.

### 12.3 The service

The Tendriller server splits by role. Every part is application-neutral and holds on-log
capabilities, not special powers:

| Service | On-log capabilities | Also |
| --- | --- | --- |
| **Identity** | `attest` (issues attestations as assertions) | OAuth, passkey broker, recovery storage, accounts and teams directory, billing, D1 account preferences (`default_paranoid`, participation index) |
| **Log service** | `sequence` (the default sequencer contract's committee), `index`, `store`, `deliver` | ingress checks through `can`; statements; the checkpoint ladder; fresh-read barriers; notifications; native DO SQLite + prolly-tree chunks + statically bundled jets |
| **Content mirror** | `store` | public content, retained ciphertext (keyed by public retention assertions), release trees allowed by `servable` |
| **Web front** | none | origin isolation, subdomains, custom domains, directory URLs, cached edge routing through `can` |
| **Relay** | `relay` | introductions, TURN credentials, SFU promotion |

**Cloudflare Workers + Node fallback:** on Cloudflare Workers, the Log Service Durable Object
stores its authority state in native DO SQLite alongside prolly-tree chunks (eliminating
double-SQLite WASM overhead on cold wakes) and executes statically bundled Ascent and
cryptographic jets for authority, while keeping static `quickjs-ng` + `sqlite-cas.wasm` available
for public-domain fold checkpoints and opt-in hosted MCP (so public JS/SQL applications keep
working and producing fresh checkpoints even when every user peer is offline). When a log binds a
non-jetted custom rule set, predicate program, custom WASM reducer, or unrecognized WASM crypto
suite, the Worker **fails loudly** with an explicit unsupported-capability error naming the
missing hash; a Node/native Log Service participant runs the full SQL/DBSP and dynamic WASM
fallback for those logs. Web Front reads cached authority/route projections from the Log Service
for low-latency edge routing, and Identity mirrors account-level preferences (such as
`default_paranoid` enforcement at genesis install and dashboard participation listings) in D1
without holding special on-log powers.

Hosted MCP remains a host-trusted participant: opt-in, and never described as blind.

### 12.4 Packages

Packages built on the session API, with no server code of their own:

- the Project Hub and session pages;
- tunnels;
- the starter bar, forks UI and template-upgrade flow (domain forks with a three-way merge preview);
- the saga library for multi-log workflows;
- branch switchers;
- the Git remote and `chronolog/source`;
- outbound connections (Tier A);
- agent requests.

Team authority is entirely the Team Home log's relations.

### 12.5 Translation table

| Today | New home |
| --- | --- |
| `$reducers` bindings | `binding` registers under `bind:<topic>`; labelled when private |
| `$seals` binding pins, rule freezes | `seal` facts (irrevocable negative capabilities) |
| `$seals` path seals, private seals | invariant assertions checked by the fold; labelled when private |
| `$admission` roles, scopes, invites, guardians, expiry, `logTargets` | grants, rules and caveats |
| `$admission` signal rules | `can(P, signal, topic)` |
| `$admission.schedule` (history admission) | contract epochs whose verifiers are selection rules |
| `$admission.consensus` contracts, settlement statements, epoch readiness | settlement contracts and statements (section 4), verified by rules |
| `$admission.activateConsensus` | contract activation for a domain |
| settlement scopes `public`, `log`, `group`, `topics` | domains: label defaults, the whole-log domain, topic domains |
| `settlement:cross_partition_write` | `cross_domain_write` |
| `attachConsensusDriver`, Raft and Malachite engines, protocol journals | unchanged drivers producing statements |
| ReadIndex, BFT read challenges | the fresh-read primitive (section 4.6) |
| `settledReadView`, `membership` and `prefix` stability | unchanged, per domain (section 6.4) |
| `executionEnvironment: 'on-log'` | a domain's closed environment, now covering authority imports |
| `createSessionEffects` release | release from a `prefix` capture in the same domain |
| `chronological`, `order-key`, `append-only`, `derive`, `proposalOrder` interpreters | domain order: `authored`, `arrival`, or a pinned order program |
| `ApplicationSpace` and joint settlement | `ApplicationSpace` for shared-device session leases; new multi-log joint facts (admission-atomic, coupled fold execution, deterministic 2PC with reservations, section 8.6) |
| atomic control and application changes in one op | one fact with command and assertion parts; built-in `upgrade(topic, newProgramHash, migrationInput)` + `verify(before, after)` inside the fold for atomic reducer upgrades; built-in `outcome` or application lookup views for outcome-gated authority |
| `$authority` grants, carry, controller rotation | grants and rules; controller rotation is root rotation under a threshold rule |
| host attestation and auto-admission by online members | `attest` facts plus self-admission (checked against `statement.time`) |
| keyrings, Personal Home recovery, invitation capsules | pre-sealed boxes plus grants |
| `$keys` groups, epochs, lockboxes, TreeKEM DAGs | group and box facts; DAG nodes are content; MLS as a second suite |
| member policies, declared groups, private groups | rules and facts under the group's label |
| rotation on removal, rotation debt, minimum write epoch | a removal rule requiring rotation (lockbox absence / MLS check); ingress check by epoch + client rewrap retry |
| `$publications` releases, routes, read rules, retain | `release` and `route` registers; `servable` and read rules (`service`-enforced); public retention assertions |
| private releases, confidential branches | labelled registers; ciphertext content; public retention assertions for the blind mirror |
| `$forks` | notices and inclusion grants; bootstrap claims; following as import rules; per-log retention |
| page forks, tryouts, `simulate`, `forkSql`, template instances | one fork primitive: scope, lifetime, following (section 8.4) |
| `followParent`, `followObservation` bridges | import rules plus subscriptions |
| cherry-pick, `mergeFork`, `includeHistory` | provenance import, union merge (command facts only), state merge via prolly-indexed tables (section 8.5) |
| upstream template upgrades | following the upstream's code domain |
| `$builders`, claims, challenges, sanctions | `claim` capabilities, challenge facts, sanction revocations |
| `$retention` | retention facts (per-log reference counted) |
| `$mounts`, observations, `$exports`, verified sharing, witnesses | view and relation imports at settled positions, with prolly-tree lookup, replay or proof evidence |
| outbox sender program, batches, `outbox-opening/v2` | effect imports into an inbox domain |
| `$authority` delegation | relation imports (section 8.2) |
| snapshots, checkpoints, replay formats | derivations and claims |
| coverage records, included-set digests | prolly-tree set roots |
| sync-v3, mailbox, host-sync coverage | one protocol (section 11): sequenced catch-up plus intrinsic-keyed Negentropy |
| `blindHostMode`, control replay, control snapshots | removed: a zero-key participant under the flow rule |
| `ctx.can`, `chronolog_can`, host role checks | one `can` (backed by prolly-tree `authorityRoot` snapshots) |
| quotas (`chronolog/quotas`) | Datalog tumbling rate windows with bucket GC for `O(1)` ingress rate limiting; `chronolog/quotas` retained as a standard-library fold reducer/helper for continuous token buckets, variable costs and cooldowns |
| hub streams, publication and setup watches, MCP inbox | subscriptions and notices (with epoch-rotation Layer-1 wakeup fallback) |
| strict mode, paranoid mode | three trust axes plus the Paranoid preset and device-attested downgrade guard |
| `genesis.limits.maxFuel`, `$reducers.unmetered`, `fuel-policy` | `cost_schedule` register + parameterized `FuelMeter` jet (`UsageVector`) + `fuel_budget` Datalog relation + optional `fee_policy` hook (section 6.5) |
| reducers, SQL, standard library, packages, WASM, signals | unchanged in substance |

## 13. Delivery: one cut, sequenced in phases

There is no incremental migration, no feature deferral, and no period where two mechanisms run
side by side. The **entire plan** — all eleven workstreams (a–k), including prolly-tree authority
and lookup proofs, DBSP+DRed and Ascent jets, OpenMLS, Automerge, union and 3-way SQL state
merges, joint facts and sagas, and Workers jets with Node fallback — is built in new packages and
switches over together in **one cut**.

To keep eleven workstreams converging without interface thrash, execution follows six strict
dependency-ordered phases with explicit exit gates:

### Phase 0: Acceptance suite & baselines (gate before any code)
- Turn every capability in section 1.2 into end-to-end tests at the CLI and browser-flow level
  with explicit observable contracts — including clean-fork deleted-secret byte scans, atomic
  reducer upgrade rollback on failed migration, revoked-standby takeover rejection, exact
  committed cross-log dependency replay, offline `simulate`/`forkSql` with unsynced writes,
  offline-peer public SQL + hosted MCP execution, and `chronolog/quotas` token-bucket burst tests.
- Record current performance baselines for every gate in section 11.4.

### Phase 1: Formal specification, reference interpreter & wire/prolly freeze (gate before implementation)
- Extend the formal models (`PartitionConsensusAndFastInterpreters.tla`, `ChronologCore.lean`) to
  cover domains, height-stratified authority verification, intra-batch order, exact committed
  dependency links, co-settlement, governed/timed takeover (revocation fences, competing
  takeovers, supersession vs. cryptographic equivocation, committee finality), Paranoid axis
  constraints, and the fold.
- Write the Cedar-style Datalog specification (value types, stratification, ordered `rank`,
  tumbling windows, DRed recursive retraction, exact-key `NOT EXISTS`, on-demand provenance) and
  implement the small **reference interpreter** directly from it.
- Freeze the canonical **prolly-tree** chunking, hash-keyed vs. order-keyed encoding, per-entry
  leaf hashing and neighbour-proof format.
- Freeze the fact codec (`target: log | lineage | family`, rejecting non-`log` authority
  assertions), signed outer notice header (bound to fact hash, epoch and notification-view hash),
  `suiteHash` bindings, `UsageVector` counter definitions, `CostSchedule` schema, settlement
  statement schema, and derivation record schema.
- Write every current preset (`attestedAdmission`, `openAdmission`, `multisigAdmission`, history
  admission kinds, branch read rules, builder trust, Paranoid downgrade guard) in the Biscuit-style
  Datalog language and validate them against the Phase 1 reference interpreter.
- Validate the OpenMLS deterministic no-RNG verification provider boundary before freezing the
  pinned crypto-suite interface.

### Phase 2: Substrate, authority, derivations, crypto & WASM builds (workstreams a, b, c, h, i)
Develop in parallel against the frozen Phase 1 specs:
- **a. Kernel & prolly trees:** codecs, prolly-tree engine (sets, hash-keyed & order-keyed
  authority roots, lookup views, proofs, diffs), the flow rule, domains and isolation,
  height-stratified statement verification, intra-batch ordering, the fold engine with
  parameterized `FuelMeter` jet (`UsageVector` + `CostSchedule`), optional `fee_policy` hook and
  `perStatementMaxFuel`, atomic `upgrade` + `verify(before, after)` transactions, order programs,
  path-seal invariants, built-in `outcome` views and stability captures.
- **b. Authority:** Biscuit-style parser and ingress-profile classifier; Datalog-to-SQL compiler
  with DBSP Z-sets and DRed recursive deletion; on-demand provenance search and prolly-tree root
  commitment; historical `@ position` snapshot queries; `fuel_budget` rules; Ascent jet compiled
  to WASM and native code; all standard rule sets.
- **c. Derivations:** records, claims, verification rules, challenges/sanctions, checkpoint ladder,
  rewrap and clean-fork reconstruction derivations.
- **h. Cryptography:** suites as pinned modules with jets (TreeKEM + OpenMLS); Workers loud-fail
  jet registry and Node dynamic WASM loader; rewrap; ruleset transitions.
- **i. Building blocks:** reproducible pure-WASM builds of Ascent jets, OpenMLS (deterministic
  no-RNG verification provider; native/browser RNG for authoring/keygen) and Automerge with
  builder claims and the determinism gate (section 12.1).
- **Phase 2 exit gate:** differential test suite green across the Phase 1 reference interpreter,
  SQL/DBSP+DRed and Ascent jet — verifying bit-identical `authorityRoot`s, proofs, and
  **fuel-exhaustion boundaries** on generated rule sets and histories (including high-fan-out
  recursive revocations and watermark rewinds); WASM determinism gates green.

### Phase 3: Consensus, sync, session, imports & forks (workstreams d, e, j, k)
Depends on Phase 2 interfaces:
- **j. Consensus:** settlement contracts and statements with prolly deltas, exact committed
  dependency `links` (`maxLinkLag`), co-settlement and censorship-resistant co-settlement;
  sequencer contract with governed/timed takeover (revocation fences, competing-takeover conflict
  handling, supersession vs. equivocation) and committee finality protections; Raft/Malachite
  drivers adapted to the new statement; fresh reads; effect release parameterized by fault model.
- **d. Sync:** sequenced catch-up, intrinsic-keyed Negentropy reconciliation, prolly-tree diffs,
  1-RTT boot (returning principal vs. new device), honest offline-writer rewrap retry on
  `minWriteEpoch`.
- **k. Imports and forks:** export/import rules with ordered dependency activation; prolly-tree
  lookup proofs, replay and risc0 evidence; cross-log links; push delivery; the unified fork
  primitive (settled and local/provisional base cuts, O(1) full-history creation, per-log
  reference-counted retention, domain forks, inherited-epoch vs. disclosure-scoped clean-fork
  reconstruction); all three merge modes (provenance, union merge, Dolt-style 3-way SQL state merge
  over prolly-indexed tables); new multi-log joint facts (admission-atomic, coupled fold execution,
  deterministic 2PC with durable reservations) and the saga library; template following.
- **e. Session:** the application session API over a–d, j, k; browser and native owners.
- **Phase 3 exit gate:** multi-peer, partition-recovery, revoked-standby takeover, clean-fork
  byte-scan, offline simulate/forkSql, cross-log import and joint-fact suites green end-to-end on
  Node and browser harnesses.

### Phase 4: Service, Tendriller & contrib (workstreams f, g)
Depends on Phase 3 session and wire protocols:
- **f. Service:** the role split (Identity, Log Service, Content Mirror, Web Front, Relay); DO
  native SQLite + prolly chunks + statically bundled Ascent/crypto jets + static
  `quickjs-ng`/`sqlite-cas.wasm` fold runtime (for public checkpoints and hosted MCP) with loud-fail
  on unsupported dynamic WASM/custom rulesets; Node service fallback; notifications with signed
  outer notice headers, epoch-rotation Layer-1 wakeup fallback and `bad_notice` revocation; public
  retention assertions for private releases; D1 account preference mirroring (`default_paranoid`,
  participation index).
- **g. Tendriller & contrib:** packages (Hub, session pages, tunnels, starter bar, forks/merge UI,
  branch switchers, Git remote & `chronolog/source`, sagas, outbound connections, agent requests),
  CLI, kit, templates, and `tendriller-contrib` cookbooks and templates.
- **Phase 4 exit gate:** full Worker bundle size & cold-DO-wake budgets verified (`OpenMLS` and
  `Automerge` excluded from Worker bundle); offline-peer public SQL + hosted MCP + loud-fail +
  Node fallback tested end-to-end; contrib packed-artifact qualification (`run-packed.mjs`) green.

### Phase 5: The single cut
- Agree a freeze window with concurrent work in the affected modules.
- Produce a single release manifest binding the three repository commits, packed archive hashes,
  pinned runtime/ruleset artifacts and service composition; run the full Phase 0 acceptance suite,
  packed-artifact qualification, chaos/partition tests, and all section 11.4 performance gates —
  every gate must pass before switching.
- Switch all three repositories (`chronolog`, `tendriller`, `tendriller-contrib`) in one change.
  Storage cuts over in place: fresh D1, new Durable Object class names, with zero compatibility
  migration of pre-release logs.

### After the cut
- Make MLS the default group suite once a post-quantum MLS ciphersuite is standardized and
  qualified;
- Optionally add a second implementation (Rust/WASM) of the fold engine, differentially tested on
  generated histories alongside the Ascent jet that already covers the authority.

## 14. Risks and design decisions

Each risk has a committed design decision in the body of the brief, verified by its Phase 0–5 exit
gates. What remains after the decision is stated as the residual risk.

| Risk | Design decision | Residual |
| --- | --- | --- |
| **Datalog scope & expressiveness** | Imports are base relations at committed positions (5.1). The ingress profile bounds maintenance to `O(|affected derived tuples|)` and requires exact-key/projected `NOT EXISTS` (5.1). Ordered `rank` covers invite `maxUses`; tumbling windows cover `O(1)` ingress rate limits while `chronolog/quotas` stays as a stdlib fold helper for continuous token buckets; pinned-suite hooks cover MLS checks (5.1, 12.5). Phase 1 validates every preset against the Phase 1 reference interpreter. | High-fan-out revocations scale with affected derivations (benchmarked in 11.4); custom predicate programs fail loudly on Workers (served by Node fallback). |
| **SQL vs. Ascent parity & authority proofs** | Both SQL/DBSP and Ascent commit proof-relevant relations to the **same canonical prolly tree** (`authorityRoot`, 5.2, 5.4), with differential tests checking both roots and **fuel-exhaustion boundaries** via logical `UsageVector` parity. Provenance stays out of hashed state and is computed on demand. | Projecting large hot SQL lookup views into prolly trees adds commit overhead; measured in the performance gates. |
| **Incremental maintenance under revision & revocation** | DBSP Z-sets with DRed recursive deletion (required on the sequenced hot path for grant revocations as well as rewinds), watermark snapshots for revisable windows, and per-height CAS prolly-tree snapshots for historical `@ position` queries (5.2). Reference interpreter tests every case differentially. | Logs without a contract have no watermark, so rewind retraction is unbounded there; they are peer-to-peer and Paranoid logs, which accept slower evaluation. |
| **Atomic code upgrades** | Built-in `upgrade(topic, newProgramHash, migrationInput)` command inside the domain fold (authorized by `can(author, bind, topic)` and `NOT seal`) runs migration + `verify(before, after, tx, ctx)` in one atomic transaction (3.2, 6.1). | Upgrades cannot simultaneously alter another domain's fold state (by domain isolation). |
| **Cloudflare Workers WASM & public execution** | Workers ship statically bundled Ascent and crypto jets over native DO SQLite + prolly chunks, **plus** static `quickjs-ng` and `sqlite-cas.wasm` for public-domain checkpoints and opt-in hosted MCP with user peers offline, while excluding `OpenMLS` and `Automerge`. Unsupported dynamic WASM suites, custom WASM reducers, non-jetted rulesets or predicate programs **fail loudly** on Workers; Node service participants provide the universal dynamic WASM fallback (3.5, 5.2, 12.1, 12.3). | Logs adopting brand-new WASM crypto suites, custom WASM reducers or non-jetted rulesets before host support must use a Node service participant. |
| **Third-party WASM determinism** | Vendored, locked dependencies; reproducible builds as derivations; deterministic no-RNG OpenMLS verification provider validated in Phase 1 (authoring/keygen use platform RNG outside verification); determinism gate rejecting SIMD, threads, unlisted imports and random hashers; differential runs against native jets (12.1). | A determinism bug that every test misses would surface as a divergence, which claims and replay detect. |
| **MLS fit & 2027-ready PQ** | PQ-MLS handshakes live in an `arrival`-ordered key domain using strictly **ML-KEM-768 + ML-DSA-65 + AES-256-GCM + SHA-256** (zero classical-only Ed25519/X25519); commit/exclusion checks run via the pinned PQ-MLS WASM suite; long-offline members rejoin with an external commit authorized by their keyring or recovery box (3.5). Key-Tagged TreeKEM stays default; PQ-MLS is opt-in until the IETF PQ-MLS ciphersuite codepoint is finalized. | Depends on IETF ciphersuite codepoint finalization for switching default from TreeKEM to PQ-MLS. |
| **Sequencer failure, takeover fences & framing** | Height-stratified authority verification (4.1); governed takeover and opt-in timed takeover with monotonic **recovery fences** preventing revoked recovery keys from self-resurrecting, explicit **takeover conflict** halting on competing successors, committee finality protection forbidding weaker recovery over certified prefixes, and supersession vs. same-epoch cryptographic equivocation (4.7, 6.4). | Clients isolated with a partitioned or dishonest single sequencer (or that never observed a recovery-key revocation before partitioning) see false finality until they reconnect. |
| **Co-settled authority & committed dependencies** | Committees settle authority **statements** (4.4). Every statement's `links` commits exact authority, local-domain and cross-log dependency cuts; intra-batch facts apply in deterministic delta order; newer source revocations enter via later activations without rewriting settled historical prefixes (4.4, 6.3, 8.2). | In opt-in censorship-resistant co-settlement, `can` can differ between domains for facts the authority clock delayed. |
| **Paranoid axis interactions & thin-boot trust** | Default thin-boot explicitly names its trust in service-claimed roots (which clients may verify asynchronously or refuse via Hardened Data Path, 1, 5.4, 10). Paranoid bans passkey keyrings, disables Layer-2 opaque notification tags, pairs Hardened Metadata with `arrival` order on blind clocks, and enforces a `subject: 'device'` downgrade guard in the default ruleset (5.5, 10). | Combining Hardened Admission with a service-trusted Data Path still relies on the service's `authorityRoot` unless clients verify authority locally. |
| **Fork-family targets & clean-fork privacy** | Wider targets (`lineage`, `family`) are explicit opt-in for command facts only — **forbidden on authority assertions** (3.2, 8.5). Clean private forks run a **disclosure-scoped reconstruction** into a fresh SQLite-CAS DB (stripping residual deleted SQLite/FTS bytes) rather than re-encrypting existing pages; local provisional base cuts support offline `simulate`/`forkSql` (8.4). | Clean forks scale with live state rather than O(1); authors opting command domains into `family` targets must understand merge scope. |
| **Selective disclosure & proof trust** | Hash-keyed prolly trees (`H(domain_sep || key)`) hide even adjacent keys in exact-match absence proofs; per-entry leaf hashing + blinded siblings prevent 4 KiB SQLite page leakage and verify in pure JS without SQLite WASM (5.4, 6.2, 8.2). Default trust is the source's own `index` principals; stricter rules use M-of-N indexers or spot-check replay (8.2). | Order-keyed range relations intentionally disclose adjacent sort keys in absence proofs; a target trusting only the source's indexers trusts the source's governance. |
| **O(1) forks and retention** | Forks carry their own per-log retention facts charged to the child's quota; stores reference-count per owning log across logs so deleting a parent removes only parent refs without letting children block deletion or pin parent quota (8.4). | Peer-only forks without a store depend on their own devices for retention. |
| **Joint facts** | New multi-log coordination primitives: admission-atomic joint facts, coupled fold execution over `ApplicationSpace` sessions, and deterministic 2PC where `ready` acquires durable reservations with irrevocable commit/abort at shared-clock deadline `K`, plus sagas across different clocks (8.6). | Two logs sharing a clock share its availability; 2PC non-blocking progress depends on continued shared-clock advancement. |
| **Domain isolation & view freshness** | Local imports (`ctx.import`) read another domain's committed verified cut without effects (6.3); every domain exports a built-in `outcome` lookup view (3.2, 6.2). Service claims public domains every statement (using static Worker fold runtime); key holders claim private domains opportunistically; rules can require `maxCutLag` (6.3). | Private domains with no key holder online have no fresh claims. |
| **Watermark tuning & epoch-rotation races** | Clamping is the default with short lag so late offline work is reordered, never lost (4.2, 4.3). Honest offline writers caught across a `minWriteEpoch` bump automatically fetch the new epoch key, rewrap and re-submit (5.5). Epoch rotations emit a Layer-1 position wakeup fallback so sleeping Web Push clients and agents re-register Layer-2 opaque tags (9.2). | Users may notice reordering after long offline periods. |
| **Clock links & Negentropy keying** | `maxLinkLag` deterministically invalidates stale links (4.4). Negentropy always uses content-intrinsic keys `(authorTime, factId)` (or `(0, factId)` when hidden), never sequencer positions (11.1). | A slow authority clock slows linked domains. |
| **Notification honesty & outer headers** | Layer-2 opaque tags ride in a signed outer notice header bound to the fact hash, epoch and pinned notification-view hash so offline senders using older views are not misclassified; wrong notices are provable and `bad_notice` confirmation revokes `notify` after K confirmations (9.1, 9.2). | Recipients are woken by a few bad notices before the revocation applies. |
| **On-log fuel & gas policy** | Fixed `UsageVector` counters parameterized by a sealable `cost_schedule` register in one native `FuelMeter` jet (no runtime double-wrapping), `fuel_budget` in Datalog, optional `fee_policy` pre/post fold hook and `perStatementMaxFuel`, with deterministic `UsageVector` preserved on out-of-gas rollback; native jets charge identical logical units to WASM, and verifiers enforce a local `verificationMaxFuel` safety ceiling (6.5). | Hosted Workers fail loudly on logs whose sovereign gas caps or `unmetered` bindings exceed host ceilings; such logs run on Node/validator participants. |
| **Size of the single cut** | No deferral and zero legacy compatibility baggage, organized into strict dependency-ordered phases (Phase 0 observable acceptance suite → Phase 1 formal spec, reference interpreter & wire/prolly freeze → Phase 2 core/authority/WASM parity → Phase 3 consensus/sync/session/imports/forks → Phase 4 service/Tendriller/contrib + `run-packed.mjs` → Phase 5 3-repo release manifest, perf gates & atomic switchover) (13). | Still one large repository-wide switch; Phase 0–4 exit gates and the acceptance suite are the hard blockers. |
