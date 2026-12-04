# Verify authorization across storage and network boundaries

The sharing/Home review exposed gaps between protocol invariants and their
adapters. A converged-state model does not check the asynchronous reads,
transaction failures and acknowledgments that lead to that state. Tests must
exercise both, using independent expected results and successful histories.

| Gap exposed by the review | Maintained check | What it establishes |
| --- | --- | --- |
| A stale asynchronous owner read could undo a handoff; comparing values missed A→B→A changes | `server/test/team-session-revocation.public.test.ts`, `peer-relay.public.test.ts` | Metadata transition fences protect every suspended ownership read; an ownership change or unreadable metadata forces a fresh request |
| A fence tied to read-cache identity dropped valid admission notifications during cache persistence | Ownership-fence tests delay real reads while raw metadata cache writes, LRU churn and cache clearing run; the full admission-notification test also checks delivery | Cache maintenance cannot change authorization; both A→B→A detection and valid-read preservation are required |
| Local withdrawal could partly delete approvals/sessions before its receipt failed | Real SQL abort triggers at session deletion and receipt insertion in `team-session-revocation.public.test.ts` | Approval deletion, session deletion, owner handoff and durable receipt commit together or roll back together |
| Older D1 mirror writes could reopen public-read flags after a newer withdrawal | `control-mirror.public.test.ts`, `control-mirror-chaos.public.test.ts` | Remote revision fences prevent old writes from replacing newer state, including requests replayed after actual DO restart |
| Successful remote writes and lost replies could discard a newer intent or strand work | Seeded mirror schedules, lost-ack and local-ack SQL fault injection | Only the matching revision retires an intent; failure leaves durable retry work; unrelated newer intents survive stale replies |
| A model assumed facts and delivery intent committed together | `control-replay.public.test.ts` injects failure while the real signed policy transaction journals its mirror | Facts, mirror revision and intent roll back together; the exact signed operation can then retry successfully and match independent replay |
| Proof bytes could be valid for an obsolete computation | Chronolog `SequenceProofComposition.tla`, mutation checks, and genuine historical receipt policy-boundary tests | Current local program qualification is required independently of cryptographic validity and source coverage |
| Broad negative fixtures appeared successful although their operations were rejected | Explicit accepted outcomes and exact retained-operation counts in control/history/Home fixtures | The claimed positive path really ran; refusal assertions alone do not qualify it |
| Stubs accepted the wrong public API or CLI shape | Real public-session simulations, packed consumers and CLI metadata/dispatch tests | Producer and consumer contracts agree on executable operations, not just a permissive test double |

## Durable control metadata delivery

The signed control transaction records one complete metadata intent and a local
monotonic revision. The same intent covers public-read, private-log and Paranoid
flags. A D1 update applies only if its revision is newer than the stored one.
An acknowledgment retires only that exact local revision. Intent and revision
are stored with the control facts; local acknowledgment writes are transactional.
The alarm retries pending work after failure. The mirror supplies host routing
and discovery metadata; it never replaces independent Chronolog authorization.

Chronolog's `OwnershipFences.tla` checks stale-read rejection and cache
non-interference in a finite two-transition model. Mutations refute both
value-only comparison and cache-identity comparison. The implementation observes
actual metadata transitions independently of read-cache residency, including raw
SQL writes. Cache refresh alone cannot retire a valid discovery listener.

Chronolog's `ControlMirrorDelivery.tla` exhaustively explores its finite
three-revision model, including a value cycle, arbitrary delivery order,
duplicate sends, failed requests and lost volatile replies. Deliberately removing
the remote fence, exact acknowledgment or durable intent must produce a
counterexample. This is a bounded abstraction, not an implementation proof.
The real D1 tests independently track committed policies and delivered revisions;
they check the adapter's results after every generated action. Eight fixed seeds
cover 40 actions each, followed by network healing and a convergence assertion.
Add minimized failing schedules as named regressions, retaining their seed.

Convergence assumes finite outstanding work, eventual database availability and
fair alarm/delivery execution. There is no liveness promise during a permanent
partition. Existing edge/cache retention windows still apply; withdrawing a
public flag cannot retract plaintext already delivered or cached.

## Test new boundaries

For authorization, storage and sync changes:

1. State the safety invariant and the assumptions needed for convergence. Include
   intermediate states and failure points, not only the final materialized root.
2. Use real signed inputs and assert accepted outcomes for the positive witness.
   Compare warm results, failed attempts, exact retry and cold reopen with an
   independently replayed reference where applicable.
3. Delay the real read or write at each meaningful asynchronous boundary. Exercise
   completion reordering, duplicate delivery, A→B→A changes and lost replies.
   Inject actual storage failures inside transactions; a rejected proof is not a
   storage rollback test.
4. Check that the former implementation or a deliberately weakened model fails.
   A passing model without reachable witnesses and negative controls can be vacuous.
5. Keep short deterministic regressions in the ordinary gate, with seeded
   schedules and bounded model checks there too. Larger network/browser campaigns
   supplement these checks. Keep trace contents free of credentials and plaintext.

The Node CI gate serializes test files, while each fixture still exercises its
concurrent peers and controlled race schedules. This keeps independent expensive
histories from consuming one another's finite deadlines; no workload or timeout
is reduced or raised. Chronolog's `test:fast` also enforces its documented serial
execution, including when release jobs do not append scheduling flags.

`npm run test:server` includes the D1/DO checks and fixed seeded schedules.
Chronolog's normal test gate includes the TLA checks and their mutations; its
Node/Chromium determinism and Lean gates remain separate checks. The browser
chaos suite additionally exercises actual transport, offline persistence and
peer convergence. These checks do not qualify new ZK guest images or receipts.
