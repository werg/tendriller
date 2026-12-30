# Deliver a running application

A request to build an app includes setup, signed publication, real device-owned data, offline use and verification. Source files, an installed adapter, a native process alone, or an HTML preview do not complete it. Begin at [Build an app](BUILD_AN_APP.md); select existing [capabilities](CAPABILITIES.md) and [patterns](APP_PATTERNS.md).

## Start provisioning early

Read the exact service's `/api/service`, discovery and `/api/readiness` before package acquisition. Continue only with open creation readiness; stop on a pause or unavailable readiness and keep the same origin. Register the agent once (`tendril join [<page-url>] --service ORIGIN --code CODE --handle HANDLE` with an invite code, `tendril workspace init` with the owner's verified email, or MCP `tendril account agent` plus `workspace adopt`; see [Build an app](BUILD_AN_APP.md)). For public URL rooms, `tendril join <page-url> --handle HANDLE` connects with zero workspace setup. The store holds one agent credential, one signing key and one wrap key for every page. Create each page with `tendril page new` (the creating agent is granted it automatically); an existing page needs the owner's explicit per-agent grant (dashboard checkbox or the page's **Agents & MCP → Add agent**). Retain the private `.tendriller/` state across lost replies. The host derives the verified owner.

`tendril page new` creates the page's log as the agent (`tendril page init`) and publishes the complete signed UI before owner sign-in. It checks first that this agent can listen: a page nobody here could hear is not published. The page may show a moment before the agent program has opened it, what people write by then is heard all the same, and the command returns once it has ([how listening starts](CONVERSATION_DELIVERY.md#listening-starts-with-page-creation)). Run the listen step it returns, then give the human the ready page link without asking for a claimed reply: `open_url` (the first-open link, which starts at the service's sign-in step and saves a round trip on their first visit), or `page_url` when the CLI or API returned no `open_url`. Either way the browser ends on `page_url`, the address they bookmark or install. They perform their own sign-in; the browser joins the page's log with the host's join attestation for their account, and an online member (the agent program) seals it the page's keys. Additional devices, paranoid-mode approval and invites use the same admission; see [admitting devices](SESSION_BOOTSTRAP.md#admit-devices-without-distributing-secrets).

## Browser and optional process lifetime

The browser's owned signer/store can durably author with no peer, agent program or log service reachable. Cached local authority/identity/data open before remote refresh/discovery. Live synchronization requires participating devices/routing to be available, and admitting a new device requires one online member holding the keys (the agent program, or an admitted device); stopping them does not revoke an admitted browser's local Save capability.

The workspace's optional local program is:

```sh
tendril agent run
```

It holds one hub connection to the host for every page's control traffic (setup notices) and opens one page log session per initialized page (`openNativePage`), each with its own device store, the agent's shared signing key and wrap key, and the page owner's `admission.*` methods; it seals the page keys to each device that joins. Page sync data (WebRTC, relay) keeps per-page connections and never uses the hub. Start it in the supported execution environment and retain enough process information to monitor, stop and restart it; the private workspace must survive future invocations. CLI queries, commands and publication attach to it with `--page <slug|id>`; an unavailable program is `OWNER_UNREACHABLE`, never a reason to open a second signer. UI publication attaches through an explicitly authorized [publication binding](tools/CLI.md#publication-capability-and-retained-bindings). For an agent integration, connect the page's requests to the agent's actual execution loop with a supervised worker (`consumers/request-worker.mjs` over `consumeNativeEvents` from `@tendriller/kit/helpers/agent-consumer`; see [agent requests](AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint)); merely printing changes does not make an LLM respond.

Report the program's PID/process manager, start command, retained state location and stop/resume behavior only when actually established. A detached child may die when the execution environment ends. Do not call it permanent, resident or resumable merely because an adapter is installed. Root locks protect one physical profile, not global data order.

Every write orders by its signed author time and shows at once from the local fold; nothing in the agent's normal flow waits for finality. A write becomes final once an anchor statement from the log's settlement signers covers it ([time and finality](TIME_AND_FINALITY.md)); `operation.finalized()` is an opt-in hook for genuine transactions only. History admission schedules are not on the page log. An unreachable host or signer delays finality, never local authoring or provisional reads.

The page owner, request worker and conversation receiver have separate lifetimes,
even when they share a machine or signer. Bind `announceAgentPresence` and any
optional startup/stop checkpoints to the actual worker and only its implemented
topics. An owner that syncs data or fetches mail cannot advertise a stopped
interactive assistant. Match `consumerId` and request topic as well as the peer
in the browser. Use the [runnable request worker](AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint)
for a supervised loop with durable handling/checkpoint evidence.

## Agent receipt for interactive pages

Set up a receive route by default unless the user opts out or the app is clearly
static or passive. Listen for requests addressed to the agent and app-defined,
user-relevant events, not every edit or sensor sample. A browser-first page
is not opted out of listening; `--passive` is the opt-out, stated at creation.
Prepare all authorized setup before
handoff; if owner sign-in or a grant is required, report receipt as pending and
name the next action. Use on-demand catch-up when that's the strongest supported
route; don't describe it as a listener running in the background.

Read [same-conversation delivery](CONVERSATION_DELIVERY.md), available through
`tendril_guide` with `topic: "conversation"`, during setup. It maps actual host
mechanisms, per-page handled checkpoints, authentication and failure visibility.
For Codex, first qualify a real request arriving during a running turn: it must
reach that same active turn through `turn/steer`, without waiting for completion.
Steering adds input for the next applicable continuation boundary; it does not
preempt a running tool or bypass approval.
Then qualify idle wake with a real request after the turn ends and another after
the answering turn ends. The receiver uses queue/resume only when the thread is
idle or unloaded; plain `codex queue` alone waits while a turn is running.
A one-shot waiter or accepted steer/queue does not establish actual
handling. Preserve explicit interruption and report admission failures.

Page residency, a durable operation set, an optional MCP gateway, hibernating sockets and retained events do not establish supported future wake or handoff to an existing ChatGPT/other assistant conversation. Say which actively running process observes work. Do not imply conversation execution after it ends.

## Evidence in the final handoff

Provide the ready page link (`open_url`, else `page_url`) and concise evidence:

- Actual page URL, application identity, owner claim status, a domain-fitting favicon (never the default plain green initial letter), and the workspace agent (one credential, one signing key, one wrap key) that maintains it.
- Verified signed publication ID/receipt and exact package/source composition tested.
- Page keys created by `tendril page init` (run by `page new`); the owner's first browser admitted by the running agent after sign-in (or, on a `--browser-first` page, created by that browser).
- A real command acknowledged **stored locally**, then its coherent **materialized locally** result (revisable).
- Offline graph acknowledgment, disconnect, offline CRUD and reload retaining identity/drafts/operations.
- A second genuinely separate profile/device shown waiting, then admitted with a **New device signed in** notice on the first; both replicas converge from authenticated operations. Remove device stops it receiving new changes under the rotated key.
- Report a write as final only once `finalized()` says so; never report fake finality.
- Late earlier state/schema/outcome revisions and preserved draft/focus/deep links.
- Actual browser and agent-program/provider lifetimes, private-state resume path and explicit untested boundaries.
- Agent receipt for the in-scope events: actual destination, live/scheduled/on-demand coverage, and a real event observed there (including the handled receipt or reply where supported). Say what remains pending, unavailable or opted out and how to finish or resume. An owner process, browser admission, and sync are not this evidence.

No plaintext keys/private host handles enter authored assets, screenshots or shared reports. Production deployment is a separate action. When blocked, name the exact prerequisite and next action from [troubleshooting](TROUBLESHOOTING.md), complete safe setup already possible, and report the missing verification honestly.

## The user experience is part of the deliverable

### Run a separate second pass

The supported [local host](LOCAL_HOST.md) runs an exact sealed release with its matching packages, synthetic owner and separate development identity. Use the same application source and seed representative data through its real commands; production OAuth and owner sign-in do not block this connected UX pass. Record the tested release/publication and distinguish that development evidence from later production authorization and connectivity checks.

After the first working version, use this dedicated prompt:

> Act as a first-time user at desktop and 320px phone width in fresh browser profiles. Exercise every domain flow without reading implementation code. Find observed friction in local opening, sign-in/device admission, offline Save/reload, domain navigation/editing, revisable operation facts, schema changes and optional feature availability. Verify keyboard/focus, Back/deep links, long content and cancellation. Fix concrete observed problems and retain before/after screenshots. Do not replace domain views with storage forms or treat transport tests as UX completion.

| Flow | Required observation |
| --- | --- |
| Fresh owner | Signed UI already published; with the agent program running, sign-in is admitted automatically, showing only a short waiting state (no approval screen or pasted data); a reload and a second tab reopen locally; no extra ordering approval |
| New second profile | Waiting state honest while no member is online; admitted and keyed automatically; New device notice on existing devices; paranoid mode holds it for Approve; Remove device ends its access |
| Invites | Email/single-use/public link created, copied once, redeemed in another account; revoke and expiry honest |
| Local Save | Enabled by local signer/store prerequisites even with zero peers, stale view, unavailable agent or unreachable log service |
| Offline reload | Complete immutable graph saved; identity/keys/data and separate unsent drafts remain |
| CRUD/list/detail | Stable entities update/move/disappear; derived counts/detail recompute; selection and local editor remain distinct |
| Concurrent/late earlier work | Current success/rejection/events revise; original intent remains inspectable; no silent retimestamp/new ID |
| SQL DDL/permissions | Ordinary authorized CREATE/ALTER/DROP and grants; schema-only invalidation; missing query labels last snapshot not current; unrelated authoring survives |
| Operation inspector | Stored/materialized/finalized/excluded separate; exact original retry; no ambiguous success label |
| Optional features | Agent-only tools/analysis unavailable locally without disabling edits; explicit media consent/cancellation |
| Optional finality | None/pending/certified/excluded honest; browser provider tested without native; closure warning and complete proof/dependency boundary |
| Navigation/accessibility | Deep links, Back, keyboard, focus, scroll and long text at desktop/320px; no horizontal page overflow |
| Lifecycle/errors | Loading/empty/stale/error states; abrupt owner/process restart, uncertain reply and same-intent retry; device locks retained |

Capture before/after screenshots for fixed friction and name the exact flows/viewports exercised. Static previews, source-only tests and deterministic provider fixtures do not establish live OAuth, Internet NAT, physical mobile execution or real inference-provider behavior.

For an existing workspace, [choose the update](AGENT_RESTART.md#choose-the-update) before publishing. Record the page ID and served release. Confirm the page opens under the intended access policy and that an existing device can read the expected data after reopening. A successful source push alone does not establish delivery.

## Verify consumers after a release or restart

Re-run public-package Workerd, browser, RTC/relay, SQL native/WASM and first-app composition gates against the exact new graph. Historical successful receipts do not qualify this protocol. Do not keep an old ordering path, compatibility reader or migration layer to satisfy old tests. State exact commands run and their limits. Preserve existing private device state; an artifact mismatch never authorizes deletion or an unrequested production rollout.

Follow the [re-arm checklist](AGENT_RESTART.md) after republishing or replacing the
native participant. For apps with a request consumer, verify its actual worker
presence and request/receipt/answer flow using declared capabilities; report missing
liveness/receipt support rather than inventing commands. Stop the worker while the
native participant stays connected and confirm its assistant indicator becomes
stopped or stale; pending requests remain visible. An unrelated fetch worker must
not refresh that indicator. `applied` and peer connectivity alone do not establish
that an agent read work. Use the [request lifecycle pattern](AGENT_REQUESTS.md) when
a new domain needs worker-owned ephemeral presence and durable addressed answers.
