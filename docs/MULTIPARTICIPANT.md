# Multi-participant composition

Same-profile browser tabs share one retained signer and IndexedDB journal. Each tab
has a dedicated Worker and local attachment, and networks for itself (host sync,
discovery and peer links) as its own connection ([multi-tab](MULTI_TAB.md)). Independent agents use separate admitted profiles when
they need independent rights or revocation.

Coordination between them (addressed requests, claims, results, fan-in) is
ordinary application state: write it as a reducer bound to a topic of the page
log ([State models](STATE_MODELS.md)), so every replica derives the same
outcome from the same signed writes. A reducer sees the actual signer
(`tx.author`) and the write's id (`tx.opId`); record those rather than trusting
author or endpoint labels in the payload, which are only **signer assertions**.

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
with `tendril --page <slug> source branch access supervisor '{"read":{"mode":"restricted","links":["invite:<inviteId>"],"hidden":true}}'`.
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

Register the Worker with `servePageWorker` at module startup and bind the
coordination reducer's topic on the page log. A worker that claims a slot reads
its accepted claim before executing work, and a result names the claim it
answers, so a late earlier claim that wins the slot visibly supersedes it. A
successful write receipt alone is not proof that a result was accepted: query the
reducer's state, which can change when earlier operations arrive. Ordinary
coordination acts on that provisional state; only a genuine transaction (a payment,
an exported certificate) should use the opt-in finality hook, see
[finality is an opt-in hook](APP_PATTERNS.md#finality-is-an-opt-in-hook).

## Membership, observation and diagnostics

`await session.authority()` returns a cloned current public signed authority
bundle from the owner, without initializing the data engine or making a host
request. Verify it against the pinned descriptor to build the roster. This
accessor needs the attachment's diagnostics capability. Combine authenticated
membership with expiring presence for display; never derive grants from presence.

Ordinary UI refresh uses coherent queries and `session.changes`. Pure derived
state uses Chronolog projections, whose reducers may replay and must have no
external effects. A durable background handler owns a separate consumer ID and
checkpoint; filter, revision or retention changes require an explicit reset. The
hosted MCP route offers only on-demand catch-up (`read_application_events`), never a push.
Observation never acquires a task claim.

With `tendril agent run` running, use the public CLI diagnostics on one page:

```sh
tendril --page notes self
tendril --page notes endpoints
tendril --page notes doctor
tendril --page notes data operation ORIGINAL_OPERATION_ID
```

The agent program's page owner assigns endpoint/incarnation and binds a trusted
native credential to its stable caller namespace. A new CLI process detaches
locally after its call. A different signing profile needs its own separately
enrolled device and workspace. Failure to attach (`OWNER_UNREACHABLE`) is an
error; it never silently creates another signer.

## Bounded supported composition

The default owner admits 32 attachments, with 16 requests, eight streams and
eight captured views per attachment, subject to owner totals of 512 requests,
256 streams and 128 views.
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
action. Publishing a UI neither runs DDL nor migrates data: a reducer changes its
schema through ordinary authorized writes.

The implementation branch records source and executable qualification separately.
Local protocol/browser tests cannot establish real mobile suspension, an Internet
latency budget, or the ability to wake an ended conversation on a provider. Those
claims require the corresponding actual environment and evidence.
