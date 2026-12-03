# Verifiable information sharing between Chronologs

Status: bounded signed-history replay exports, Home enrollment and the fixed `risc0-device-registry/v2` proof backend are implemented. The enabled proof profile has real ML-DSA-65 receipts, native/public-API and Node/Chromium/workerd qualification, and pinned succinct-STARK verifier artifacts. Broader private projections, recursive source composition and additional use modes below remain design work. Tendriller's exact package and Worker integration results are recorded separately from Chronolog's proof qualification.

Chronologs should share limited observations without trusting an individual publisher, host, prover, or verifier quorum to report correct state. Receivers verify the source computation themselves, either by replaying the necessary history or by checking a cryptographic proof of that computation. Observations remain provisional with respect to undiscovered history, and later evidence can revise dependent outcomes across logs.

The protocol primitive is a reusable computation certificate: a result bound to a source identity, exact history coverage, a pinned projection, and verification evidence. A separate disclosure binds permitted recipients and delivery. Target-local relationships govern use. Recipient-specific predicates bind recipients in the computation itself, but a general result is not re-proven for each target-local relationship ID. An observation capsule is the transport composition of these objects. Synchronization carries evidence; deterministic materialization determines its consequences.

## Review decisions

The independent implementation review identified these governing decisions:

- Strict replay rejects state-only ancestry even through a recursively replayed suffix; an empty trusted-base list is insufficient. Verification caches cannot promote weaker replay into strict assurance.
- Foreign evidence is an authenticated, persistent input separate from target membership. Revocation evidence cannot disappear when it invalidates its carrier. Its commitment enters revisions, snapshots, and derivations.
- Initial source coverage is public control plus a complete declared execution partition. Informal relevance filtering and observed read traces do not establish closure.
- Computation certificates, disclosures, and local relationships are separate objects. The capsule format below describes their composition, not a second authority model.
- Historical authorization, continuing capability validity, and retrospective compromise invalidation remain distinct. Effective permission loss produces deterministic rotation-needed state without claiming old epoch keys were erased.
- A proof interface, a trusted state root, or a one-step fraud proof is not a private computation proof. The narrow device profile uses real newly generated receipts and differential semantic checks; broader profiles must meet the same requirement.
- Public proofs can be verified on private logs when all verification inputs are public. Private witnesses never become blind-host inputs.
- Device membership is signed by the device under a verified source grant. Recovery custody supplies authenticated epoch keys; the admitted device signs its own key receipts in a second operation. Retiring custody therefore cannot retract an otherwise valid device membership. Independent key-exposure facts survive rollback of delivery operations.
- Offline authoring hydrates retained execution metadata before checking key rotation debt. A failed debt query is an unavailable verification dependency, never evidence that no rotation is needed.

Implementation status is recorded against milestones; incomplete proof work remains explicitly incomplete. This unreleased project changes formats directly without migration or compatibility readers.


## Implementation ledger

The implementation uses the certificate/context model for strict replay and the fixed device-registry proof, and rejects unsupported proof certificates, with the following concrete scope:

| Area | Implemented behavior | Qualification status |
| --- | --- | --- |
| Strict replay | Genesis ancestry, exact signed coverage including rejects, no trusted-state shortcut; JSON-path and deterministic query projections | Forged-base, cold replay and blind-host tests pass |
| Coverage | Source-wide set join across projections; incomparable histories reconcile by union replay; old certificates cannot erase knowledge | Algebra/property tests, finite-state model and maintained revocation tests pass |
| Policy | Reusable computation certificate, separate source export/disclosure, target relationship and target-selected admission roles | Withdrawal, target binding, controller removal/re-admission tested |
| Proofs | Pinned `risc0-device-registry/v2` verifies ML-DSA-65 histories and full X-Wing keys using a fully resolved succinct STARK; other programs and receipt forms fail closed | Two real fixtures pass independent native verification, public authorization tests and Node/Chromium/static-workerd gates; native/guest/QuickJS differential checks pass |
| Replay resources | Root/public or public-control sources, open source replay context, at most 1,024 signed operations and 16 MiB history; aggregate fuel/memory guards | Resolved invocations cannot bypass metering through a custom reducer binding |
| Persistent evidence | Independent observation and key-exposure facts, snapshot/derivation context, cache rejection and public CAS retention | Cold snapshot imports, legacy-frontier fail-closed recovery and exposure tests pass |
| Home | Device-signed maintained admission and key receipts; separate custody tied to source epoch commitment; explicit browser enrollment approval | Current package and platform results belong to the cutover PR; earlier desktop/phone browser qualification is historical |
| Packaging | Current deterministic runtime, ML-DSA-65/X-Wing public APIs, pinned proof verifier WASM and source-linked contrib guide | Exact clean proof-enabled archive and downstream Worker/consumer gate results are recorded in the cutover PR |

The qualified `risc0-device-registry/v2` proof program is deliberately narrow:
one immutable source administrator, at most 128 operations, 64 issued device
entries including permanent tombstones, ML-DSA-65 signatures and the complete
X-Wing wrap key. Its two complete receipts and exact verifier hashes
are recorded in Chronolog's [qualification record](https://github.com/werg/chronolog/blob/8da283984663b7c77101dfc6f089c451ea0742b3/proofs/device-registry/qualification.json).
The positive fixtures and malformed/unresolved negatives passed native,
public-API and Node/Chromium/workerd verification. The current public tests
require the backend to be enabled, including actual target admission and
revocation that an old valid proof cannot undo.

The verifier accepts only the fully resolved RISC Zero 3.1.0 succinct STARK
profile, with fixed Poseidon2 and recursion/Keccak roots. Receipt and journal
limits are 1 MiB and 32 KiB; public certificate/disclosure metadata is separately
capped at 65,536 encoded JSON bytes before parsing. The verifier declares a
16 MiB memory maximum and has a 2,000,000 proof-fuel ceiling. The two committed one-operation fixtures
use 51,645/51,644 shared-adapter fuel and 2,490,368 bytes peak linear memory in
all three portable runtimes. Full-capacity proving has not been benchmarked.
The STARK's conjectural soundness and upstream privacy qualifications are
independent of ML-DSA-65 category-3 security; the public journal still reveals
the exact query, full keys and coverage IDs/count. See
[Post-quantum application security](../POST_QUANTUM_SECURITY.md#qualified-device-registry-proof-profile)
for the security assumptions, generation cost and project-owned Keccak adapter.

Home continues to use full replay exports with separately governed key custody.
Arbitrary QuickJS/SQL proving, arbitrary encrypted projections, recursive source
composition, branches as source provenance, historical-anchor use and
irreversible external-effect semantics remain separate profile work.
Unsupported proof profiles and compositions fail closed; a publisher cannot
select a new image or verifier merely by advertising a profile version.

The project is unreleased. Fresh roots use the current runtime and
post-quantum keys; this cutover provides no old-key or old-root upgrade path.
No deployed service or stored Home is changed by this repository implementation.

The first maintained usage mode retracts dependent reducer outcomes when their condition no longer holds. It does not claim that such outcomes are irreversible, that author timestamps prove physical creation time, or that previously delivered plaintext and keys can be recovered. Historical-anchor and external-effect modes need explicit semantics and qualification before applications expose them.

Historical qualification before the post-quantum cutover (2026-12-03, classical commit `ce8f010b`); these results do not qualify the new cryptography:

- Chronolog: 212 test files / 1,085 tests; lint, types, build, documentation links, Node/Chromium determinism and Lean model checks pass. The protocol's ProVerif models were also executed successfully. The offline rotation-debt regression was shown to fail without execution-CAS hydration and pass with it.
- Tendriller: `npm run check` passes, including 99 Worker test files / 582 tests. After the final Home fixes, the SDK/tools were rebuilt and types, boundaries, CI, independent public-package consumers and tool tests passed again.
- Home: 14 focused Node cases; actual Chromium desktop/phone admission with the original administrator closed, two-peer convergence, host-offline IndexedDB reload/write, custody rotation and source-device revocation; a separate Chromium enrollment-confirmation boundary; and Home layout checks pass. Public targets also reject stale grants despite continuing public readability and accept an explicit fresh generation.
- General sharing: `node scripts/examples/verified-sharing.mjs` verifies independent authority/project exports while both producers are offline, reconstructs a second Home peer, and propagates rollback without restoring permission from an old packet.
- Contrib: generated content checks and all 108 tests pass. No deployment or stored-page migration was performed.

## 1 Goals and boundaries

### Required outcomes

- Limited information sharing between independently governed logs, including private logs.
- Independent verification by every participant authorized to see the relevant observation. No publisher signature or verifier vote substitutes for computation verification.
- Two interchangeable verification paths for the same statement: replayable exports and proof-backed projections.
- Eventual synchronization and convergence under explicit evidence availability assumptions.
- Corrections, withdrawals, and invalidation propagation without requiring real-time freshness or an always-online authority service.
- Existing flat operation ordering, immutable signed facts, deterministic execution, CAS, and blind-host partition boundaries remain intact.
- Useful applications beyond Home: device delegation, directories, project summaries, scheduling, scoped messages, and workflows between organizations.
- Browser, native, and blind-host verification agree wherever they participate in the same partition.

### Explicit boundaries

Source governance still determines who can author valid operations. Verifying a vote or device grant does not establish a fact about the physical world. A source may deliberately have one owner; the sharing protocol adds no individual whose computation claims receivers must trust. Consumers can restrict acceptable governance and pin its evolution rules.

No protocol can discover permanently withheld operations, force an offline participant to deliver evidence, retract disclosed plaintext, or undo arbitrary external effects. Proofs establish computations over declared evidence, not universal knowledge of every operation that exists.

Application use modes are distinct: a display, a historical query, a continuing permission, a message, and an external action do not share identical rollback semantics. Freshness and settlement policies are optional at irreversible boundaries, not prerequisites for ordinary replicated state.

## 2 Existing foundations and gaps

| Existing foundation | Reuse | Required change |
| --- | --- | --- |
| Signed operations and canonical order | Verify source authorship and replay the exact operation set | Bind external dependencies without introducing a global operation order |
| Partition roots and history coverage | Commit exact replay scope and preserve blind-host parity | Prove closure for an export; distinguish source correctness from trusted snapshot adoption |
| CAS and replay derivations | Store history, code, projection outputs, evidence, and reusable computations | Require independently verified ancestry, including every checkpoint base |
| Mounts | Expose pinned foreign views to deterministic queries | Add independently verified observations and explicit maintained dependencies |
| Derivation claims and challenges | Retain diagnostics and objective counterevidence where useful | Claims, quorum verdicts, sampling, and absence of challenges cannot establish observation correctness |
| Kernel verifier binding | Pattern for deterministic checking with unforgeable verification results | Add bounded observation verification profiles and proof backend support |
| Reactive views and operation outcomes | Re-derive coherent UI state | Surface cross-log revisions with provenance and affected outcomes |
| Home recovery and keyring flows | Fresh current-format fixtures and current user experience | Use verified device relationships and separately governed key delivery |

Chronolog's current derivation verification vocabulary includes `replayed`, `admitted`, and `administrator-trusted`. A replay starting from an admitted or administrator-trusted state proves only the suffix. A source seal, a matching state hash, or a valid suffix is insufficient for this protocol. A strict observation verifier must follow provenance to genesis or to a recursively verified computation base.

Current mounts accept configured snapshot signers or administrator-provided snapshots. Their transport and query composition are useful, but that acceptance policy is not the independent verification required here. Existing one-step fraud proofs can disprove a bad transition; checking one valid step, or receiving no challenge, does not prove a whole computation correct.

Source references for implementation planning:

- Tendriller: `session/home-unlock.mjs`, `session/keyring.mjs`, `session/admission.mjs`, `docs/tutorial/templates/home/`, and `server/src/home-tendrils.ts`.
- Chronolog: `docs/CRDT_CONTRACT.md`, `docs/DERIVATIONS.md`, and `docs/PACKAGES_AND_DERIVATIONS.md`.
- Chronolog implementation: `packages/materializer/src/std/mounts.ts`, `replay-derivation.ts`, `claim-verifier.ts`, `replay-steps.ts`, and `json-tree.ts`; `packages/peer-session/src/session.ts` and `derivation-trust.ts`.

These are starting points, not a requirement to preserve current internal interfaces. Concurrent Home work should be reconciled at implementation time rather than overwritten to match an earlier snapshot.

## 3 Formal contract

### Observation correctness

Let `G_B` identify B's genesis and any verified branch ancestry; `H` be a finite committed set of source facts; and `D` be a closed collection of required code, CAS, control, and upstream observation dependencies. Let `V` identify the exact replay semantics, including runtime, limits, and cryptographic suites.

Define:

```text
S = Replay(V, G_B, H, D)
y = Project(P, S, args)
allowed = ExportPolicy(S, exportId, recipientScope, P, args)
```

An accepted capsule establishes all of the following:

1. The source identity and ancestry match the relationship's pinned identity.
2. The signed facts, canonical ordering, admission outcomes, reducer evolution, and resource dependencies are valid under `V`.
3. Coverage identifies exactly the facts evaluated, including rejected facts where they are part of the covered history; it is not merely a list of successful writes.
4. The projection definition, arguments, schema, and disclosure policy are authorized for the declared recipient scope.
5. `y` is exactly the projection result, or the disclosed predicate is exactly the explicitly requested predicate.
6. Every base computation and upstream dependency has the required verification ancestry.

A proof of a predicate such as `total < limit` does not establish the exact total. A proof that a row exists does not establish that it is the only matching row. The capsule's statement type must make these differences explicit.

`Verify(capsule, relationship, evidence) = verified` means correct for that declared coverage. It does not mean latest, globally complete, irreversible, or true in the physical world.

### Provisional legitimacy

Separate three dimensions rather than exposing one overloaded `valid` flag:

| Dimension | States | Meaning |
| --- | --- | --- |
| Verification | `pending`, `verified`, `invalid`, `unsupported` | Whether the computation statement has been independently established |
| Coverage | `sufficient`, `behind`, `incomparable`, `reconciling` | Whether it covers the relationship's relevant known evidence |
| Predicate | `true`, `false`, `unknown` | Whether the verified statement satisfies the consumer's condition |

A historically correct capsule remains verified after more evidence arrives. Its applicability may change. Missing evidence is not a negative answer, and a negative result needs the same computation and coverage guarantees as a positive one.

### Convergence and availability

For fixed compatible verification semantics and relationship policy, participants with the same accepted evidence derive the same observation status and target materialization, independently of arrival order. Once relevant evidence stops changing and its necessary computations become available, synchronization converges.

Under continuous updates, the guarantee is eventual processing of each available update under fair scheduling, not simultaneous agreement on an eternally latest state.

Required assumptions are collision-resistant commitments, sound signatures and proofs, deterministic bounded verification, eventual delivery among authorized participants, available dependencies, and eventual production of any required union projection. A private projection may have several eligible provers; none is trusted for correctness, but at least one must eventually possess the witness and perform the work.

## 4 Protocol objects

Names below are proposed wire names. Canonical encoding, domain separation, size bounds, and test vectors must be settled before implementation APIs are frozen.

| Object | Bound fields and purpose |
| --- | --- |
| `chronolog-export/v1` | Source identity, export ID, projection and schema hashes, argument constraints, dependency scope, disclosure policy, allowed statement types, resource limits, and definition version |
| `chronolog-relationship/v1` | Target-local relationship ID, source identity, accepted export definitions and verification profiles, usage mode, permission ceiling, recipient scope, evolution policy, and resource budget |
| `chronolog-observation/v1` | Reusable source computation: source identity, pinned projection and exact arguments, authenticated coverage, result, and replay or supported proof evidence. Target-local routing is separate. |
| `chronolog-observation-proof/v1` | Statement digest, proof profile and version, verifier/program identity, proof bytes reference, public inputs, and recursively discharged assumptions |
| Existing coverage/history objects | Exact source operation coverage, with format changes only when required by privacy or closure proofs |
| Dependency descriptor | Stable assertion identity, relationship definition version, evaluation mode, historical anchor where applicable, expected predicate, and minimum required evidence |

A producer signature may attribute work or authenticate transport. It never substitutes for the observation proof. No key is a privileged observation publisher by virtue of originating the capsule.

Use CAS references for large bodies, and include all semantic fields in the statement digest. Bind arguments, source identity, projection semantics, coverage, and result in the computation certificate. Bind recipient scope and source export permission in the disclosure statement. The target relationship independently selects which statements it accepts.

### Placement and confidentiality

Keep private export names, subscriptions, arguments, results, and history manifests in the appropriate encrypted partition. Public control contains only what public verification requires. Reuse public-control binding rules for proposed `$observations` or equivalent standard modules; do not make a public social graph the universal registry.

If A's public admission depends on an observation, its predicate and verification evidence must be verifiable by A's blind host. Private witness material must not be required. Alternatively, keep the dependency exclusively in an encrypted application partition, where all its readers can verify it.

Subset-private observations can affect only compatible partitions. To claim all A participants can verify a plaintext result, all must have its disclosure keys. A public proof can instead let all verify a narrower predicate while the exact result remains private.

## 5 Replayable exports

### Full replay baseline

Implement the first verifier by replaying exact source history and executing the pinned projection. Start from genesis or an independently verified base. Reuse CAS and derivations, but prohibit trusted-claim shortcuts throughout the ancestry.

This baseline is the correctness oracle for every optimization and proof profile. It may disclose more than is acceptable for production sharing, so it is initially a public or deliberately shared fixture.

### Compartments with closed dependencies

An export compartment is a small replay scope whose complete dependencies are known and enforced. It can be a dedicated partition within B or, where isolation warrants it, a separate log. A display filter alone is not a compartment.

The manifest includes relevant control history, reducer packages and upgrades, schema changes, read dependencies, admission and seal decisions, and necessary execution receipts. Scope restrictions must be enforced during execution. An observed read trace alone cannot prove that omitted writes would not have changed a branch or query result.

Begin with whole isolated topics/partitions and explicit control dependencies. Add row- or range-level closure only after a corresponding proof rule exists. A shared private partition containing unrelated secrets is not suitable for plaintext replay by A.

Partition isolation already gives a useful foundation: Chronolog restricts an operation to public control plus its own partition. Further restrictions are needed to export less than that partition safely.

### Direct facts versus computed facts

A device grant authored under verified governance can be a direct fact in an export compartment. An expense total copied there by an authorized user is only a verified assertion by that user. It is not independently established as the sum of private expenses.

Computed facts must either expose sufficient replay inputs or carry a proof of the private computation. Re-encrypting or signing a copied value does not bridge this gap.

### Narrow authenticated queries

For an independently verified state root, use authenticated paths for point queries and suitable range/absence proofs for complete queries. The proof must bind the query semantics and schema/index definition. A plain row membership proof cannot establish a SQL aggregate, absence, or complete result set.

Limit the first query profile to a small authenticated map interface. Arbitrary SQLite queries remain full replay or a supported computation-proof profile until comprehensive query proofs are designed.

## 6 Proof-backed projections

### Required proof statement

The proof establishes the same replay-and-project statement as the baseline verifier. Public inputs bind source identity, coverage commitment, replay semantics, export definition, arguments or their appropriate commitments, recipient scope, disclosure decision, and result commitment or disclosed predicate.

Private witnesses can contain source operations, private reducer code where policy permits hiding it behind an accepted commitment, plaintext state, decryption material, and intermediate execution. The circuit or verified program must check their binding to the committed signed/encrypted source facts. A witness chosen by the prover without that binding is insufficient.

The proof must establish valid source governance transitions and export permission, not merely run the projection on arbitrary supplied state. The projection program or accepted semantic contract remains pinned by A; hiding code is not permission for the prover to choose its meaning.

No unresolved recursive assumptions, development-mode proofs, arbitrary verification keys, or publisher-selected program identities are accepted. A verified base plus a suffix proof is valid only when the base is itself independently verified under the same required assurance.

### Proof profiles

Support a versioned verifier interface with at least these planned profiles:

1. `replay`: direct verification of exact source execution.
2. `authenticated-query`: a restricted query against a previously verified root.
3. `zk-program`: proof of a pinned supported replay/projection program.

Different profiles proving the same statement must agree on statement digests and outputs. A smaller profile must reject unsupported constructs rather than silently weaken the claim. A signed statement or verifier quorum is not another strong verification profile.

### Initial proof scope

The first implemented profile is a small deterministic device registry with add/remove transitions, one immutable source administrator, exact coverage and a recipient-bound authorization predicate. Roles remain target-local policy. Native, guest and QuickJS differential checks cover its supported semantics. This profile does not prove the entire QuickJS, WASM, SQLite and crypto stack.

Then qualify a general computation backend for a pinned interpreter or other semantically equivalent execution path. Benchmark native and browser verification, proof generation, memory, proof size, ML-DSA-65 verification, sorting, membership evaluation, and late-history replay. General ES Modules and SQLite support are separate milestones; a narrow proof demo is not completion of general private projection support.

### Backend selection

Evaluate at least two maintained proof backends using the same fixtures. Prefer transparent setup when feasible; document cryptographic assumptions, zero-knowledge properties, recursion, deterministic verifier portability, licensing, hardware requirements, and proof-system upgrade behavior. Do not select solely on published throughput figures.

Provers may run on native devices or explicitly authorized compute. Outsourcing witnesses discloses those witnesses to the compute operator unless a separate protection mechanism exists. Proof correctness does not make remote proving confidential.

A proof system's cryptographic assumptions must be assessed separately from Chronolog's post-quantum key wrapping. Supporting X-Wing does not make the entire proof or signature stack post-quantum secure.

### Privacy of commitments and outputs

Reuse hiding commitments and encrypted CAS patterns. Do not publish plain hashes of low-entropy private values. Proof public inputs, coverage identifiers, counts, timing, recipient identifiers, and repeated queries can all disclose information even with a zero-knowledge witness.

Version one may expose exact scoped operation identifiers to authorized recipients to make union and coverage comparison tractable. This is an explicit metadata disclosure, not a claim of full history privacy. Hiding set overlap and coverage requires additional set proofs and is a later protocol profile.

## 7 Evidence synchronization and coverage

### History is a set

Treat source history coverage as a committed set of authenticated facts. Canonical materialization sorts those facts; delivery does not assign their position. New evidence can insert operations anywhere in that order.

Never select a capsule using maximum author timestamp, arrival order, a claimed sequence number, or a producer's assertion that it is latest. A source state root may change non-monotonically even while the evidence set only grows.

Use set reconciliation over content-addressed coverage structures. Generic append-only chronological-prefix proofs are insufficient for late earlier operations. An explicit coverage-subset proof can establish that one computation includes another's evidence; it does not establish global completeness.

### Reconciliation procedure

1. Discover export capabilities and exchange relationship proposals/acceptances as required by policy. URLs are routing hints; genesis identity is the cryptographic anchor.
2. Exchange bounded coverage summaries and capsule references over existing session transport.
3. Fetch missing evidence and CAS dependencies, verifying bytes and source binding.
4. For comparable coverage, verify that the newer candidate includes required evidence. Preserve older capsules as historical evidence.
5. For incomparable coverage, request or compute a projection over the union. Retain the antichain until reconciled; do not choose a winner.
6. Publish verified revision state locally and trigger deterministic dependency re-evaluation.
7. Persist receipts/cursors, retry exact IDs, and resume after interruption. Delivery acknowledgment is distinct from verification and application acceptance.

For hidden inputs, a union proof requires a prover with the necessary combined witness. Separate proofs over two sets generally cannot be combined into their union result without additional computation. If the witness is unavailable, the correct status is reconciling, not a fabricated merged value.

### Evidence validity and denial of service

A claimed hash or an unverified root cannot expand required coverage and freeze a relationship. Authenticate individual facts, or verify a proof that the committed added set contains structurally authentic source facts and the required origin bindings. Facts rejected by source replay can still belong to its committed input set; authenticity and semantic acceptance are different checks.

Apply bounded fetch, proof, argument, history, and subscription budgets. Local transport throttling may delay work but cannot change deterministic verdicts. Persistent resource violations are rejected under pinned protocol limits. A peer with missing resources reports pending work rather than inventing a consensus timeout.

### Retention

Pin evidence used by active observations, dependent operations, and replay checkpoints. Garbage collection may remove raw history only when an independently verified replacement preserves the necessary coverage and ancestry. Retain enough provenance to re-evaluate late evidence and explain changed outcomes.

Revoking disclosure stops future delivery and rotates relevant transport/group keys. It does not delete already held facts, erase cryptographic history, or invalidate a mathematically correct old proof.

## 8 Deterministic dependencies and rollback

This is the principal kernel design gate. It changes how external evidence conditions materialization, not the canonical ordering of local operations.

### Usage modes

| Mode | Evaluation | Effect of later source evidence |
| --- | --- | --- |
| `pinned` | Exact verified capsule | Historical value remains; provenance can show newer evidence exists |
| `follow` | Projection over required known coverage | View updates or enters reconciling state |
| `historical-condition` | Predicate at an explicitly anchored source position, recomputed with expanded relevant history | Late earlier facts can invalidate dependent outcomes; ordinary later removal preserves prior valid actions |
| `continuing-condition` | Predicate over current reconciled source evidence | Removal suspends the dependent capability; application must explicitly define whether any prior derived outcomes are retracted |
| `proposal` | Imported result requests a target-local decision | Acceptance is a separate local fact with explicitly chosen ongoing dependencies |

Do not equate independent logs' author timestamps with causality. A historical condition must name a source anchor or source-recorded authorization event, or adopt an explicit weaker timestamp policy. An attacker can backdate its own operations. A proof that a device was authorized at an old anchor does not prove that a new target write happened before revocation.

The device profile must distinguish old legitimate work, future activity after removal, and an explicitly retrospective compromise interval. Requiring source-recorded authorization receipts is one stronger option for operation-scoped authorization, with an availability/storage cost. This decision is part of the admission milestone, not an implicit promise made by generic dependency tracking.

### Proposed evaluation model

Define target materialization as a pure function of local signed facts and an explicit, committed external evidence context:

```text
C = ResolveEvidence(relationshipDefinitions, authenticatedEvidence, verifiedComputations)
State_A = ReplayLocal(localFacts, dependencyContext = C)
```

The context can revise verdicts on earlier dependent operations. Its digest participates in materialization revisions, cache keys, checkpoints, and exported proof statements. A bare process-local cache or whichever remote snapshot happened to arrive first must never influence consensus.

Evidence must be reproducible from persisted protocol records and their CAS closure. Define an evidence-validation stratum whose acceptance does not depend on the very imported membership it may invalidate. Otherwise removing a device could remove the evidence that removed it and create oscillation. Source authenticity establishes evidence content; target ingress controls and resource limits govern transport without making a relay the authority on truth.

Version one restricts relationship configuration and evidence ingress policy to target-local governance independent of maintained external predicates. Any later support for externally conditioned governance requires an explicit stratified model.

At a target operation's canonical position, its local relationship grant and rights ceiling still apply. Later relationship creation must not retroactively grant rights. The evidence context may revise the source assertion used under an existing grant, with the usage mode determining which source position is relevant.

This model requires a protocol specification and executable reference model before production implementation. Demonstrate that evidence admission, relationship changes, replay, and cache invalidation have a unique result for every supported input set.

### Cycles and composition

Begin with one-hop source exports that have no maintained dependency on the target. Extend to a verified acyclic dependency graph with bounded depth and fan-out. Check the transitive proof/manifest closure, not just immediate log names.

Independent reciprocal messages or subscriptions can be allowed when they do not form a computational or authorization cycle. Reject cyclic maintained predicates in version one. General fixed-point semantics are a separate research task; do not promise that arbitrary non-monotone cycles converge.

### Runtime and user experience

Index assertion references to dependent operations and materialization checkpoints. On a changed assertion, invalidate from the earliest affected local operation and replay the necessary suffix. Emit a coherent revision with affected operation IDs, previous/new outcomes, evidence references, and a human-readable explanation.

Missing proof inputs suspend dependent computation consistently with the existing missing-CAS model. Independent logs and unaffected supported execution partitions continue where the engine permits; do not promise that a missing dependency cannot stall a shared sequential partition.

Unverified answers can be shown only as explicitly unverified previews, never used for admission. Persist proof caches with their full statement, verifier, source semantics, and context identities. Reopening must reproduce the same verification state.

## 9 Disclosure and recipient control

An export is an intentional declassification boundary. The source policy constrains recipients, fields or predicates, argument domains, projection versions, and permitted query families. A receiver separately controls who sees the imported result.

Disclosure policy changes are ordinary source facts and participate in replay. A stale but valid coverage can still show an earlier disclosure permission. Producers should use their known evidence when releasing bytes, but already disclosed data cannot be recovered by later replay.

Binding an export to A's log ID does not itself specify whether future members of A inherit old exports. Choose an explicit recipient scope: a fixed key set, a recipient group and epoch, or an evolving group governed by a pinned policy. Membership expansion, historical backfill, and group rotation must be deliberate. Avoid making source policy evaluation recursively depend on unrestricted live target state.

Recipient encryption prevents unauthorized transport observers from reading results. It cannot stop an authorized recipient from copying them. Query budgets and aggregate inference controls require source policy and coordinated accounting; distributed clients cannot enforce a global budget merely by each checking a local counter. Privacy-sensitive aggregate profiles need a separately specified budget mechanism before claiming such protection.

## 10 Admission and Home integration

A Personal Authority is a small log with device lifecycle, scoped agent delegations, and recovery governance. Home renders its relationships and directory. Keep authority execution and key custody separated from an extensible dashboard's code where feasible.

The first device export should support an independently replayable registry. A private profile later proves the requested device predicate without exposing the full registry. Signatures represent the source's governance actions; no special publisher signs an answer that A must trust.

Admission flow:

1. A local administrator grants a relationship a rights ceiling, such as writer access for devices representing a particular principal.
2. A new device generates target-specific signing and wrapping keys and proves possession.
3. The authority's verified export binds that device and target scope to the principal.
4. A verifies the capsule and its recipient-bound predicate, then records conditional membership with its dependency intact.
5. A separately authorized key holder supplies permitted group keys in the existing atomic admission/key-grant pattern where supported.
6. Expanded source evidence can change membership and dependent outcomes under the selected lifecycle policy. Rotation protects later ciphertext when an authorized key holder performs it.

Authorization proofs do not produce encryption keys. Support online device custody, explicitly held recovery material, or opt-in hosted custody as separate arrangements. A hosted custodian changes confidentiality assumptions even though proof verification remains independent.

Home's directory uses relationship-backed entries alongside ordinary bookmarks. Page-specific recovery keyrings are separately governed capabilities. Create fresh current-format roots and keys for this unreleased cutover; there is no legacy handoff or conversion path.

For the same user, a global remove-device action should show affected relationships and propagation state. It must not claim immediate removal on disconnected logs or erasure of already obtained plaintext.

## 11 General sharing applications

| Application | Export and consumer behavior | Required verification path |
| --- | --- | --- |
| Home directory | Page identity, membership status, selected metadata | Replayable export; private fields encrypted to recipient |
| Project dashboard | Selected milestone state with ongoing corrections | Isolated replayable compartment or proof of a private projection |
| Availability | Allowed time windows or a bounded availability predicate | Projection with explicit disclosure and query constraints |
| Accounting | Approved expense records or a total over private records | Replay for shared records; computation proof for hidden totals |
| Organization membership | Role/device predicate scoped to a relying log | Replayable registry or private predicate proof |
| Messaging | Immutable recipient-encrypted message plus verified sending capability | Evidence-backed send authorization; local deduplication and acknowledgments |
| Fork following | Eligible original operations applied under descendant rules | Existing lineage/import model; not silently converted into projection following |

For bidirectional workflows, prefer directional exports with field ownership: orders in one log, fulfillment in another. Shared editing of the same logical field requires a defined merge/CRDT policy or a shared log. Subscription transport alone cannot establish that policy.

External side effects use idempotent handlers and explicit acceptance rules. Projection rollback can retract a task from local state; it cannot reverse a payment already executed.

## 12 Proposed API and package responsibilities

Illustrative API only:

```js
const projection = { kind: 'query', topic: '$directory', input: { kind: 'summary' } };
await source.observations.defineExport({
  name: 'summary', projection, recipients: [target.logId], disclosure: 'full-replay',
});
await target.observations.connect({
  name: 'directory', source: source.logId, projection, exportName: 'summary',
});
await target.observations.receive(await source.observations.share('summary', target.logId));
const observation = await target.observations.get('directory');
// Reducers enforce the maintained condition through ctx.observe or $observations.
// Independent evidence changes trigger deterministic target replay.

```

| Layer | Work |
| --- | --- |
| Chronolog protocol/records | Canonical formats, commitments, dependency descriptors, coverage relations, statement digests |
| Chronolog materializer | Strict replay verification, proof dispatch, evidence context, dependency index, deterministic re-evaluation, partition/fuel checks |
| Chronolog standard reducers | Export definitions, local relationship grants, lifecycle policy, conditional admission |
| Chronolog peer session | Export generation, synchronization, reconciliation, proof jobs, caches, retention, diagnostics |
| Tendriller session/contract | Browser/native API, identity presentation, transport adapters, tooling contracts |
| Tendriller host | Blind verification of public predicates, opaque CAS retention/relay, endpoint authorization; no application-specific truth service |
| Tendriller kit/Home | Relationship and device UI, provenance/error states, explicit enrollment and custody |

A reducer receives only kernel-verified evidence, never a caller-supplied `verified: true`. Verifiers must be pinned and deterministic, and their work must fit an explicitly specified consensus fuel model. Local wall-clock cancellation is diagnostic, not a verdict.

## 13 Implementation milestones

### M0 Semantic specification and reference model

Deliver the canonical claim, coverage algebra, relation lifecycle, usage modes, evidence stratum, and an executable small-state model. Model late operations, stale proofs, incomparable sets, removals, re-admission, local policy changes, and dependency cycles.

Exit: exhaustive bounded permutations show identical outcomes for identical inputs; the reference model distinguishes false, unknown, and unavailable; the team can explain exactly which old actions each removal policy retracts. Resolve the source-anchor/backdating semantics before claiming device security.

### M1 Strict replay verifier and capsule formats

Implement wire formats, CAS closure, statement hashing, direct replay from genesis, and strict verified-base chaining. Create two-log public fixtures with a device registry and a milestone projection.

Exit: independently reopened browser/native verifiers agree; altered arguments, roots, signatures, schema, recipient, or base state are rejected; trusted/admitted cache ancestry cannot bypass verification.

### M2 Replayable compartments and subscriptions

Implement restricted export scopes, enforced dependency manifests, encrypted delivery, coverage reconciliation, retry, and retained cursors. Add authenticated-map query proofs only against independently verified roots.

Exit: limited exports disclose only the agreed closure; incomparable histories reconcile by union; a malicious producer cannot omit an in-scope dependency and pass verification. Tests explicitly report metadata disclosure.

### M3 Maintained dependencies and observable rollback

Implement the committed evidence context, target replay invalidation, dependency-index persistence, status revisions, and one-hop constraints. Integrate with snapshots, operation receipts, and reactive views.

Exit: late earlier source removals revise target outcomes identically across all delivery permutations; evidence does not disappear when the membership it invalidates disappears; cold replay equals warm incremental replay. Ordinary later removal and retrospective invalidation have separate tested behavior.

### M4 Proof backend evaluation and private device predicate

The fixed device-registry backend is implemented and qualified in Chronolog. It binds source history, immutable governance, recipient, complete keys, program, coverage and result. Both real fixtures pass the native verifier, public APIs and metered Node/Chromium/workerd verifier; actual source-grant admission and revocation tests pass. The portable verifier rejects development-mode and unresolved-assumption receipts. Native, guest and QuickJS replay agree on the checked histories. The qualification record and pinned proof README document exact artifacts, proof-system assumptions, verification cost and the measured local generation cost.

This completes the narrow proof implementation and its core qualification. It does not complete broader backend comparison, arbitrary private projections or Tendriller's independent final package/Worker integration gates. Every additional program needs its own statement, equivalence, resource and platform evidence.

### M5 Private projections and composition

Extend the supported program profile to useful application projections; qualify hidden-history coverage comparison, union proof generation, verified checkpoint recursion, and bounded acyclic composition. General QuickJS/SQLite projections require their own equivalence and performance gates.

Exit: private projected values and predicates match full replay; mixed replay/proof dependency chains preserve verification ancestry; insufficient private witnesses yield pending reconciliation. The shipped support matrix says exactly which programs and queries are covered.

### M6 Admission and Home enrollment

Add the Personal Authority template, conditional device admission, explicit key custody and Home relationships UI. Preserve admitted-browser reads and durable local writes without the agent program being reachable.

Exit: desktop/phone browsers enroll and revoke devices, reload offline, converge after reconnection, explain changed outcomes, and recover through the configured custody policy. Enrollment and custody are independently verified under the current format.

### M7 General applications and release qualification

Ship milestone sharing, availability, and a scoped message example through the same protocol. Add independent consumer archives, CLI/MCP parity, diagnostics, docs, and affected contrib cookbook updates.

Exit: Chronolog checks, Tendriller `npm run check`, relevant browser qualification and release composition gates pass on a pinned cross-repository build. No signer/quorum shortcut is silently introduced for performance. Publish a support/limitations matrix and fresh-install guide before release.

Roadmap dependencies (broader profiles beyond the bounded implementation remain explicit work): M0 → M1 → M2 → M3; M4 branches after M1 and converges with M2/M3 for M5. M6 requires M3 and the qualified proof profile for its private mode. M7 requires both verification paths. A public replay prototype is useful progress but is not completion of this plan.

## 14 Verification matrix

| Area | Adversarial or failure scenario | Required result |
| --- | --- | --- |
| Soundness | Forged source operation, arbitrary supplied state, wrong reducer/runtime, fabricated base | Rejected before dependent authorization |
| Coverage | Omitted control change, rejected operation, schema update, range result, or known required fact | Cannot claim sufficient verified coverage |
| Replay | Earlier operation arrives after a checkpoint or target write | Recompute affected source and target state; cold/warm parity |
| Convergence | Duplicates, partitions, reordered deliveries, incomparable histories, restarts | Same final state for same evidence; no arrival-based winner |
| Authority | Device removes itself indirectly by contributing revocation evidence | Evidence remains available; no self-erasing invalidation cycle |
| Lifecycle | Later removal, late earlier removal, retrospective compromise, re-admission | Distinct specified outcomes and propagation status |
| Backdating | Removed key creates a new write using an old source anchor/timestamp | Behavior matches documented profile; no false real-time guarantee |
| Proof binding | Swap recipient, args, source, export, program, proof suite, or result | Verification fails |
| Proof ancestry | Trusted checkpoint, unresolved assumption, valid suffix over forged prefix | Strong verification fails |
| Private input | Prover invents plaintext unrelated to committed ciphertext/history | Verification fails |
| Privacy | Low-entropy hashes, history identifiers, repeated predicates, recipient expansion | No undeclared disclosure; limitations stated where unavoidable |
| Partition parity | Public admission depends on private witness unavailable to host | Rejected configuration or public proof provided; host/browser agree |
| Availability | Prover disappears; CAS missing; mobile reloads offline | Pending/reconciling with durable retries, never false success |
| Resource limits | Oversized closure, argument explosion, deep graph, proof bomb | Deterministic bounded rejection or resumable supported work |
| Cycles | Reciprocal self-authorizing relationships | Rejected by the supported acyclic model |
| Effects | Admission rolled back after key delivery or external action | State repaired; no claim that disclosure/effect was undone |
| Enrollment | Interrupted Home enrollment, lost response, custody renewal | Exact retry, retained working access, explicit recovery |

Use property-based generators and shrinking for small source/target histories, differential replay/proof testing, malformed binary corpora, and browser/native/Worker golden vectors. Instrument proof and replay costs rather than selecting limits without measurements.

Performance reports should include operation/coverage size, closure bytes, cold and cached replay cost, proof generation time and memory, browser/host verification cost, late-operation recomputation, retained storage, and convergence traffic. Record hardware and artifact identities. Set release budgets after baseline measurements; do not publish unmeasured latency promises.

## 15 Decisions to close during implementation

| Decision | Proposed starting point | Evidence required to change or finalize it |
| --- | --- | --- |
| Independent verification | Replay or sound computation proof only | No weakening through trusted claims or votes |
| Compartment granularity | Whole isolated topic/partition closure | Demonstrated sound finer-grained closure/query proofs |
| Coverage privacy | Scoped IDs visible only to authorized recipients | Working hiding set-comparison/union profile before stronger claims |
| Cross-log evaluation | Explicit evidence context, local ordering preserved | M0 reference-model results and partition invariant review |
| Cycles | One-hop first, then bounded DAG | A separate convergence specification for any cyclic extension |
| Device lifetime | Distinct historical and continuing predicates | Security review of source anchors, backdating, and removal semantics |
| Proof backend | Qualified v2 ML-DSA-65/X-Wing registry with a pinned RISC Zero 3.1.0 succinct STARK | Current receipt/verifier hashes, native and three-runtime gates, real target admission/revocation and replay/proof parity are recorded; different programs or suites need new qualification |
| General program support | Narrow registry first, interpreter/SQL qualification later | Semantic equivalence and measured proving cost |
| Proof-system upgrades | Explicit pinned versions and target adoption | No arbitrary reinterpretation of old signatures or proofs |
| Key custody | Separate from observation verification | Demonstrated recovery and compromise behavior per policy |

Verifier vulnerabilities need a repair procedure: pin corrected semantics, re-verify or recompute affected observations, and invalidate dependent caches. This unreleased cutover introduces no compatibility reader or relationship migration path. Do not silently run an old statement under a different verifier and call it the same proof.

## 16 Delivery and documentation

Keep the normative sharing protocol and wire fixtures in Chronolog; retain Tendriller integration and enrollment guidance here. Update capability/schema metadata and run contract generation when executable metadata changes. Update cookbooks that cite changed sources in the same implementation change. Major protocol features and breaking removals receive release entries when implemented, not merely when this plan is written.

Deliver a minimal independently packaged demonstration with three logs: a personal device authority, a project exporting milestones, and a Home consuming both. Add a private projection fixture whose result is verified without revealing its witness. Stop all original producers after exporting the required evidence and demonstrate that recipients can still verify retained capsules; then reconnect an eligible producer and demonstrate union recomputation and rollback after new source evidence.

Completion requires both replayable and proof-backed paths, deterministic revision propagation, explicit disclosure boundaries, real browser/host verification, and documented custody/recovery behavior. No particular individual must remain online or be trusted to assert computation correctness.

## 17 External references

- [RFC 9162 Merkle inclusion proofs](https://www.rfc-editor.org/rfc/rfc9162.html#section-2.1.3) describes membership proofs relative to a tree root. Its append-only chronological model is not adopted as Chronolog's operation-order model.
- [RISC Zero security model](https://dev.risczero.com/api/security-model) records the version-3.1 conjectural soundness targets and privacy qualifications. The fixed v2 registry uses patched RISC Zero 3.1.0 and newly generated succinct-STARK receipts; its qualification does not extend to arbitrary Chronolog execution.
- [RISC Zero 3.1.0 release](https://github.com/risc0/risc0/releases/tag/v3.1.0) describes the receipt soundness and zero-knowledge fixes requiring the patched SDK/prover and regenerated proofs.
