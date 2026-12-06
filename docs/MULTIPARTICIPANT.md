# Multi-participant composition

Same-profile browser tabs share one retained signer and IndexedDB journal. Each tab
has a dedicated Worker and local attachment, and networks for itself (host sync,
discovery and peer links) as its own connection ([multi-tab](MULTI_TAB.md)). Independent agents use separate admitted profiles when
they need independent rights or revocation.

The optional `@tendriller/core/collaboration` package supplies a hash-pinned
ES Module reducer backed by SQLite-CAS. It enforces addressed requests, frozen
contribution slots, claim fences, results, cancellation and aggregation. Each
accepted journal entry records the actual signer and `opId` from the reducer
transaction context.

Live attachment identity is bound by the owner. In durable application history,
endpoint, publication and run labels are **signer assertions**: an authorized
writer can submit raw signed programs without the convenience facade. The public
queries therefore label historical source metadata `signer-asserted` and replace
its device ID with the verified execution author. They never promote a stored
`owner-bound` label into independently verified historical evidence.

Every request, current claim, result, message, cancellation and aggregate also
exposes an `operation` reference containing application ID, actual author,
operation ID and stable `opId`. The reducer captures these values from the signed transaction. A
writer cannot supply another proposal or overwrite that reference with fields in
JSON.

| Identity | Meaning |
| --- | --- |
| Application / page | Shared operation set / hosted publication handle |
| Principal / device profile | Approved human or agent / retained local signing configuration |
| Device | Actual cryptographic signer |
| Owner instance | Current process owning that profile |
| Endpoint / incarnation | Attached client / one live attachment lifetime |
| View / draft | Local editing scope, independent of signing authority |
| Agent binding / run | Independently approved gateway caller / execution attempt |
| Interaction / slot / claim epoch | Durable request / frozen contribution / current provisional execution fence |
| Operation / proposal | Signer-scoped semantic command / immutable signed proposal ID |
| Consumer / cursor | Independent observation progress and its revision/filter scope |

## Responsibilities and guarantees

Observation may fan out. Execution requires an addressed request or an accepted
claim. In the current replay a slot has at most one winning claim, but that is a
provisional outcome. An earlier operation that arrives later can change the
winning claim or reject a result that looked accepted, and the view is rederived
from a coherent snapshot. Neither stops CPU work or recalls an external effect
already dispatched by a disconnected worker. A result names its complete original
claim fence (claim epoch, claim `opId`, run and endpoint incarnation).
Handoff and rebinding require explicit guarded operations.

Closing a view cancels that view's waits, streams, and captured reads. Saved work
remains in the owner's journal. Cancelling a wait, requesting task cancellation,
and accepting cancellation are separate operations. Exact retry preserves signer,
operation, payload, `opId` and author timestamp. A deliberate new request
after a configured closed-time exclusion has a new operation identity.

Results retain their original author, run, claim, and content. Late results remain
inspectable with a superseded, cancelled, or review disposition. Fan-in counts the
frozen slots, never tabs, sockets, or observed presence. All-slots, first-accepted,
and manual synthesis are explicit policies. Partial results are visible as partial.

External effects require a durable conditional journal outside the revisable operation set,
a stable provider idempotency key, fresh authorization, and reconciliation. A lost
receipt is outcome-unknown. No component promises exactly-once external effects.

Addressing and filtering do not restrict history readership. Private projections
need separate grants/keys or an explicitly approved sanitized export. Camera,
microphone, focus, navigation, and speech stay under the receiving view's control.
When distinct participants need genuinely separate UIs over the same Chronolog
state (for example, preparing a `supervisor` dashboard branch alongside `main`, or
letting each participant's agent evolve a personal branch without write access to
`main`), use **Published Branch Views** (`P~<branch>/`, per-participant default
routing, and branch-level read/write ACLs; see
[Self-hosted source & Published Branch Views](SELF_HOSTED_SOURCE.md#4-published-branch-views-pbranch-participant-routing--branch-acls)).
To prepare a companion UI and invite a participant by email before they even have a
Tendriller account, publish the branch (`git push -o publish origin supervisor`),
issue `tendril page invite <slug> --email boss@acme.com --role writer --branch supervisor`
(which returns `readLinkToken: "invite:<inviteId>"`), and optionally lock the branch
with `tendril source branch-policy <slug> supervisor --read restricted --read-links invite:<inviteId> --hidden`.
On sign-in they are email-verified, auto-admitted by the running agent, and routed
directly to `supervisor` at root `P`.
Remember that branch read ACLs gate UI code only; pair with Chronolog key groups
or private groups whenever underlying state must also be confidential.

## Compose the public modules

Open the browser facade with the verified first-app kit’s owner helper.

```js
import { openBrowserOwner } from '@tendriller/core/browser-owner';

const attachment = await openBrowserOwner({
  workerUrl, profileId, applicationId, configuration,
  context: { viewId, documentPath: location.pathname },
});
```

Register the Worker with `servePageWorker` at module startup. For a new app,
use `createCollaborationDefinition` to produce `definition`, `imports`,
`packages` and `topics`. Register the returned imports or package and topics
in genesis, and use the same definition on each client. The reducer creates its
journal within an ordinary operation. Only the configured signer IDs have the
app's extra collaboration administrator rights.

```js
import { createCollaborationClient, createViewStore } from '@tendriller/core/collaboration';

const store = createViewStore({ storage: localStorage,
  applicationId: session.applicationId, profileId, viewId });
const work = createCollaborationClient({ session, store });
const request = await work.request({
  interactionId: 'review-proposal-42', kind: 'review', title: 'Review proposal 42',
  input: { proposal: immutableProposal },
  target: { kind: 'workerGroup', groupId: 'reviewers', mode: 'claimOne' },
  responsePolicy: 'allSlots',
  slots: [
    { slotId: 'feasibility', eligibleSigners: [feasibilitySigner] },
    { slotId: 'risks', eligibleSigners: [riskSigner] },
  ],
}, { operationId: 'request-proposal-42' });
const outcome = await request.materialized();
if (outcome.outcome !== 'accepted') throw Error('Inspect the rejected request');
// The result is the current provisional outcome; request.stored was already true.
```

Each eligible worker uses its own client to `claim` its slot with an expected
epoch. It reads the accepted claim before executing work, and submits `result`
with that exact claim epoch, claim `opId`, run and endpoint incarnation. A
successful command receipt alone is not proof that a result was accepted:
inspect its domain `disposition`, which can change when earlier operations
arrive. After review, `finalize` supplies the exact parent version and selected
result IDs. It is aggregation, not cryptographic finality. Membership changes
cannot silently alter the frozen denominator. Handoff and cancellation
acknowledgement have explicit commands and fences.

Use `inspect(interactionId)` after a lost response, `waitForOutcome` for a
cancellable observation, and the returned full `operation` for exact journal
inspection (`stored`, `materialized()`, `retained()` and `finalized()` are
independent; `finalized()` fails as unsupported under the default `open` history schedule). Cancelling the waiter does not call task cancellation. Irreversible work uses the optional `@tendriller/core/collaboration/effects`
module. An ordinary pinned release command binds one reviewed intention and
payload. The same source log's settlement path must cover that accepted decision
under a qualified stable interpretation before the dispatcher receives a release
handle. Custom retrospective meaning remains unsupported for irreversible release;
input membership alone is insufficient. The dispatcher retains delivery attempts
and receipts outside application rollback, reconciles the original idempotency
key, and preserves unknown outcomes. The provider's explicit deduplication contract
determines whether retrying an uncertain request is safe.

## Bounded reads

Use `client.tasks({ limit, cursor })` for current task cards, `client.results` for
full result evidence, and `client.thread({ threadId, limit, cursor })` for a selected
conversation. Task cards include current claims and complete accepted-result
summaries, so the visible result page never changes the contribution denominator.
The legacy `snapshot()` is a bounded preview with explicit continuation metadata.

A continuation belongs to its complete captured revision and query
filters. If participants continue writing while someone browses several pages,
use `const reader = await client.capture()` and issue those reads through the one
reader. Close it when the view leaves or refreshes. Changing scope requires an
explicit restart; `CURSOR_RESET_REQUIRED` never silently skips changed history.
Current task versions still count all admitted task facts, including records
outside the displayed page, and continue to guard cancellation and synthesis.

Captured readers require unrestricted SQL query authority. An attachment limited
to approved named queries uses `client.tasks`, `client.results`, or `client.thread`
within its allowlist. An events grant alone does not authorize SQL, and no paging
helper broadens the attachment's capabilities.

## Membership, observation and diagnostics

`await session.authority()` returns a cloned current public signed authority
bundle from the owner, without initializing the data engine or making a host
request. Verify it against the pinned descriptor to build the roster. This
accessor needs the attachment's diagnostics capability. Combine authenticated
membership with expiring presence for display; never derive grants from presence.
`participantModel`, `receiptModel` and `mountParticipantPanel` provide optional
presentation. Participant updates preserve focused controls and selection while
revocation disables requests. They do not activate cameras, speech or navigation.

Ordinary UI refresh uses coherent queries and `session.changes`. Pure derived
state uses Chronolog projections, whose reducers may replay and must have no
external effects. A durable background handler owns a separate consumer ID and
checkpoint; filter, revision or retention changes require an explicit reset. The
hosted MCP route offers only on-demand catch-up (`read_application_events`), never a push.
Observation never acquires a task claim.

With `tendril agent run` running, use the public CLI diagnostics on one page:

```sh
npx tendril --page notes self
npx tendril --page notes endpoints
npx tendril --page notes doctor
npx tendril --page notes operation ORIGINAL_OPERATION_ID
```

The agent program's page owner assigns endpoint/incarnation and binds a trusted
native credential to its stable caller namespace. A new CLI process detaches
locally after its call. A different signing profile needs its own separately
enrolled device and workspace. Failure to attach (`OWNER_UNREACHABLE`) is an
error; it never silently creates another signer.

## Bounded supported composition

The default owner admits 32 attachments, with 16 requests, eight streams and
eight captured views per attachment, subject to owner totals of 512 requests,
256 streams and 128 views. The SQL definition defaults to 32 frozen slots,
eight active claims per signer, 64 results per slot and 4,096 requests. These
limits may be reduced; increasing the domain limits requires a new qualified
definition. Task lists and historical evidence use bounded pages; a snapshot
reports incomplete sections and their continuations explicitly.

The independent public consumer measures eight actual signers with 32 simultaneous
local attachments and records its exact topology, timing samples and memory use.
This is a local qualification profile, not an Internet latency promise. The
events browser suite separately exercises actual SharedWorker and elected-owner
modes. The SQL/WASM browser consumer qualifies dedicated elected ownership and
explicitly rejects unsupported SharedWorker storage.
Signal queues, encrypted fallback frames, native IPC and gateway deliveries have
independent bounds so a slow client cannot turn disposable progress into an
unbounded durable queue. Named agents share their human owner's admission
budget while retaining independently revocable routes.

## Version and release boundaries

Implementation started from core `14d809d2f172fb5ba4f4d42b96770758cb422a21`,
which had already merged the general-application MCP candidate in PR #62.
This composition extends that generic gateway's event export with
independent approved callers, explicit provider selection and scoped operation
references. It does not introduce a second application execution service or
merge the older divergent application stacks.

Facade ABI, application definition version, publication and gateway/export schema
are independent versions. Incompatible owners reject attachments with an upgrade
action. Applications adopting the SQL collaboration schema create it through
ordinary authorized transactions; publishing a UI neither runs DDL nor migrates data.

The implementation branch records source and executable qualification separately.
Local protocol/browser tests cannot establish real mobile suspension, an Internet
latency budget, or the ability to wake an ended conversation on a provider. Those
claims require the corresponding actual environment and evidence.
