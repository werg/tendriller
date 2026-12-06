# Session bootstrap and ownership

The runnable [first-app tutorial](BUILD_AN_APP.md) supplies the actual composition (`tutorial/setup.mjs`, `tutorial/shared/native-page.mjs`, `tutorial/templates/notes/worker.mjs`); this reference explains the boundaries when adapting those files. Use [Build an app](BUILD_AN_APP.md) and the complete event/SQL [state-model starters](STATE_MODELS.md) from its verified first-app release kit. There is no `deployment.mjs` import. Authored consumers import public package entrypoints only.

## Keep the identities distinct

| Identity/authority | What it permits |
| --- | --- |
| Agent token (`ta_`) and page URL | The agent's one account-level host credential (explicit per-page grants and scopes; not data decryption) and one hosted page's address |
| Workspace shared signer as publisher | The agent's one opaque signing key (shared by all its pages, not a per-page key) signs immutable UI/code under the prepared host publisher policy; the publisher right needs no reader/writer/root grant. As creator (`npm run init`) the same key is the page's root principal and first administrator; `initialized.json` marks that this page's data store exists |
| Workspace wrap keys | The agent's single ML-KEM-768 key-wrap identity, shared by all its pages (`.tendriller/agent/wrap-key.json` holds `{publicKey,privateKey}`, a 2368-hex public key and 64-hex private seed; `credential.json` records the registered `wrapKey`; `workspace.wrapKeys()` opens it). Members wrap each page's epoch keys to it; its private seed never leaves the workspace |
| Device wrap key | The device’s own retained ML-KEM-768 key-wrap identity (`device.wrapKey`) |
| Host attestation key | The host's ML-DSA-65 key. It signs short-lived account-bound `HostAttestation`s of device keys, which genesis pins as `admission.hostKey`; it never signs membership |
| Browser/native signing identity | Authorship of exact durable proposals, with authenticated crypto membership. All of one agent's pages share its one signing key, each with its own device store |
| `reader` / `writer` | Independent crypto/data-session eligibility; neither implies SQL object permissions |
| `administrator` / `publisher` / checkpoint signer | Administration and publication are separate grants. The history schedule identifies eligible checkpoint signers (administrators, or members holding its `scope`) |
| Application SQL grants | Ordinary authored namespace/object/row/column permission state, evaluated at chronological execution |
| Profile owner lock | One physical signer/store on one device, not a global application-order authority |
| View/agent binding | Bounded attachment and approved tool capability scope, independent from membership and caller labels |

The host page selection identifies the delivery scope. `bytesToHex(genesisLogId(genesisBytes))` identifies the Chronolog log. Use the session’s log ID for signed facts. Genesis seeds `$admission`, `$keys`, `$reducers`, `$seals` and `$publications`. Replicas derive later control state from signed operations and verify checkpoint evidence against the log’s history policy.

## Fresh creation, in order

1. Same-origin service/discovery/readiness and immutable kit verification.
2. Register the workspace agent once (`tendril workspace init|join|key|adopt`; one credential and one signing key) and create the page (`npm run page:new -- <slug>`; the creating agent is granted it automatically). Retain the private workspace.
3. `npm run init -- <slug>`: prepare host metadata `{publisherKeys,tools?,executionProfile?}` (the host accepts only these fields), then create the page data as its creator: `openPageGenesis({applicationId, imports, topics, admissionSchedule?, seals?, keysPolicy?, packages?, bundle?, ...})` builds the v2 `LogGenesis` with pinned reducer modules, `$admission` (history schedule from `admissionSchedule`; ordinary apps keep the default `open`), `$seals`, `$keys` (key groups with pure PQ ML-KEM-768, Key-Tagged TreeKEM and anonymous padded envelopes) and the epoch 0 key of the `default` group, retains the exact genesis and epoch 0 key before `initialize`, and `initialized.json` is written. `--owner-grant admin|writer|reader` (default `admin`) sets the signed grant owner-account devices receive. `--browser-first` skips creation; the first browser then signs the default grant, which an administrator can change with `tendril page owner-grant`.
4. `npm run deploy -- <slug>`: build and sign the complete UI. Publisher authorization is independent from the data descriptor/database schema.
5. Give the person the ready page URL and keep `npm run agent` running. Their sign-in yields a host attestation of the browser's device key and wrap key; the agent admits that owner-account device and wraps the keys to it. On a browser-first page the first browser is the creator, and the agent is admitted from its signed host grant.
6. Additional devices, agents and invited people use the same admission (see [membership](MEMBERSHIP.md#genesis--1-rtt-admission-lifecycle)). Account access alone never reconstructs a data key.

An account login is not a device grant. The agent token is not a device signer. A publisher grant is independent of data access and control administration. A page release does not initialize or replace an application session. The agent's grant lets it create the page keys and publish within the common publication capacity and the unclaimed page's 24-hour expiry; the owner later signs in to open the ready page, with its devices admitted into the existing membership without reset.

See `tendril page init|publish` (`@tendriller/kit/publish`), `@tendriller/kit/helpers/prepare-host`, `@tendriller/kit/helpers/page-data`, `@tendriller/kit/helpers/browser-bootstrap` and `@tendriller/kit/helpers/devices-view`. Private intents/signing identities/epoch keys remain outside `page/`.

## Local opening before network discovery

The starter opens the retained device in `servePageWorker` and passes it to
`openPageGenesis` with the page client and pinned selection ID. The helper checks
the local genesis cache first. A cold boot gets the genesis, public control ops,
CAS nodes and checkpoint evidence together from `application?bootstrap=1`.
Creation retains the exact genesis and epoch key before initialization. After a
lost creation race, the helper opens the winner’s genesis and control bundle.

Construct `createApplicationSession({ device, definition, genesis: opened.genesisBytes, casNodes: opened.casNodes, epochKeys })`.
Merge `opened.publicOps` and `opened.checkpoints` as public facts before attaching
the page facade, as the native and browser starter helpers do. An established
device can open and author using its retained store without a host request.
Application schema and policy changes use ordinary signed operations.

## Attach control, then participation

Create the page client (`createAgentClient({service, token}).page(pageId, {applicationId})`; its control streams share the agent's one hub WebSocket) using the stable application
ID, then keep the starter's platform owner helper. Native owners call
`participateNativeApplication`; browser owner factories use the injected RTC
opener with `participateApplication`. Both consume the same exported transport
policy and automatic fallback; see [the canonical peer connection guide](PEER_CONNECTIONS.md).

Direct RTC is the normal path, including the installed native capability and the
page-side browser provider. No native-RTC installation detour or application-owned
connection selector is required. Keep signing, state and peer authentication in
the existing owner, and never substitute an always-failing RTC opener. The session
owns retries and recovery. Verify actual direct application traffic and automatic
fallback, rather than treating a connected WebSocket as proof of P2P.

Read `session.status` for actual data state, including `connectedPeers` and
`connectionRevision`, and observe it with `session.onStatus`. The optional
participation controller you create with `participateApplication` (browser) or
`participateNativeApplication` (native) separately reports discovery and
connection progress through its own `status` and `onStatus`. The admission controller's
`state.phase` separately reports `waiting-admission`, `waiting-approval`,
`waiting-keys`, `admitted` or `removed`. No participant needs to be reachable for
local authoring on an admitted device.

## Admit devices without distributing secrets

`createAdmission(session,{peers,wrapKey,store,subject:'device'|'agent'})` is the one admission controller, used by the browser Worker (`admitBrowserSession`) and every native agent page. As a newcomer it obtains and renews its host attestation (presenting a stored invite when there is one), waits, and installs the epoch keys members wrap to it. As a member holding the current key it verifies pending attestations against signed state, admits eligible ones in one signed revision, and keeps every reader's keys wrapped. The published code never receives the agent token, native signer or plaintext epoch key; the browser uses its page's same-origin cookie for host access and its own device identity for the signed session.

The controller returns `{state,subscribe,refresh,extensions,call,close}`. Pass `extensions` to `createApplicationOwner(session,{extensions})` (the browser Worker's `openSession` returns `{session,extensions,close}`); views and the CLI call `session.extensions.call(name,args)`:

| Action | Effect |
| --- | --- |
| `admission.state` / `admission.refresh` | Current `AdmissionState` (phase, mode, ownerGrant, agentGrant, signalPolicy, members, pending, invites, notices) |
| `admission.approve(publicKey,{writer?,administrator?})` | Administrator: admit a pending device (paranoid mode, other accounts, previously removed keys); without flags an owner-account device gets the policy grant, an invitee its role, another account editor rights |
| `admission.remove(publicKey)` | Administrator: sign the member's revocation and a new epoch wrapped only to the remaining members |
| `admission.paranoid(true\|false)` | Administrator: paranoid mode on or off (no value answers the state). On: one op sets the std policy mode `paranoid` and clears `$reducers.unmetered`; passkey keyrings are removed. Members admitted before stay. See [Paranoid mode](SECURITY_SCENARIOS.md#paranoid-mode) |
| `admission.ownerGrant('admin'\|'writer'\|'reader')` | Administrator: sign the policy grant owner-account devices receive on admission (default `admin`) |
| `admission.agentGrant('admin'\|'writer'\|'reader')` | Administrator: sign the policy grant attested owner agents receive (default `writer`, which publishes); any member admits an attested agent with exactly it |
| `admission.grant(publicKey,{writer?,administrator?})` | Administrator: change a member's rights |
| `admission.addKey(publicKey,wrapKey?,{writer?})` | Administrator: add a key no host attests, such as the hosted MCP identity an owner device creates (no wrap key means it never receives wrapped keys) |
| `admission.invite({binding,role,expiresInMs})` | Administrator: sign an invite; returns `{inviteId,fragment}` for the link `PAGE_URL#invite=<id>.<secret>` |
| `admission.revokeInvite(inviteId)` | Administrator: sign the invite revoked |
| `admission.redeem(fragment)` | Newcomer: present an invite from the link fragment |

Owner notices are `{topic:'admission',state}`; `state.notices` kinds are `new-device`, `pending` and `removed`. Pass `onNotification: () => admission.refresh()` to `participateApplication`/`participateNativeApplication` so host page notifications wake the controller.

## Compose the browser facade

The Worker calls `serveBrowserOwner` from `@tendriller/core/worker-owner`.
Register the owner listener synchronously, then load configuration in its
`load({ signal, configuration })` callback. Pass inline configuration from the
signed page to skip the Worker’s configuration fetch.

`openBrowserOwner` attaches each page to its own dedicated Worker. Same-profile
tabs share the retained IndexedDB identity and signed facts. The active network
leader owns host discovery and relay traffic while local reads and writes remain
available to each tab. Each tab owns its local view, media and direct RTC handles.
Use the starter owner and keep the same profile on reload or resume.
```js
const attachment = await openBrowserOwner({
  workerUrl, profileId, applicationId, context: { viewId },
  configuration,
});
const session = attachment.session;
window.tendril.application.install(createApplicationBackend(session));
```

The runtime matches `backend.applicationId` to `selection.id`. It requires durable submission, coherent views/changes, independent operation inspection, exact retry and subscriptions—not ordering/recovery capabilities. Detach cleanly on `pagehide`; never erase pending operations. Preserve finite local RPC deadlines.

## Optional background participation

`participateApplication(session,{peers,openDirectConnection})` runs after local opening and returns immediately. It uses existing direct RTC, isolated reliable/live lanes, encrypted relay fallback, account-bound introductions and bounded retry budgets. The admission controller verifies incoming public facts through the local session. It never blocks Save. `participateNativeApplication` supplies optional Node RTC mechanics for an admitted native device.

Open root locks before opening signer storage. Native tools attach to the existing private IPC supervisor or deliberately use a separately admitted profile; an unavailable supervisor never authorizes another signer. Report its actual process lifetime. Optional agent/tool-provider dispatch and idempotency are not application ordering.

## Admission wire contract

Use `@tendriller/core/authority` (`createAuthorityClient`) for transport and `@chronolog/authority` for canonical record encoding/signature verification. `{record:lowercaseHexCanonicalBytes}` preserves bigint timestamps and bytes without JSON narrowing. Agent routes (`/api/agent/pages/<page>/peers/…`) and the page origin (`_tendril/peers/…`) share one implementation.

- `GET application?bootstrap=1` returns `{selection,configuration,genesis,hostAttestationKey,admissionAccounts,control:{publicOps,casNodes,checkpoints,revision}}` in **1 RTT**. Pass the captured control revision as `initialControlRevision` to `createAdmission` so cold browsers can hydrate from this bundle.
- `POST application`: `HostAppConfig`, authorized by host management scope. Identical preparation retries are accepted; changed immutable setup is rejected.

`POST peers/enrollment` actions (all run under the page's authority mutation lock):

| `action` | Caller | Input | Result |
| --- | --- | --- | --- |
| `enroll` | Signed-in browser account | `proof` (signed `EnrollmentRequest {applicationId,publicKey,wrapKey,issuedAt,nonce}` in **1 RTT**, where `applicationId` is the page's selection id from its configuration, never the log id; the only proof form, each `nonce` single use), optional `invite:{inviteId,secret}` | Metadata plus `attestation`. Works before the page has genesis |
| `enroll-agent` | Agent with a page grant | none | Metadata plus an agent `attestation` (also issued automatically when the grant is created) |
| `initialize` | Agent whose registered key is the genesis root, or the owner's browser account | `{genesis, casNodes?, publicOps?}` | Stores the genesis once (`application_initialized` 409 otherwise; an identical retry returns metadata) |
| `admissions` | Any page principal | none | `{pending: record[]}` (pending `signHostAttestationV2` records not yet in `$admission.members`) |
| `join_request` / `join_requests` | Signed-in browser / page principal | Signed `request` / none | Submit or list pending join requests |
| `notary` | Admitted reader | None | Request a host-signed replay derivation checkpoint over exact public history; on private pages it covers only control history and does not finalize private payloads |

### First visit: enroll at boot, admission pushed

A never-opened device does not wait for its session to enroll. `bootstrapBrowser` starts
`enrollEarly(...)` (from `@tendriller/core/admission`) beside the genesis bootstrap, in parallel
with the Worker start and the control-log merge: the proof needs only the device's identity and
wrap keys and the page's selection id. `isFirstVisit` decides: a device that already holds the
page's genesis (a warm visit) sends no enrollment and no snapshot fetch, and its admission
controller attests only if it is still no member. The fresh proof is single use as always. Pass
the promise to `createAdmission({ enrollment })` (`admitBrowserSession` does): the first pass
verifies the attestation once genesis pins the host key, and enrolls again only if it does not
verify or an invite was presented meanwhile. An admission signed before the session opened is
read by the control sync that follows the discovery socket's `ready`.

When a member's control push makes a waiting device a reader, the host sends that commit's
public control ops (and the public CAS nodes they name) to the device's open discovery socket as
`{type:'admitted',rev,publicOps,casNodes}` instead of the bare `changed` invalidation. Only a
browser socket whose `peerId` is the attested key, held by the socket's own account, receives
it; every other watcher gets `changed`. These are public control facts the device could read
through control sync, with its sealed lockboxes inside the admitting op, so the blind host's
partition is unchanged. `admission.notify` merges them through the session, which verifies
them as any facts; when they make the device a member, control counts as read at the pushed
revision and the next round fetches the mailbox at once. Frames other than `admitted` stay
within 128 bytes; an `admitted` frame is at most 256 KiB, and a larger commit is not pushed.

After bootstrap there is one fact path to the host: Chronolog HTTP sync-v3.
The admission and participation controllers share one `connectHttpSync` link
per session (`session/host-sync.mjs`, `mode: 'always'`) against the peer
client's `syncEndpoint`. `POST sync/control` exchanges public facts and the
public CAS they name. `POST sync/mailbox` exchanges opaque envelopes and
requires reader membership; each envelope must name this log and an epoch the
key group has reached, and anonymous authors need a `mailboxTag`. Replies report
`accepted`, `rejected` (`{id, code, retryable?}`), `casRejected`
(`{hash, code, retryable?}`; a full quota is retryable) and `unavailable` (ids the
host lists but cannot serve: mailbox tombstones); reply meta carries
`controlRevision`, `mailboxRevision`, `casWant` and `refused`. The link re-sends
retryable refusals (`rejected` once its retries are spent); a permanent refusal is
`refused` and, like an `unavailable` id, leaves later comparisons without failing
`converged` until the device's access changes. The session publishes them as
`status.extensions.hostRefused` / `hostStorage`. Catch-up merges and materializes
once per reconcile (`stageHttpSyncFacts`), not once per reply page. A busy host answers 429 `sync_busy`. Agents sync with the
`participants:connect` scope. Both routes are relative to `/_tendril/` for a
browser and `/api/agent/pages/<page>/` for an agent. See the
[host participant protocol](PROTOCOL.md) for routing and access details.

`initialize` decodes the exact genesis and replays its public control state.
The host checks the creator’s administrator rights and the prepared page
constraints before retaining it. In the default attested mode the genesis pins
the host key and authorized accounts. On browser-first pages the signed-in owner
creates genesis with the browser’s own keys.

Record shapes (hex keys, bigint milliseconds):

- `HostAttestation {subject:'device'|'agent', pageId, logId, accountId, email (verified lowercase or null), publicKey, wrapKey, label, inviteId, issuedAt, expiresAtMs (10 minutes), nonce (64 hex)}`, signed by the host attestation key. An agent's attestation names the page owner account (or `pending:<pageId>` before claim) and its `@handle` label.
- `AdmissionPolicy {mode:'attested'|'paranoid', hostKey, accounts: ('<accountId>'|'email:<email>')[], grant:{reader,writer,administrator}}`. Genesis (`createPageGenesis({…, ownerGrant})`, also accepted by `openPageGenesis`) defaults `grant` to `{reader:true,writer:true,administrator:true}`: attested owner-account devices become administrators, attested agent keys receive the grant without `administrator`, and invitees keep their invite role. In attested mode a compromised host or account login could therefore admit an administrator device; that admission is visible in every replica's device list and revocable by the other administrators.
- `$admission` member grants contain signing and wrap keys, reader/writer/administrator/publisher rights and optional scope or expiry.
- `PageInvite {inviteId, role:'reader'|'writer'|'admin', binding:{kind:'email',email}|{kind:'open'}|{kind:'public',max}, expiresAtMs (kernel-enforced: non-administrator admissions at or after it are `invite_expired`), maxUses?, secretDigest (sha256 of the 32 secret bytes), revoked}`.
- `$admission` members also record `admittedBy`. Host attestations are `chronolog/host-attestation/v2` payloads bound to `logId` and `expiresAtMs`; a member's admitted wrap key must match the attested one (`attestation_wrap_key_mismatch`).
- `$keys.groups[id]` holds each key group's lockboxes (every box names its suite) or TreeKEM CAS references per epoch. In a large group an epoch names a public-CAS lockbox set (`boxesRef` + `activeMembers`) instead of inline boxes, and a grant's box may be `{ ref }` to a CAS grant node; read a box with `resolveGrantedBox` / `readLockboxFromSet` (`@chronolog/peer-session`). `session.admitMember(...)` appends the grant and the `default` group's active and retained historical keys atomically. See [membership](MEMBERSHIP.md#key-groups-chronologgroups).

`enroll` with an invite checks, in the page transaction, that the head holds that invite unrevoked and unexpired, the secret digest, the email binding against the account's verified email, and an early cap check (`maxUses`: one member for `open`/`email`, idempotent for the redeeming account; `public`: up to `max`). The cap itself is enforced by the `$admission` kernel, which counts `uses` and refuses a non-administrator admission past it (`invite_exhausted`); expiry is enforced only by the host. Errors are `invite_invalid` (malformed), `invite_unknown`, `invite_revoked`, `invite_expired`, `invite_secret_invalid`, `invite_email_mismatch`, `invite_redeemed` and `invite_exhausted`. Without a configured attestation key the enrollment actions fail 503 `attestation_unconfigured`.

- `POST peers/publication`: independent signed publisher manifests and referenced immutable code assets. Code-revision concurrency is separate from data chronology.

Merge public operations, CAS nodes and admission evidence through `session.mergeFacts(...)`. The owning session verifies and replays them.

## Snapshot bootstrap

A fresh device may immediately render an encrypted materialized snapshot once it has keys and
verified application code. Non-paranoid browser owners request `backgroundReplay: true`; candidate
application data and eligible newer local edits form a disposable provisional view while originals
replay. `session.snapshotProvisional` and `status.presentation` expose that state. Paranoid sessions
keep verified reads. No candidate installs reducers, source code, releases, permissions or keys, and
no candidate supplies outgoing messages, receipts or verified exports. Replay confirms or discards
presentation (`rejectedSnapshots`) without losing retained edits. Foreign snapshots with non-default
key-group data are not accepted.

The Tendriller host reads each upload's sealed v6 bundle header with `readSnapshotBundleHeader` (no key: the sealer's signature, coverage digests and partition roots). The sealer must be an admitted writer, private bundles must be at the log's current epoch, and the op count comes from the header (`ops.count`). A device waiting for its key prefetches the snapshot during admission (a first visit starts the fetch at boot, beside the genesis bootstrap: `bootstrapBrowser` returns it as `snapshotPrefetch` for `participateApplication`) and holds back the initial mailbox download until the candidate is staged. While it waits, it also prefetches the mailbox envelopes the snapshot does not cover (`prefetchMailbox`, reconciled from the bundle header's covered ids) into a buffer of ciphertext, and merges them right after staging the candidate, so provisional first data needs no mailbox round after admission. Covered original envelopes are then fetched for independent verification; the candidate does not establish that the device holds them. The host serves the mailbox to readers and to the page owner's account, so this works for an attested device of the owner's account; an invited device is refused (403) until it is a reader and fetches the envelopes with its first round. The prefetch loosens no authorization. Eligible covered ciphertext can leave the hot mailbox for immutable history segments when verified embedded admission evidence attests the exact private frontier (`snapshotEvidence`), the sealer is a writing member, and each envelope is in the covered envelope set. Original envelopes remain recoverable. Without that evidence (the default `open` schedule), storing a snapshot leaves the mailbox unchanged. Snapshot storage, its seal and its admission evidence never replace independent replay or establish missing original-byte possession.

## Own shutdown and uncertain operations

`submit({updates,operationId?,authorTimestampMs?})` acknowledges durable local storage, not network execution. Materialized success/rejection is revisable at a coherent snapshot. Retention and history admission are independent. Preserve original identity, authored time and bytes after any uncertain reply; use `operations.get`, `inspect`, `operations.retry`, and subscriptions. Dry-run a risky command first with `session.simulate({updates})`. Every rejection except `operation_conflict` consumes the operation id. Under the default `open` schedule without a pinned frontier, finalized waits reject as unsupported. Excluded originals remain inspectable and are never silently rewritten.

A configured history schedule (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`) can close author-time inclusion, not sort operations. Its checkpoint signers need actual authenticated authority under `$admission`; unavailable signers do not block local authoring. Closing a frontier can exclude unseen offline work behind it. Keep this explicit in setup, UI and delivery.

For a page owner opened by `openPage(context)` in `pages/<slug>/agent.mjs`,
`tendril agent run` awaits the returned `owner.close()` when the page closes or
the program stops, before another process may reopen that page's store. Closing
only `owner.session` leaves supervisor resources behind. SIGINT/SIGTERM closes
every page owner, then the hub and the attach socket.

The `tendril agent run` process and the photo-inference launcher own their Node
process. After the application and all owned components finish cleanup,
they flush stdout/stderr and explicitly dispose that process: an Undici socket
can remain in `CLOSING` after owned shutdown has returned. This is process
disposal, not proof that every remote close handshake completed. Cleanup failure
after a signal stays nonzero and reports unverified cleanup; an output flush
failure or its bounded deadline also stays nonzero. The original device, inputs
and signed operation references remain the recovery source. No disposal timer
runs while the application or a cleanup promise is still active.

An imported `runInference` or page `openPage` never exits an embedding process.
The caller owns its other listeners and its final lifetime.
Tools `watch` and the preview HTTP server retain their explicit listener
lifetimes; this standalone tutorial policy does not terminate them.

Ordinary CLI commands attach to the running agent program with `--page <slug|id>`.
Closing that attachment detaches it without stopping the owner or sibling clients.
A command never opens a second signer; two owners must not open the same page
device store concurrently.

An application that owns a bare session must await `session.close()` before
reopening its store or terminating a gracefully closing browser Worker. Close
its RTC helper as well. Abrupt browser termination is a separate durability case
to test, not a substitute for normal cleanup.

Cancelling an operation wait or `session.operations.subscribe({signal})` cancels observation; it does not replace or erase the stored signed attempt. Inspect the original operation or retry it exactly. Keep page drafts and local operation references separate from Chronolog's one durable operation journal.

Use the [first-app acceptance steps](BUILD_AN_APP.md#6-verify-local-use-offline-readiness-and-another-device)
before claiming a working integration, then qualify deployment/network/engine
boundaries relevant to the real task.

### Network changes and local diagnostics

Keep the supplied browser owner: its authenticated RTC provider forwards actual
network/visible-resume events to the one participation controller. A usable relay
stays available while a direct-only replacement authenticates. Do not add a
transport retry interval or allocate another participant. Native hosts can forward
OS network notifications with `participation.reconsiderConnections()`; discovery
reconnection already supplies that event automatically. Events are coalesced and
rate-limited locally, with no idle probes.

Use `await session.diagnostics()` (or the participation controller's
`diagnostics()` where you hold it) to inspect authenticated routing and application
framing bytes without contacting the host. See [peer connections](PEER_CONNECTIONS.md)
for counter scope, cooldown and replacement behavior.
