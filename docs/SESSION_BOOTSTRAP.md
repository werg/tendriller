# Session bootstrap and ownership

The runnable [first-app tutorial](BUILD_AN_APP.md) supplies the actual composition (`tutorial/setup.ts`, `tutorial/shared/native-page.ts`, `tutorial/templates/notes/worker.mjs`); this reference explains the boundaries when adapting those files. Use [Build an app](BUILD_AN_APP.md) and the complete event/SQL [state-model starters](STATE_MODELS.md) from its verified first-app release kit. There is no `deployment.mjs` import. Authored consumers import public package entrypoints only.

## Keep the identities distinct

| Identity/authority | What it permits |
| --- | --- |
| Agent token (`ta_`) and page URL | The agent's one account-level host credential (explicit per-page grants and scopes; not data decryption) and one hosted page's address |
| Workspace shared signer | The agent's one opaque signing key (shared by all its pages, not a per-page key) is its device identity on every page log, as account `agent:<id>`. An agent that manages a page opens the page's log before anyone claims it (`tendril page init`) and gives the claiming account the owner role; `initialized.json` marks that this page's data store exists |
| Workspace wrap keys | The agent's single ML-KEM-768 key-wrap identity, shared by all its pages (`.tendriller/agent/wrap-key.json` holds `{publicKey,privateKey}`, a 2368-hex public key and 64-hex private seed; `credential.json` records the registered `wrapKey`; `workspace.wrapKeys()` opens it). Members seal each page's keys to it; its private seed never leaves the workspace |
| Device wrap key | The device's own retained ML-KEM-768 key-wrap identity, kept with its log identity in the device's store |
| Log service key | The page host's ML-DSA-65 key (`issuerPublicKeyHex`, and `anchorKeyHex` for anchoring). It signs short-lived join attestations for a signed-in account's device (`log/attest`); a page log names it as a trusted issuer when it is created. By default it is also the log's settlement signer and signs its anchor statements; a page created with `finality: 'owners'` keeps it out. It never signs membership |
| Browser/native signing identity | Authorship of the device's signed facts on the page log. All of one agent's pages share its one signing key, each with its own device store |
| Log roles `owner` / `admin` / `writer` / `reader` | The device's rights on the log, from its account's role or an admitter's grant. Publishing a release and binding topics need the log's `bind` capability, which owners and admins hold. Neither role implies SQL object permissions |
| Application SQL grants | Ordinary authored namespace/object/row/column permission state, evaluated at chronological execution |
| Profile owner lock | One physical signer/store on one device, not a global application-order authority |
| View/agent binding | Bounded attachment and approved tool capability scope, independent from membership and caller labels |

The host page selection identifies the delivery scope. The page's log id (`app.logId`; `logId` in `GET _tendril/log/page`, `null` before the log exists) identifies the Chronolog log. The log's genesis names its domains: the app's topics in one domain, encrypted under a key group unless the page is public, and one domain per declared group. Topic bindings, roles, invites, group keys and releases are signed facts on the log's authority, which every device folds itself. The page log has no host snapshots: the service holds the log's signed facts, and each device folds what it pulls.

## Fresh creation, in order

1. Same-origin service/discovery/readiness and immutable kit verification.
2. Register the workspace agent once (`tendril workspace init|join|key|adopt`; one credential and one signing key) and create the page (`tendril page new <slug>`, which also runs the next two steps; the creating agent is granted it automatically). Retain the private workspace.
3. `tendril page init <slug>` (run by `page new`): state the application definition to the host for hosted MCP (`prepareHost`, `log/definition`), then open the page's log as its creator (`shared/helpers/page-data.ts`, which calls `openNativePage` and `openLogPage`). The agent creates the log, binds the app's topics on-log to their pinned modules, holds the page's keys, keeps the log in `.tendriller/pages/<id>/log.sqlite`, and writes `initialized.json`. `--owner-grant admin|writer|reader` (default `admin`) sets the role the owner account's signed-in devices get, and `--paranoid` sets the log's admission mode to `approval`. `--browser-first` skips creation: the owner's first browser creates the log, and those two settings are applied after its first open with `tendril page owner-grant` and `tendril page paranoid`.
4. `tendril page publish <slug>` (run by `page new`; run it again after changing the source): build the complete UI and publish it. The files go to the host first (`log/assets`). Once the page has a log, the release is a `release` fact on it (`session.publishRelease`, through the running agent program), which the host serves once the fact reaches it. Before the page has a log, the host serves the deploy as the page's bootstrap release (`log/bootstrap-release`) until the log names one.
5. Give the person the ready page URL and keep `tendril agent run` running. Their sign-in lets the host attest the browser's device for the owner account; the browser joins the log with that attestation, and an online member (the agent, as an admin) seals it the page's keys. On a browser-first page the first browser is the creator, and it gives the page's granted agents their role.
6. Additional devices, agents and invited people use the same admission (see [membership](MEMBERSHIP.md)). Account access alone never reconstructs a data key.

An account login is not a device grant. The agent token is not a device signer. Publishing is separate from data access: the agent's `publication:write` scope lets it upload release files and the bootstrap release, and a release on the log needs `bind`. A page release does not initialize or replace an application session. The agent's grant lets it create the page keys and publish within the common publication capacity and the unclaimed page's 24-hour expiry; the owner later signs in to open the ready page, with its devices admitted into the existing membership without reset.

See `tendril page init|publish` (`@tendriller/kit/publish`), `@tendriller/kit/helpers/prepare-host`, `@tendriller/kit/helpers/page-data`, `@tendriller/kit/helpers/page-worker`, `@tendriller/core/log-page`, `@tendriller/core/log-admission` and `@tendriller/kit/helpers/devices-view`. Private intents/signing identities/epoch keys remain outside `page/`.

## Local opening before network discovery

The starter Worker calls `servePageWorker` (`@tendriller/kit/helpers/page-worker`), which opens the
profile's IndexedDB store and calls `openLogPage` (`@tendriller/core/log-page`). `openLogPage` asks the
host about the page (`GET _tendril/log/page`: the log id, the log service's key, and the caller's
account and role), fetches the log's genesis, and opens a `LogApplicationSession` over the device's
store. A device that already holds the page opens from its store without the host (it keeps the
last page info and genesis) and catches up in the background. When the page has no log yet, its
signed-in owner, or an agent that manages it, creates one; anyone else gets `PAGE_LOG_MISSING`.
Once open, a device that may `bind` binds the app's topics to their pinned modules on-log, and
brings topics a setup bound (a process tree, an OS, a repository) to the standard programs its
build ships (`standardUpgrades`), keeping their own program, config and state. It moves a binding
only off refs its Chronolog lists as replaced (`supersededStandardModule`, an append-only history),
so an older build, which does not know a newer ref, leaves the binding alone. So a page bound
with an older Chronolog takes a fixed rule, such as who may press ^C, at its owner's next open,
with nobody pressing anything. Each is a rebind that names the program it replaces: two owner
devices opening at once leave one effective rebind, and a device without `bind` writes nothing.
Application schema and policy changes are ordinary signed writes.

If the host lost the page's log (`log/page` names it as `restoreLogId`, or it answers `LOG_NOT_FOUND`),
the page never starts another log. A device of the owner that holds the whole
verified history gives the host its log back (`app.restoreHost()`); any other device that kept it
opens offline with `awaitingRestore`, and one that did not gets `PAGE_LOG_AWAITING_RESTORE`.

For a page that no longer exists, or a log its administrators deleted, the host answers `LOG_GONE`
(HTTP 410), on the log service, on its signal stream and on `log/page`. A page's object is not woken
for it. An open session then goes off the network (`app.network`, `stopWhenGone`), its tab says so in
one sentence, and what the device holds stays readable. An archived, held or suspended page exists: it
answers 403 `disabled`, and its devices keep trying, ever less often.

The agent program does the same through `openNativePage` (`shared/native-page.ts`), under the
agent's shared signing and wrap keys, with its page API routes for page info, attestation and
opening the log.

## Sync and status

The session reads and writes through the page's log service (`_tendril/log/<method>` on the page
origin; a granted agent whose network refuses that origin uses the `agentLogUrls` that `log/page` names), which stores every write and its anchor statements. It keeps one watch open on `_tendril/log/signals`
and syncs on each pushed notice and on reconnect, polling only while no watch is up. Live signals
go through the same service when no direct link reaches a member. `status.online` says whether the
session reaches the service; `connectedPeers` counts the devices it is linked to directly (Chronolog's
peer mesh), one per device.

Read `session.status` for the data state (`phase`, `online`, `pendingOperations`, `lastSyncAtMs`,
`syncError`, `canAuthor`, `awaitingKeys`) and observe it with `session.onStatus`. The page session
adds `keyState` and `extensions.history` (`awaiting-admission`, `catching-up`, `current` or
`unknown`). `keyState` is `ready` only for a member that holds what it needs: it is
`missing-keys` while the device stopped at a fact it has no key for, while a write of its own waits
for a key (`syncError` `MISSING_GROUP_KEY`), or, natively, while it lacks the current key of a group
it holds. The admission state's `phase` separately reports `waiting-admission`,
`waiting-approval`, `admitted` or `removed`, and `waitingForKeys` says that a member lacks a
key. Tell a person only once `keysLate` is true, after a few seconds: a key on its way needs nobody. The exception is a device that never held a key (`holdsNoKey`) on a page whose host keeps none: it is offered Home at once. No participant needs to be reachable for local authoring on an admitted device.

## Admit devices without distributing secrets

`openLogPage` joins a signed-in device that is not a member yet with the host's join attestation (`POST _tendril/log/attest`; an agent's `log/attest` names account `agent:<id>`). A guest who came through an invite redeems it instead (`admission.redeem`), so the invite's role holds; a visitor without an account opens outside the log. On a page that requires approval the device stays a join request until an admitter lets it in. Once it is a member, online admitters seal it every epoch of each key group they hold; a device stopped at a fact it has no key for reports `awaitingKeys` and retries. Passkey, Home and invite keyrings let a device take its keys with nobody online ([Passkey unlock](PASSKEY_UNLOCK.md)). The published code never receives the agent token, native signer or plaintext epoch key; the browser uses its page's same-origin cookie for host access and its own device identity for the log.

Three more parties can carry keys or roles (design: `docs/design/HOME_KEYRING.md`):

- **Central access.** By default the host keeps a keyring per private page log (account `keyring:central`). An administrator device admits it as a key courier (`openLogPage` runs `syncCentralAccess`), and after each authority change the host seals the current keys to every member the group's policy admits that lacks them: owner devices, invitees, and open-role joins, with nobody else online. The trade-off is that the host could read the page. It is never on for a paranoid page. The owner turns it off (from Home, or `DELETE _tendril/log/central-access`), which removes the keyring, rotates the keys and makes the host forget the secret.
- **Home.** Home's keyring is an owner of each linked page, so Home can approve and decline join requests, remove devices, and create invites that carry the page keys, all with the page closed (`homePages.*`). Home's list of people is the source of truth: Home publishes it as a Chronolog delegation view, and a linked page (`linkPageToHome`, paranoid pages too) follows it up to `admin` (owner and administrator → `admin`, writer, reader; never `owner`). A following page has no default join role, so an account Home does not list waits as a join request, and an account Home drops holds nothing on the page, checked by the page's own log. Approving a listed account's device with `'inherit'` keeps its role following Home's list. The page's own removal wins.
- **Quorum.** A log can require M of N approvers (`governance.setQuorum`), which must be owners or admins; naming another approver is itself a proposal. It is a rule at `/` and covers who owns and administers the page, its rules, and replacing one's own recovery keyrings unless `renewOwnKeyrings`. One administrator still lets readers and writers in, by name, by an organization rule or by opening the page (such a rule never makes anybody an administrator). An invitation cannot wait for approval, so nobody is invited as an administrator under a quorum. `governance.state` says in `coversAdministrators` whether the page's quorum covers administrators; if not, `governance.setQuorum(state.settings)` proposes that it does. While a quorum is set, `admission.approve`, `remove`, `removeAccount`, `removeDeparted`, `paranoid` and `ownerGrant` return `{proposed}` instead of applying, and the change waits for endorsements.

`pageOwnerExtensions(app, { definition, onJoined, inviteEmail, departures })` (`@tendriller/core/log-admission`) provides the page owner's methods. The browser Worker (`servePageWorker`) and the agent program serve them with the session as owner extensions; views and the CLI call `session.extensions.call(name, args)`:

| Action | Effect |
| --- | --- |
| `admission.state` / `admission.refresh` | Current admission state (phase, members, pending join requests, invites, keyrings, notices, and for administrators `departures`: members whose membership of an organization ended); `refresh` syncs first |
| `admission.approve(publicKey, role?)` | Let a waiting device in with its account's role (or `role`; `'inherit'` keeps it following its account's sources, such as Home's list), or admit another device as a member (writer by default) |
| `admission.remove(publicKey)` | Remove a member and rotate every key group it held, or decline a join request |
| `admission.removeAccount(accountId)` | Remove every device of an account |
| `admission.removeDeparted(accountId)` | Remove an account listed in `departures`, its roles by name included, after asking the host again: `DEPARTURE_UNCONFIRMED` without its answer, `DEPARTURE_OVER` when the membership is back |
| `admission.paranoid(true\|false, { recoveryCode? })` | Paranoid mode on or off (no value answers the state). On: every signed-in device waits for approval, the owner account's included, and every keyring but the recovery code is removed. Only an owner's own device turns it off. See [Paranoid mode](SECURITY_SCENARIOS.md#paranoid-mode) |
| `admission.recoveryCode.set(code)`, `admission.recoveryCode.open(code)` | The recovery code of a page in paranoid mode: 32 random bytes as hex, made on the owner's device and never sent. `set` (owners only) replaces the earlier code. `open` lets a waiting device of any account in as an owner, with no other device online. A code that was used shows as `recoveryCode: 'used'` in `admission.state` until the next is set |
| `admission.ownerGrant('admin'\|'writer'\|'reader')` | The role the owner account's signed-in devices get (default `admin`) |
| `admission.invite({binding,role,expiresInMs})` | Create an invite on the log; returns `{inviteId, fragment, carriesKeys, link?}`. Hand out `link` when there is one: on a page that isn't open to everybody it is the service's invite route, where people sign in and are let through to the page. Otherwise the link is `PAGE_URL#invite=<token>`. An email binding is kept by the host (`log/invite-email`) |
| `admission.revokeInvite(inviteId)` | Withdraw an invite (and retire its keyring) |
| `admission.redeem(fragment)` | Newcomer: join with an invite from the link fragment |
| `admission.keyring.status\|enroll\|unlock\|remove` | Passkey keyrings ([Passkey unlock](PASSKEY_UNLOCK.md)) |
| `governance.state` / `governance.setQuorum({threshold, roles?, accounts?}\|null)` | The log's quorum, its approvers and pending proposals; require `threshold` approvals, or lift the quorum |
| `governance.endorse(proposalId)` / `governance.withdraw(proposalId)` | Approve a pending access change, or withdraw your own proposal |

Owner notices are `{topic:'admission',state}`; `state.notices` kinds are `new-device` and `passkey-added` (joined while the page is open), `own-device` (a device of the person's own account they have not confirmed on this device yet: `devices` holds one `{publicKey, label, way, atMs, by?, byLabel?}`) and `own-devices` (all of them, once, at a device's first opening). `admission.confirmDevices` with their keys says that they are the person's: a device that only signed in does no more than write until a confirmed device of the same person says so, and then does all that its person may (on the log, `app.confirmDevice`). It also marks them as known, in this device's own store and, on Home, in a signed write that the person's other devices accept if they already trust its author. The same owner serves `app.definition`, `log.bindings`/`log.bind`, `groups.*` and `source.*`; the Worker and the agent program add `forks.*`, `privatePub.*` and `branches.*`.

## Compose the browser facade

The Worker calls `serveBrowserOwner` from `@tendriller/core/worker-owner` (`servePageWorker` does).
Register the owner listener synchronously, then load configuration in its
`load({ signal, configuration })` callback. Pass inline configuration from the
signed page to skip the Worker’s configuration fetch.

`openBrowserOwner` attaches each page to its own dedicated Worker. Same-profile
tabs share the profile's IndexedDB store. Each tab owns its local view and media.
Use the starter owner and keep the same profile on reload or resume.
```js
const attachment = await openBrowserOwner({
  workerUrl, profileId, applicationId, context: { viewId },
  configuration,
});
installPageSession(attachment.session);
```

`installPageSession` (`@tendriller/kit/helpers/page-view`) hands the session's application, signals and links to the runtime shell.

The runtime matches `backend.applicationId` to `selection.id`. It requires durable submission, coherent views/changes, independent operation inspection, exact retry and subscriptions—not ordering/recovery capabilities. Detach cleanly on `pagehide`; never erase pending operations. Preserve finite local RPC deadlines.

## Native owners

Open root locks before opening signer storage. Native tools attach to the existing private IPC supervisor or deliberately use a separately admitted profile; an unavailable supervisor never authorizes another signer. Report its actual process lifetime. Optional agent/tool-provider dispatch and idempotency are not application ordering.

## Admission wire contract

The page's host routes. A browser calls them on the page origin under `/_tendril/`; an agent calls
the rows marked agent under `/api/agent/pages/<page>/` with its token, and the log service methods
on the page origin or, where its network refuses that, under the same agent base.

| Route | Where | Caller | Purpose |
| --- | --- | --- | --- |
| `POST log/<method>` | page, agent | Any device; granted agent | Chronolog `LogService` wire methods (sync, writes, content). Opening or adopting the log is for the page owner only |
| `GET log/page` | page, agent | Anyone; an agent | `{logId, issuerPublicKeyHex, anchorKeyHex, finality, accountId, role}`, plus `invite` for a guest who came through an invite and `agents`, `hosted` and `homeInbox` for the owner; before the page has a log, `home: true` where it is a Home; an agent also gets `mayCreate` and `agentLogUrls` |
| `POST log/attest` | page, agent | Signed-in account; granted agent | `{deviceHex}` → the host's join attestation for that device as the account (`agent:<id>` for an agent). 404 before the log exists |
| `log/signals` | page | Page devices | WebSocket: signed live signals, and the service's notice after each commit |
| `POST log/openLog` | agent | Agent with `host:manage` | Open the page's log before anyone claims it |
| `GET`/`PUT log/finality` | page, agent | Anyone reads; owner or agent with `host:manage` sets | `{finality}`, `host` (default) or `owners`: who anchors the page log. Fixed once the log exists (409 `finality_fixed`) |
| `PUT log/definition` | page, agent | Owner; agent with `host:manage` | The application's commands and queries, for hosted MCP |
| `POST log/invite-email` | page, agent | Owner; agent with `host:manage` | `{inviteId, email}`: bind a log invite to an email address; returns the service's invite link |
| `GET log/departures` | page, agent | Administrators; agent with `host:manage` | `{departures}`: accounts whose membership of an organization the page names ended (`accountId`, `group`, `groupName`, `reason`: `left` or `ran-out`, `since`, `held`, `holds`) |
| `GET`/`PUT`/`DELETE log/central-access` | page | Page owner | Central access status; turn it on (a new secret) or off (the keyring is removed and the keys rotate) |
| `POST log/home/<method>` | page, agent | Page devices; agent with `host:manage` | The owner's Home log (`genesisOf`, `boot`, `pullAfter`, `getLatestCheckpoint`, `certificatesAfter`), for following it as a source |
| `POST log/roster/<method>` | page, agent | Team members (on the team's Home); page devices; agent with `host:manage` | The team's roster log (the same methods), for following the team's roster view on the team's Home and pages |
| `GET`/`PUT log/home-seal` | page, agent | Anyone reads; owner or agent with `host:manage` stores | The page's Home keyring secret sealed to the owner's Home inbox key |
| `POST log/assets` | page, agent | Owner; agent with `publication:write` | `{have}` answers the release files the host is `missing`; `{assets}` stores them |
| `POST log/bootstrap-release` | agent | Agent with `publication:write` | Before the page has a log: the release the host serves until the log names one |

Invites live on the log: a role, `maxUses` and an expiry under a 64-hex invite id, with a token in
the link fragment (`invite=<token>`). The host keeps only an email binding. The invite route
(`/invite/<page>/<inviteId>#invite=<token>`) and `/api/invites/redeem` check the token, revocation,
uses, expiry and the binding against the page log.

## Own shutdown and uncertain operations

`submit({updates,operationId?,authorTimeMs?})` acknowledges durable local storage, not network execution. Materialized success/rejection is what the page shows; it stays revisable by late earlier writes until an anchor statement makes the write final. Ordinary flows never wait for that; see the [opt-in finality hook](APP_PATTERNS.md#finality-is-an-opt-in-hook). Preserve original identity, authored time and bytes after any uncertain reply: submitting the same `operationId` again returns the write already made. Use `operations.get`, `inspect`, `operations.retry`, and subscriptions. Dry-run a risky command first with `session.simulate({updates})`. Every rejection except `operation_conflict` consumes the operation id. Excluded originals remain inspectable and are never silently rewritten.

History schedules that close author-time inclusion are not on the page log.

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
reopening its store or terminating a gracefully closing browser Worker. Abrupt browser termination is a separate durability case
to test, not a substitute for normal cleanup.

Cancelling an operation wait or `session.operations.subscribe({signal})` cancels observation; it does not replace or erase the stored signed attempt. Inspect the original operation or retry it exactly. Keep page drafts and local operation references separate from Chronolog's one durable operation journal.

Use the [first-app acceptance steps](BUILD_AN_APP.md#6-verify-local-use-offline-readiness-and-another-device)
before claiming a working integration, then qualify deployment/network/engine
boundaries relevant to the real task.

### Network changes

The page session needs no network wiring from the application. It syncs on each notice the log
service pushes over its open watch and on reconnect, and polls only while no watch is up. Do not
add a transport retry interval. A session that still waits (unsent writes, a missing key, a failed
sync) keeps retrying on its own timer; read `status.syncError` and `status.pendingOperations` to
show why.
