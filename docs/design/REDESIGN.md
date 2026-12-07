# Redesign brief: facts, clocks, a Datalog authority, and a small kernel

> Status: committed direction (2026-12-07). Scope: `chronolog`, `tendriller`, `tendriller-contrib`.
> Pre-publication: breaking changes, no compatibility aliases, storage cut over in place,
> delivered as **one cut**.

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

**Speedy by default, super-secure by opt-in.** The default path trusts a blind service for
availability, sequencing and time, never for content. Every step of that trust is an on-log
choice that a log can harden or remove.

### 1.1 Expectations that must hold

| Expectation | Required |
| --- | --- |
| Boot | one round trip: genesis, an authority proof, and a checkpoint |
| Device enrollment | one round trip, with no member online (self-admission) |
| Login | OAuth sign-in, passkeys, recovery and Personal Home keep working as today |
| Offline authoring | facts are signed and materialized locally before any network I/O |
| Catch-up | O(new facts) from the newest checkpoint; lazy state pages |
| Control cost | authority decisions are index lookups, never a VM fold |
| Privacy | per-group encryption; the service holds no keys; Paranoid preset |
| Sovereignty | each log chooses its admission, keys, clocks, consensus, seals, code and service providers |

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

**Sets of facts** (a cut's coverage, a domain's admitted commands, the assertion set) are
stored as **prolly trees**: content-defined, history-independent Merkle search trees. The same
set has the same root whatever order its members arrived in, so roots computed by different
peers, indexers and sequencers are directly comparable, and two sets diff in time proportional to
their difference. Ordered state (SQLite pages, fold outputs) keeps its own structures.

### 3.2 Facts

A fact is a signed, immutable statement by a principal. It is itself content. Every fact has:

- an **author** and an **author time**, both visible by default (section 10 covers hiding them);
- a **target**, signed with the fact, chosen by the author:
  - `log`: exactly one log (the default, as today);
  - `lineage`: one log and its descendants;
  - `family`: every log descended from one root.
  A log admits a fact whose target is wider than itself only if an import rule allows facts of
  that scope from that lineage, and the author holds the capability in the destination. A fact is
  never admitted where its author did not include it, and its identity is the same in every log,
  so duplicates collapse. Wider targets are what make union merges possible (section 8.5);
- a **label**: `public`, or a key group;
- one or more **parts**, each either:
  - a **command** for a fold: a topic and an input; or
  - an **assertion** for the authority: a relation and a tuple.

A fact may carry both kinds of part. A Git push that publishes, for example, carries a commit
command and a release assertion.

**Plain assertion parts never depend on command outcomes.** Commands depend on assertions, and
never the other way round, except through views at settled and verified cuts (section 6.3). This keeps the
authority evaluable without any fold.

When a statement must hold only if a command succeeds ("this release counts only if this commit
was accepted"), it is a **conditional assertion**: it names the command part (by fact and part
index) whose accepted outcome it requires. Conditional assertions form a slower class:

- They enter the authority only once a settled and verified cut of that command's domain shows
  the outcome. Until then they are pending, and `can` answers that depend on them say so.
- A service can evaluate them as soon as it accepts a claim for that cut, without holding keys.
- They live on the fold's timescale: their lag is the checkpoint interval of that domain.

The alternative for the same need is a fold-computed register exported through a view (for
example, a `published` table in the source repository's SQL), read by rules at the last certified
cut. Both are offered. Anything conditioned on a command outcome is explicitly slower than plain
assertions.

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
  - Two group-key suites ship at the cut: today's **Key-Tagged TreeKEM** (flat and tree
    distribution, ML-KEM-768), and **MLS** (RFC 9420) through **OpenMLS** compiled to pure WASM.
    MLS needs a delivery service that orders handshake commits; the sequencer clock is exactly
    that, and MLS groups keep their handshake messages in an `arrival`-ordered key domain.
    A member offline for longer than the group keeps epochs for rejoins with an **external commit**,
    authorized by its keyring or recovery box, the same path as self-admission. MLS becomes the
    default suite for groups once a post-quantum MLS ciphersuite is standardized and qualified;
    until then TreeKEM is the default and MLS is opt-in, with a hybrid post-quantum ciphersuite.
- **The kernel ruleset** (fact codec, flow rule, fuel schedule, Datalog semantics) is pinned by
  hash at genesis. A governed **transition** assertion moves the log to a new ruleset at a
  settled position. Verifiers keep old rulesets as content, so history is checked under the rules it was
  written under.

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
| **Sequencer** | one principal, threshold 1 (the hosted service, a home server, an agent) | statement | the Tendriller default |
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

Engine-specific detail (Raft terms, Tendermint rounds) stays inside the drivers; the on-log
evidence is threshold signatures over a statement. Today's history admission kinds
(`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`,
`pinned-checkpoint`, `pinnedFrontier`) become contract verifiers too, and the time-scoped
`$admission.schedule` becomes a sequence of contract epochs.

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
  links,           -- the latest authority statement this clock has seen (section 4.4)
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

**Equivocation.** Valid conflicting statements for the same height stop advancement and become
**equivocation evidence**, itself an assertion; the log's rules can revoke the signer
automatically. A pinned session never rewinds across a conflict.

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

**Links.** Every statement names the latest authority statement its clock has seen. Within a
domain, order is total. Across domains, order is the partial order the links define. The fold of
a domain reads authority at one of two positions, chosen in its contract:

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
authority domain and command parts to their domain, which is consistent because plain assertion
parts never depend on command outcomes. Domains communicate through **effects**: domain A emits
an effect, and domain B imports it at A's settled position under an import rule, the same
mechanism as cross-log messages (section 8.2).

A log on one sequencer, the Tendriller default, has one clock and one domain per label: one total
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
- **Timed takeover** (automatic): after a period T with no statements, a named standby (another
  service, or an agent) may sign the successor epoch alone. T is long by default (hours), so a
  slow or briefly partitioned sequencer does not trigger it.
- The takeover statement is verified by the clause's own rule, not by the old committee, and it
  bumps the epoch: every verifier that has seen it rejects old-epoch statements above the takeover
  height.

**What a split brain can and cannot do.** A returning or partitioned old sequencer can keep
signing for clients that only talk to it. It cannot forge or lose facts, which are signed by their
authors; facts it sequenced above the takeover height are simply re-sequenced in the new epoch when
those clients reconnect. What it can falsify is **finality** above the takeover height for the
clients it isolated. Its later statements are equivocation evidence that the rules act on.
Therefore:

- outcomes final under a single sequencer are labelled as resting on that sequencer's honesty;
- a domain whose irreversible effects must not depend on one party uses a committee contract,
  which has no single point that can equivocate.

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
- clock comparisons;
- a small set of pure builtins (`attests(issuer, payload)`, `derives(drv, output)`, caveat checks).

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
release(Branch, Tree, From).
```

Imported relations come from views (section 6) and from other logs (section 8).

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
O(change) through indexes and maintained aggregates, for example a count per author and window) or
**scanning**. Rules used at ingress, in `can` checks a service performs, and in thin-client proofs
must be incremental; the compiler rejects a rule set that uses a scanning rule there. Scanning
rules remain available in folds and claims.

### 5.2 The evaluator: Datalog compiled to SQL on SQLite-CAS

The authority does not bring a new engine to the trust root. It runs on the deterministic,
fuel-metered, Merkle-paged **SQLite-CAS** that already executes application SQL:

- **Relations are SQLite tables**, base relations filled from assertions, derived relations
  maintained by rules. View-exported application relations (section 6.2) are tables of the same
  kind, so "SQL extends the authority" is literal: the same storage, indexes and proofs.
- **A pinned compiler** turns a rule set into SQL: one statement per rule and stratum,
  `NOT EXISTS` for stratified negation, `GROUP BY` for stratified aggregation, recursive CTEs for
  linear recursion, and a semi-naive fixpoint driver for non-linear recursion.
- **Incremental maintenance follows DBSP**: relations are Z-sets (rows with integer weights), each
  rule has a derived delta query, and a new or retracted fact propagates as weighted deltas.
  Retraction is the same operation as insertion, with negative weight. Recursive strata use
  delete-and-rederive within the stratum.
- **Retraction is bounded.** Under a contract, everything below the watermark is final, so
  relations below it only grow. Retraction happens only inside the revisable window. The evaluator
  keeps a snapshot of its relations at the latest watermark and, when a window's retractions would
  cost more than recomputing the window, recomputes from that snapshot instead.
- **Provenance** is recorded only for **proof-relevant** relations: those used by `can`, by exports
  and by thin-client proofs. Each derived row stores one pointer to a deduplicated provenance row
  (one derivation per row, chosen deterministically). Other derived relations store none.
- **Fuel** covers the whole evaluation, because it is SQLite work.
- **Native jet:** the standard rule sets (the admission presets, history admission kinds, publishing
  and builder rules) also compile ahead of time to Rust with **Ascent**, built to pure WASM and
  native code, equivalence-tested against the SQL path. The service and thin clients use the jet
  for the common case; any rule set the jet does not cover runs on the SQL path.

A small reference interpreter, written directly from the specification, checks both paths in
differential tests on generated rule sets and fact histories.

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

1. The supporting facts from the provenance, each signed.
2. **Non-membership proofs** for negated atoms (for example, "no revocation of this grant up to
   N"), against Merkle-indexed relations.
3. An **authority root** at N, claimed by an `index` principal the verifier trusts.

Relations are SQLite tables with indexes on the keys proofs need, for example `revoke` by grant
hash. A lookup's visited B-tree pages are Merkle nodes, so they **are** the inclusion or absence
proof, and the authority root is the database root. A membership proof is a few 4 KiB pages.

The proof format is fixed in the specification:

- every proof-relevant relation declares its **proof key** (an ordered column tuple), which
  becomes its index;
- an **absence proof** is a neighbour proof: the path to the leaf holding the two adjacent keys
  that bracket the missing key;
- page size, the SQLite version (a pinned module) and the index encoding are part of the
  ruleset, so changing any of them is a ruleset transition;
- a small, separate **page verifier** checks proofs by walking B-tree pages, without running
  SQLite, so thin clients carry kilobytes of code rather than an engine.

Page layout depends on insertion order, which the clock fixes, so every indexer evaluating the
same positions computes the same root.

**Trust is in the core model.** A thin client that checks a proof against an index root trusts
the principal that claimed the root. That is the same trust a checkpoint asks for, and it is
chosen by the client's own rules.

### 5.5 Membership without anyone online

Self-admission is the normal path:

1. The log's rules say: "a device attested by issuer H for account A, joining within the
   attestation window by the authority clock's time, holds the account's member roles".
2. The device signs a **join** assertion carrying the attestation.
3. The sequencer settles it at position N and checks freshness against its own time. Membership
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

**Rotation:** a removal rule requires a rotation assertion from a key holder. Until it exists,
the sequencer rejects writes to the affected groups under the exposed epoch. The epoch is visible
in fact metadata, so the check is a lookup.

Hardened admission is a rule-set choice: require a keyring box, require a member co-signature,
or require M-of-N.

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
- fuel and stack limits;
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
| **Lookup** | a keyed row in SQL, a key in a Merkle map | an inclusion proof against a claimed state root. SQLite-CAS pages are Merkle nodes, so a primary-key lookup's visited pages *are* the proof: a few 4 KiB pages. |
| **Computed** | a join, an aggregate | replay, or a claim (section 7) |

Applications should export authority-relevant data as keyed tables, so they stay lookup views.
This is how SQL extends the global authority system instead of competing with it: the
application keeps its roles in SQL, a view exports them, rules reason over them, and RLS asks
`chronolog_can`.

### 6.3 Stratification

The rule that keeps authority evaluable and free of cycles:

- **Inside** the fold of domain D, `can` may use view relations over D's **current working
  state**. Order exists there, so nothing is circular.
- **Everywhere else** (services, other domains, other logs, thin clients), view relations come
  from the latest **verified cut strictly before** the position being decided: a cut whose inputs
  are settled and whose computation is verified (section 7). Each answer names that cut.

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
together, as today. **Irreversible effects** are released only from a `prefix` capture by a sealed
release program in the same domain, as `createSessionEffects` requires today.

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

- **Lookup proof** over a claimed state root: the few SQLite pages a lookup touched. This is
  **selective disclosure**: sharing "Alice is a member" or "invoice 42 is paid" costs kilobytes and
  reveals nothing else. The target trusts whoever claimed the root, and answers name that
  principal. By default the target trusts the **source's own `index` principals**: a target that
  imports a log already trusts its governance, so trusting the indexers that governance appoints
  adds no new party. Stricter rules can require M-of-N independent indexers, or **spot-check
  replay**: the target replays randomly chosen intervals it is allowed to see, and a mismatch
  becomes a challenge and sanction against the claimer (section 7).
- **Replay** of the source cut: high assurance, and it discloses the source history the replay
  needs, as `full-replay` does today. The source's export policy must permit it.
- **Sequence proofs** (risc0) for the narrow statements they support.

**Positions and freshness.** Every import names "source at settled position N". Rules can bound
staleness ("at most 10 minutes behind"). A fresh cross-log read uses the source clock's barrier
(section 4.6). A newer source position that changes an imported tuple revises the target's
dependent conclusions and writes, as source changes do today. In a domain with a closed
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

A fork is a new log whose genesis names a parent's **settled cut** and a bootstrap derivation over
it. Every fork-like feature sits on three axes:

| Axis | Choices |
| --- | --- |
| **Scope** | the whole log, one domain, one topic |
| **Lifetime** | in memory, local, ephemeral (a tryout that expires unless kept), persistent |
| **Following** | none, all, or an import rule (for example only the code domain) |

| Today | As a fork |
| --- | --- |
| `session.simulate` | in memory, whole log, no following, discarded |
| `session.forkSql` | in memory or local, one topic |
| tryouts | ephemeral, whole log |
| page forks, closed and open | persistent, whole log, following none or all |
| template instances and upgrades | persistent, following the upstream's code domain only |

Publication branches (`P~<branch>`) stay registers: they are views over one log's state, not
separate logs.

**Creation in O(1).** Content is shared Merkle data, so a fork references the parent's state root
and checkpoint claim instead of copying state. If the fork's rules accept the claim, creation is
instant; replay verification can run in the background if the rules ask for it.

**Retention follows references, not logs.** A persistent fork's genesis carries its own retention
facts for the parent root it starts from, so its `store` principals keep that content alive
independently of the parent. Stores count retention per content root across all logs; deleting or
expiring the parent removes only the parent's references. A persistent fork becomes **durable**
once one of its `store` principals confirms it holds the parent root's closure; until then the UI
shows it as pending. Ephemeral and in-memory forks skip this step.

**Domain forks.** Non-default domains read only authority and their own topics, so one domain can
be forked cleanly: fork the ledger to try a migration, or fork the code domain to stage an
upgrade.

**Identity.** The signed origin chain stays: an origin commits the parent, the settled cut, the
bootstrap derivation and the child's effective genesis, and the fork may rewrite rules, keys,
bindings and seals for itself. Existing seals bind the parent only.

**Following** is an import rule plus a subscription, so it is automatic and covers control as
well as application data when the rule says so. Today's "the author must be a writer in the
parent's current membership" becomes an imported authority relation.

**Private forks.** A child group can **inherit** parent epochs: the child's group keys wrap the
parent epoch keys it starts from, giving its readers access to the shared ciphertext without
re-encryption. Later parent rotations do not reach the child. That is the intended semantics: the
child had access at the fork.

**Template upgrades** become fork-following of the code domain. An unmodified downstream page
follows automatically. A diverged page gets an ephemeral domain fork with a three-way source
merge, shown as a preview, before the page adopts it.

### 8.5 Merging

Three merge modes, chosen by the destination's rules:

- **Provenance import** (today's): the destination re-signs selected operations, keeping the
  originals as provenance. Authors are never impersonated.
- **Union merge:** facts may target a **fork family** instead of one log (section 3.2). Merging is
  then admitting a set of the original facts: authors and author times are preserved, and the fold
  order is deterministic. The destination's rules alone decide admission, so a fact cannot enter
  a log whose rules do not accept it.
- **State merge:** a three-way merge of SQL rows between fork and parent, with conflicts surfaced
  to the application, following Dolt's design. Row differences come from queries over both states;
  logs that merge often can use prolly-indexed tables, whose diffs are cheap.

### 8.6 Atomicity across logs

- **Shared clock:** if domains in two logs share one settlement contract (the same sequencer or
  committee), a **joint fact** is settled at one position in both. This generalizes
  `ApplicationSpace`'s joint settlement into a primitive any two logs can use. Two forms:
  - **Admission-atomic:** acceptance depends only on each log's authority at that position, which
    every participant can evaluate (public authority, or labels it holds). Both logs accept or
    both reject, decided at settlement.
  - **Deterministic two-phase commit:** when acceptance depends on fold outcomes (a balance check
    in each log), each log's fold emits a `ready` or `refuse` effect for the joint fact, and a
    conditional joint assertion commits it once both `ready` effects are settled. If both are not
    settled within K positions of the shared clock, it aborts. The shared clock makes the timeout
    deterministic, so the protocol never blocks.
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
  "mentions @review-pilot" or "assigned to Alice". Notices ride on the fact as set assertions.
  Recipients recompute the view after decrypting. A notice that doesn't match is ignored, and the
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
   - Subscribers register the same tags in **subscription** assertions, sealed to the `deliver`
     principal.
   - The deliverer matches tags without learning what they mean. It can see that a tag recurs.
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

Hardening is three independent axes. **Paranoid** is the preset that sets all three to hardened.
Agents and advanced users can set each axis on its own. There is no separate "strict" mode: it was
only the admission axis.

| Axis | Default (speedy) | Hardened (opt-in) |
| --- | --- | --- |
| **Admission:** who can become a member | service attestation, self-admitted | keyring box required, member co-signature, or M-of-N |
| **Data path:** what clients take on service trust | sequencer clock, service index and checkpoint roots, `service`-enforced read rules, hosted MCP, service-brokered connections | author or committee clock; replay or member claims only; `service`-enforced paths refused |
| **Metadata:** what the service sees | author, author time, labels, sizes | hidden author time (positions only), anonymous authors with mailbox tags, padding, no public branding |

All three axes are rules and settings on the log, governed and sealable like everything else.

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
- Ranges are keyed by position where one exists, and by hash otherwise.
- Where both sides hold the prolly tree of a set (section 3.1), they can instead diff the trees
  directly, which is cheaper for large, mostly equal sets.

**Live push** with per-link de-duplication, as today. Retention receipts become set assertions.

### 11.2 Boot

One round trip returns:

1. genesis;
2. the latest settlement statement of the authority domain and of each domain the client reads,
   and the authority proof for this principal at that position;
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
- authority checks per second on a service with a 10k-member roster;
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
| authority evaluation | **SQLite-CAS** (ours) | storage, evaluation, fuel, proofs | yes |
| incremental maintenance | **DBSP** theory (Z-sets) | delta propagation with retraction | yes, in the compiler |
| authority jet | **Ascent** (Rust Datalog) | native and WASM jets for standard rule sets | yes, as a pinned jet |
| policy semantics | **Cedar**-style formal specification | precise, checkable semantics for the language | specification |
| fact sets and coverage | **prolly trees** | history-independent set roots and diffs | yes |
| set reconciliation | **Negentropy** | sync over unsequenced sets | no (transport) |
| group keys | **OpenMLS** (MLS, RFC 9420) | second group-key suite, sequenced by the clock | yes, as a pinned suite |
| rich documents | **Automerge** | reducer package | yes, as a package |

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

The kernel is:

- the fact and content codecs;
- signature checks through pinned suites;
- the flow rule;
- settlement statement verification (through the authority) and domain isolation;
- the Datalog compiler and fixpoint driver over SQLite-CAS (incremental, with provenance and an
  Ascent jet);
- the fold engine (VM hosting, fuel, rewind and replay);
- the view interface;
- derivation evaluation.

Everything with a `$` today becomes relations, rule sets or standard programs. Consensus drivers
and engines stay outside the kernel: they produce statements, and the kernel verifies them. The target is under
8,000 lines, excluding the VMs and SQLite.

### 12.3 The service

The Tendriller server splits by role. Every part is application-neutral and holds on-log
capabilities, not special powers:

| Service | On-log capabilities | Also |
| --- | --- | --- |
| **Identity** | `attest` (issues attestations as assertions) | OAuth, passkey broker, recovery storage, accounts and teams directory, billing |
| **Log service** | `sequence` (the default sequencer contract's committee), `index`, `store`, `deliver` | ingress checks through `can`; statements; the checkpoint ladder; fresh-read barriers; notifications |
| **Content mirror** | `store` | public content, retained ciphertext, release trees allowed by `servable` |
| **Web front** | none | origin isolation, subdomains, custom domains, directory URLs, routing through `can` |
| **Relay** | `relay` | introductions, TURN credentials, SFU promotion |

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
| `ApplicationSpace` and joint settlement | `ApplicationSpace` unchanged; joint facts over a shared clock (section 8.6) |
| atomic control and application changes in one op | one fact with command and assertion parts; conditional assertions where an outcome must hold |
| `$authority` grants, carry, controller rotation | grants and rules; controller rotation is root rotation under a threshold rule |
| host attestation and auto-admission by online members | `attest` facts plus self-admission |
| keyrings, Personal Home recovery, invitation capsules | pre-sealed boxes plus grants |
| `$keys` groups, epochs, lockboxes, TreeKEM DAGs | group and box facts; DAG nodes are content; MLS as a second suite |
| member policies, declared groups, private groups | rules and facts under the group's label |
| rotation on removal, rotation debt, minimum write epoch | a removal rule requiring rotation; ingress check by epoch |
| `$publications` releases, routes, read rules, retain | `release` and `route` registers; `servable` and read rules (`service`-enforced); retention facts |
| private releases, confidential branches | labelled registers; ciphertext content |
| `$forks` | notices and inclusion grants; bootstrap claims; following as import rules |
| page forks, tryouts, `simulate`, `forkSql`, template instances | one fork primitive: scope, lifetime, following (section 8.4) |
| `followParent`, `followObservation` bridges | import rules plus subscriptions |
| cherry-pick, `mergeFork`, `includeHistory` | provenance import, union merge, state merge (section 8.5) |
| upstream template upgrades | following the upstream's code domain |
| `$builders`, claims, challenges, sanctions | `claim` capabilities, challenge facts, sanction revocations |
| `$retention` | retention facts |
| `$mounts`, observations, `$exports`, verified sharing, witnesses | view and relation imports at settled positions, with lookup, replay or proof evidence |
| outbox sender program, batches, `outbox-opening/v2` | effect imports into an inbox domain |
| `$authority` delegation | relation imports (section 8.2) |
| snapshots, checkpoints, replay formats | derivations and claims |
| coverage records, included-set digests | prolly-tree set roots |
| sync-v3, mailbox, host-sync coverage | one protocol (section 11): sequenced catch-up plus Negentropy |
| `blindHostMode`, control replay, control snapshots | removed: a zero-key participant under the flow rule |
| `ctx.can`, `chronolog_can`, host role checks | one `can` |
| quotas (`chronolog/quotas`) | Datalog rate windows over positions, enforceable at ingress |
| hub streams, publication and setup watches, MCP inbox | subscriptions and notices |
| strict mode, paranoid mode | three trust axes plus the Paranoid preset |
| reducers, SQL, standard library, packages, fuel, WASM, signals | unchanged in substance |

## 13. Delivery: one cut

There is no incremental migration and no period where two mechanisms run side by side. The work
happens in workstreams on new packages, which switch over together.

1. **Acceptance suite first.** Turn section 1.2 into end-to-end tests at the CLI and browser-flow
   level, so they survive the API change. Record the performance baselines from section 11.4.
2. **Specification.** A short formal model of facts, labels, the three classes, clocks, the
   Datalog semantics with stratification, and the flow rule. Start from the existing
   consensus models (`PartitionConsensusAndFastInterpreters.tla`, `ChronologCore.lean`), which
   already state scope disjointness and prefix stability, and extend them to domains, links,
   co-settlement, takeover and the fold. Write the Datalog semantics in the style of Cedar's specification, precisely enough
   that the reference interpreter, the SQL compiler and the Ascent jet can be tested against it.
3. **Workstreams, developed side by side in new packages:**
   - **a. Kernel:** codecs, the flow rule, domains and their isolation, statement verification,
     the fold engine with order programs, views and stability captures.
   - **b. Authority:** the Biscuit-style language; the reference interpreter; the Datalog-to-SQL
     compiler with DBSP-style deltas and provenance; relation indexes and proofs; the Ascent jet;
     rule sets for every current preset and admission kind.
   - **c. Derivations:** records, claims, verification rules, the checkpoint ladder; prolly-tree
     set roots for coverage.
   - **d. Sync:** sequenced catch-up, Negentropy reconciliation, prolly-tree diffs, one-round-trip
     boot.
   - **e. Session:** the application session API over a–d; browser and native owners.
   - **f. Service:** the role split; sequencer, index and store as capability holders;
     notifications.
   - **g. Tendriller:** packages, templates, CLI, kit; contrib cookbooks and templates.
   - **h. Cryptography:** suites as pinned modules with jets; rewrap; ruleset transitions; the
     OpenMLS suite.
   - **i. Building blocks:** reproducible pure-WASM builds of Ascent jets, OpenMLS and Automerge
     with builder claims; the determinism checks of section 12.1.
   - **j. Consensus:** settlement contracts and statements with prolly deltas, links and
     co-settlement; the sequencer contract and its takeover clause; drivers and engines adapted to
     the new statement; fresh reads; effect release.
   - **k. Imports and forks:** export and import rules; lookup, replay and proof evidence; cross-log
     links; push delivery; the fork primitive with O(1) creation, domain forks and inherited
     epochs; the three merge modes; joint facts and the saga library; template following.
   Internal milestones run on the new packages only: the kernel and authority first, against the
   reference interpreter; then derivations, consensus and sync; then the session; then the
   service; then Tendriller and contrib. Each milestone keeps its own suite green.
   **Recorded corpora:** histories captured from real pages are translated into the new fact
   format by a test-only tool (never a migration path) and replayed through the new kernel. The
   application state they produce must match today's, which checks reducers, SQL and ordering
   semantics on real data before the cut.
4. **The cut.** Agree a freeze window with concurrent work in the affected modules. Switch every
   repository in one change. Storage cuts over in place: fresh D1, new Durable Object class names.
   The acceptance suite and performance gates must pass.
5. **After the cut:** make MLS the default group suite once a post-quantum MLS ciphersuite is
   qualified; optionally, a second implementation (Rust/WASM) of the fold engine, differentially
   tested on generated histories, alongside the Ascent jet that already covers the authority.

## 14. Risks and how they are resolved

Each risk is resolved by a decision in the body of the brief. What remains after the decision is
stated as the residual risk.

| Risk | Resolution | Residual |
| --- | --- | --- |
| **Datalog scope** | Imports are base relations at a position, so cross-log recursion is ordinary recursion over snapshots (5.1). The ingress profile keeps service checks O(change) (5.1). Predicate programs remain, memoized. Phase 0 writes every current preset as rules, and anything that needs a predicate program is listed explicitly. | Custom admission hooks may need predicate programs, which services can refuse. |
| **SQL as the Datalog substrate** | Recursive CTEs for linear recursion and the semi-naive driver for the rest (5.2). The Ascent jet covers the standard rule sets, so the SQL path serves custom rules only. Provenance is stored only for proof-relevant relations, as one pointer per row. | Custom non-linear rule sets cost more per iteration; the performance gates measure it. |
| **Incremental maintenance under revision** | DBSP deltas, delete-and-rederive inside recursive strata, and retraction bounded to the revisable window above the watermark, with recomputation from a watermark snapshot when cheaper (5.2). The reference interpreter checks every case differentially. | Logs without a contract have no watermark, so retraction is unbounded there; they are peer-to-peer and Paranoid logs, which accept slower evaluation. |
| **Relation index layout** | Proof keys, neighbour proofs for absence, page size, SQLite version and index encoding are fixed in the specification; a separate page verifier checks proofs without SQLite (5.4). | Changing any of them later is a ruleset transition, by design. |
| **Third-party WASM** | Vendored, locked dependencies; reproducible builds as derivations; a determinism gate in the build; differential runs against native jets (12.1). Logs keep the module hash they pinned. | A determinism bug that every test misses would surface as a divergence, which claims and replay detect. |
| **MLS fit** | MLS handshakes live in an `arrival`-ordered key domain; long-offline members rejoin with an external commit authorized by their keyring or recovery box (3.5). TreeKEM stays default; MLS is opt-in with a hybrid post-quantum suite until a post-quantum MLS suite is standardized. | Depends on external standardization for the default switch. |
| **Sequencer failure and split brain** | Governed takeover at any time, timed takeover after a long T, epoch bump that fences old statements (4.7). Split brain cannot forge or lose facts; it can only falsify finality for isolated clients, and its statements are evidence. Single-sequencer finality is labelled as such; domains whose effects must not depend on one party use a committee. | Clients isolated with a dishonest sequencer see false finality until they reconnect. |
| **Co-settled authority** | Committees settle authority **statements**, so authority order is identical and only lag differs (4.4). Censorship-resistant co-settlement is opt-in, and its answers name both positions. | In the opt-in mode, `can` can differ between domains for facts the authority clock delayed. |
| **Fork-family targets** | Targets are `log`, `lineage` or `family`, signed and chosen by the author; a wider fact enters a log only through an explicit import rule and the author's capability there; identity is the same everywhere, so duplicates collapse (3.2). Fixed in the specification before the cut. | Authors must understand the choice; the default stays `log`. |
| **Selective disclosure trust** | Default trust is the source's own `index` principals, which a target importing that log already trusts through its governance; answers name them. Stricter rules use M-of-N indexers or spot-check replay with challenge and sanction (8.2). | A target trusting only the source's indexers trusts the source; that is explicit. |
| **O(1) forks and retention** | Forks carry their own retention facts for the parent root; stores count retention per root across logs; persistent forks are durable only once a store confirms the closure (8.4). | Peer-only forks without a store depend on their own devices for retention. |
| **Joint facts** | Admission-atomic joint facts, or deterministic two-phase commit with a timeout on the shared clock; joint governance of the shared contract and its takeover (8.6). | Two logs sharing a clock share its availability. |
| **Domain isolation** | Local imports (`ctx.import`) read another domain's verified cut without effects (6.3). | Reads lag by the claim cadence of the other domain. |
| **View freshness and conditional assertions** | Claim cadence: the service claims public domains at every statement; key holders claim private domains opportunistically; rules can require `maxCutLag` (6.3). | Private domains with no key holder online have no fresh claims. |
| **Watermark tuning** | Clamping is the default, so late offline work is reordered, never lost; the default lag is short; strict domains choose reject (4.2, 4.3). The UI marks clamped edits. | Users may notice reordering after long offline periods. |
| **Clock links** | `maxLinkLag` makes stale links invalid, deterministically from signed times (4.4). The default single sequencer has trivial links. | A slow authority clock slows linked domains. |
| **Notification honesty** | Wrong notices are provable by any holder of the label; `bad_notice` evidence and confirmation revoke `notify` after K confirmations (9.2). | Recipients are woken by a few bad notices before the revocation applies. |
| **Size of the cut** | Acceptance suite first; new packages developed alongside without touching production code; internal milestones with their own green suites; recorded corpora replayed through the new kernel to check application semantics on real data; a freeze window with concurrent work (13). | It is still one large switch; the acceptance suite is the gate. |
