# Cutover: Tendriller onto the log service

Status of the redesign's single cut (REDESIGN.md section 13). The service tier exists: each page
Durable Object and `server/node-service.mjs` host Chronolog's `LogService`, and `LogSession` boots,
syncs, verifies and hands over logs. Nothing a user runs uses it yet. The browser, native owners,
agents, hosted MCP and the page host still run the previous stack: `createApplicationSession`
(operations, `$control` topics folded by the materializer kernel), sync-v3 and the mailbox, host
control replay, snapshots and the history archive.

The cut replaces that stack whole. There is no period where both serve users; until the cut the
new path is built and tested beside the old one, then the old one is deleted in the same change
that switches.

## What carries over unchanged

Reducers and their runtime (QuickJS ES modules, packages, WASM, `chronolog:sqlite` over
SQLite-CAS, the standard library), signals, content and CAS, and the application API Tendriller
code and apps call (`topic`, `query`, `submit`, `command`, `onChange`, `status`, `content`,
`signals`, `groups`, `admission`, forks, simulate, ...).

## What changes

| Previous | Cut |
| --- | --- |
| operations, `publicOps`, encrypted envelopes | signed facts in domains, sequenced by the page's log service |
| `$reducers` bindings, `$seals` | on-log `bind` registers and `seal` facts in the authority |
| `$admission`, `$authority`, keyrings, recovery | Datalog grants, invites, caveats, attest/self-admission, pre-sealed boxes |
| `$keys` | group epochs and lockboxes on the authority domain |
| `$publications` releases, routes, read rules | `release` and `route` registers; `servable` and read rules |
| sync-v3, mailbox, host-sync coverage | `pullAfter`, `submitEntries`, Negentropy |
| host control replay, control and app snapshots | none: the service holds signed facts; checkpoints are derivations |
| history archive segments | log store pages and CAS, checkpoint ladder |

## Milestones

Each lands green and committed; the exit test names what proves it.

1. **Real programs in the fold.** The domain fold is asynchronous and runs pinned reducer modules
   through the existing reducer host (QuickJS, WASM, SQLite-CAS execution state). Bindings are
   on-log (`bind` assertions, `can(P, bind, topic)`, seals); a session loads programs by hash
   from CAS. Exit: a SQL reducer app on `LogSession`, bound on-log, converges across peers and
   survives reload.
2. **Control plane in Datalog.** Grants, invites, scopes and caveats; guardians and recovery;
   keyrings as pre-sealed boxes; signal rules; releases, routes, `servable` and read rules;
   retention; path seals; fork notices; builder claims. Exit: each preset's acceptance tests.
3. **Application session over the log.** `createApplicationSession` keeps the API Tendriller
   uses, implemented over `LogSession`; every method is kept, translated or removed (removals
   listed here). Exit: the application-session suites, ported, green on Node and browser.
4. **Page host on the log service.** The page object serves its log, CAS mirror and releases
   from log registers; control engine, mailbox, sync-v3, snapshots and history archive are
   deleted; hosted MCP runs the new session. Exit: server suites rewritten and green.
5. **Owners, CLI, hub, kit, templates.** Browser Worker, native owner, agents and `tendril` on
   the new session. Exit: e2e specs in a real browser at desktop and phone widths, peer
   convergence, offline authoring, reload, deep links.
6. **The cut.** Contrib cookbooks and templates; release qualification (`check:release`,
   performance gates, chaos); one change across chronolog, tendriller and tendriller-contrib;
   fresh storage revision; staging deploy on approval.

## Progress

- 2026-12-07: service tier, persistent hosting, handover, batched statements, verified paging,
  clock-skew recovery, incremental folds (Chronolog `6fd432b`).
- 2026-12-07, milestone 1 (Chronolog `619183c`, `94accd2`): the fold is asynchronous and runs pinned
  modules through the reducer sandbox (QuickJS, `chronolog:sqlite`, standard library) with the
  existing reducer contract; `bind`/`seal` authority assertions; each session folds the authority
  domain itself (can, seals, bindings and `ctx.can` grants at each command's linked height); the
  service stores and serves public content (`putContent`/`getContent`); `LogSession.open` restores
  durable device state, and queued writes are never dropped. Exit test `log-modules.test.ts`: a
  `chronolog/sql` app bound on-log converges across devices, survives reloads and offline writes.
  Still open in milestone 1: private-label modules (sealed content) and SQL on encrypted domains.
- 2026-12-07, milestone 3 core (Chronolog `c0f7d6d`): `LogApplicationSession` over `LogSession`:
  `topic`, `query`, `submit`/`command` (one atomic fact per submission), `materialized` (local) and
  `finalized` (settled), `onChange`, `status`/`onStatus`, roles from the folded authority, and a
  background sync loop. Exit test `log-application.test.ts`.
- 2026-12-07 (Chronolog `b59c310`): members and keys: on-log `wrap_key`, `members()`,
  `admitMember`, `removeMember` with rotation of every key group, key delivery by online
  admitters, members fetching their own lockboxes. Tested end to end on an encrypted domain.
- 2026-12-07 (Chronolog `2b37fe4`): content over the log service (`ApplicationContent` on the
  session's store; put publishes nodes, ciphertext for private content; get fetches closures).
- 2026-12-07 (Chronolog `63a8b02`): invitations on-log (`invite`, `revoke_invite`, `redeem`
  relations; single-use and multi-use, expiry), `join` by attestation, invite or open role.
- 2026-12-07 (Chronolog `b4f5fc7`, `479493c`, `dccccb0`, `04f27fa`, `32d5eb9`): the log owner port
  (`serveLogApplication` / `connectLogApplication`), browser tab owners serving the log session,
  sibling tabs over one IndexedDB store, lazy heavy imports in passive entries, and a cursor that
  waits before encrypted entries whose key has not arrived.
- 2026-12-07 (Chronolog `f0ebd47`, `b21838e`, `18072dd`, `fec549a`): the log session is the app
  API: `applicationId`, revisions, `readView`, typed change notices, operations by the caller's
  `operationId` (idempotent across reloads; `get`/`retry`/`subscribe`, `inspect`), `write`;
  `createLiveView` and `bindApplicationSession` work on the port client; owner extensions;
  membership changes ride status events; `createApplicationBackend` is structural.
- 2026-12-07, milestone 5 first slice (Tendriller `8597a251`): the page Worker opens the page's log
  (`session/log-page.mjs`: create as owner, attested join, invite join, topic binding), serves
  `admission.*` and `app.definition` (`session/log-admission.mjs`), and the tab wraps the client as
  the page session (`session/page-session.mjs`). `GET _tendril/log/page`. Verified in Chromium
  (`scripts/test/browser/notes-log-smoke.test.mjs`): the first-app notes starter saves, reloads,
  renders at phone width, and a second device joins and converges.

- 2026-12-07 (Chronolog `5594f00`, `df1f7ac`; Tendriller `e307346b`): live signals. The log
  service relays signed signals between a log's readers from a bounded in-memory ring (never
  stored); private logs' signals are sealed under the page key; the page DO pushes them over
  hibernating WebSockets (`_tendril/log/signals`), long polls are a fallback. Verified between two
  Chromium devices with no polls.

- 2026-12-07, milestone 5 agent program: `tendril agent run` opens each page's log under the
  agent's shared signing and wrap keys (`docs/tutorial/shared/native-page.mjs`), kept in
  `.tendriller/pages/<id>/log.sqlite`. Its page API (`/api/agent/pages/<id>/log/page|attest|openLog`)
  attests it as account `agent:<id>`; the owner's device gives granted agents the log's `admin`
  role (admit, bind) and removes the devices of agents whose grant is gone, so an always-on agent
  delivers page keys while no person's device is online. An agent that manages a page opens its
  log before anyone claims it (`tendril page init`), and gives the claiming account the owner role
  (`watchAccountRoles`). Attached terminals (`tendril command`, `query`, …) speak the log owner
  protocol over the local IPC supervisor (`connectPageOwner`). Verified in Chromium: the agent joins,
  is keyed, and a note it writes through the CLI reaches the owner's tab; reloads adopt the
  pre-started Worker (`page-reload.test.mjs`).

- 2026-12-07, releases on the log (Chronolog `8a54184`): `release`/`unrelease` (need `bind`) and
  `route` (needs `admin`) are authority registers, committed in the authority root and sealable.
  The page DO stores a release's files ahead of it (`_tendril/log/assets`, agent `log/assets`) and
  serves each branch's release once it settles (`authorityListener`, `server/src/log-publications.ts`);
  before a page has a log, a granted agent's deploy is its bootstrap release. `tendril page publish`
  publishes through the running agent program (or the page's log opened directly). Verified on the
  server suite and in Chromium (bootstrap deploy, then a log release through the agent).
  Still to port: release provenance claims (`derivation`), private releases
  (`publishEncryptedPage`), read rules per branch, retention, route resolution at the page root.

- 2026-12-07, hosted MCP on the log: a connection is a device of account `mcp:<grant>` on the
  page log, opened in RAM per call against the page's own `LogService` (`mcp-log-session.ts`):
  it joins with the host's attestation, the owner's devices give the account its role (writer, or
  reader) and its key (`syncAgentRoles` with `hosted`), and its device state is kept sealed under
  its signing seed. Commands and queries follow the definition the owner's device or a managing
  agent states (`_tendril/log/definition`). The old in-Worker replay
  (`runEphemeralHostedSession`, sync-v3 export, `hosted.seal`/`hosted.sync`) is gone from hosted
  MCP. Verified on the server suite (join, keying, write, retry, query, no plaintext at rest,
  disconnect) and in Chromium (the owner's Worker states its definition).
  `read_application_events` reads the log's settled commands (Chronolog `7416bb6`,
  `LogApplicationSession.history`). Still to port: `query_as_of`, `propose_sql_branch`,
  and `audit_verifications`. They are not advertised and answer `mcp_tool_unported`. The `source_*`
  tools are on the log (2026-12-08, below).
  Hosted MCP refuses paranoid pages again (the log's `admissionMode` `approval`;
  `paranoid_hosted_mcp`, on connect and per call, as the connect-chatgpt cookbook says).

- 2026-12-08, CLI session commands on the log (`tools/cli/lib/session.mjs`, Chronolog `b76e49d`
  adds `history` to the owner protocol). The page owner serves `log.bindings` and `log.bind`
  (`session/log-bindings.mjs`) beside `admission.*` and `app.definition`.
  Translated: `describe`/`definition` (the stated definition), `events` and `watch --events`
  (settled commands from a cursor), `seals inspect` (sealed actions, program hashes),
  `reducers inspect|publish` (bind topics to modules by content address; `--pack` and `--verify`
  kept), `sql query|exec|migrate|migrate-file|rls|schema|tables|audit|conflicts|resolve-conflict`
  (topic commands and queries), `admission members|set-member|remove-member|invite|revoke-invite`
  (log roles admin/writer/reader), `blueprint export` (definition, domains, bindings;
  `tendriller-log-blueprint/v1`), `publication` (releases and routes), `content put|get`.
  Author time is a safe integer of milliseconds (`authorTimeMs`), not an int64 BigInt.
  Replaced (refused by name until 2026-12-09, now unknown commands; see below): `publish` (→
  `tendril page publish`), `publication-operation`, `reducers set`, `admission
  op|notarize|close|submit|schedule` (the sequencer settles every write),
  `admission set-open|set-admin|block-author|unblock-author|vouch-author|set-antispam` (log
  roles), `content status|release`; `reducers publish --closed-imports` is inherent (bindings
  name modules by content address).
  `simulate` folds a would-be write into a fork of the owner's local state (Chronolog `761c3d8`,
  `LogApplicationSession.simulate`).
  Not yet on the log (refused by name until 2026-12-09, now unknown commands): `forks`, `groups`,
  `mount`, `builders`, `derive`, `seals seal|spec|audit`,
  `sql history`, `admission multisig-*`, `publication-history|recover|rollback`.
  Verified by `tools/cli/test/session-log.test.mjs` against a real log service and owner port.

- 2026-12-08, test suite on the log: the review plugin's Worker is the starter's page Worker
  (`servePageWorker`); the first-app watch consumer reads settled commands (no resets: the
  settled history only grows); `connectOrStartNativeSession` is tested with a log owner.
  `scripts/test/tutorial-workspace.test.mjs` no longer opens an agent-created page on its fixture
  host: agent-first init on the log is covered in Chromium (`notes-log-smoke`) against a real
  server until that fixture serves the agent's `/log/*` routes from a `LogService`. Tests of the
  old CLI commands (`admission schedule|set-open|multisig-*`, `publication-history`, old hosted
  MCP sealing) were removed with those commands.
- 2026-12-08, tools suite on the log: the workspace fixture page runs its log in the agent
  program (a file-backed `LogService`) and serves `serveLogApplication` with the page owner
  extensions; `reducers publish --pack` seeds the packed nodes encoded under their hashes
  (`putRaw`), so their links survive. `derive` is unported outright (the owner's old control
  channel `evaluateDerivation` goes with milestone 4). Removed with the commands they drove:
  attached `publish` publication tests (`hot-publish-logs`, `shutdown`, all of
  `transport-causes.test.mjs`), `forks select`, and `builders`.
- 2026-12-08, CI qualifications on the log. Pages open offline from what their last open kept
  (page info and genesis); a removed device reads its removal from the authority's settled
  `revoke_device` and the runtime wipes it; writes are found by fact id (note receipts); page
  sessions scope write inspections to the page's application; the devices view announces devices
  that join while the owner runs. Chaos: friends' signed-in devices join on the host's
  attestation (no approval step), tabs read notes through the app's query. The first-app
  qualification no longer asks for browser-to-browser RTC data or the connection inspector's
  route: page data syncs through the page's log service, which settles every write (its
  `--transport` variants now check the same log sync). `FINALITY_UNSUPPORTED` is gone: open
  pages settle.
- 2026-12-08, browser and native suites on the log. Chronolog fixes found by them: domain engines
  apply one batch at a time (concurrent writes dropped each other), log reducers get an effect
  identity (`ctx.effectId` refused every write: session approvals), and an agent account's
  devices hold the `agent` word (`ctx.can('agent')` was false for everyone: agents could approve
  their own requests, runners could not claim launches). Tunnels authorize peers from the log's
  authority. The native supervisor suite runs over a log owner (two clients, terminal processes,
  crash and successor, revocation and rotation, private paths, page admissions, workspace
  socket, large reads); removed with the old owner: publication controls and their transport
  causes, witnesses, collaboration references, derivations, `$reducers` changes, the forwarded
  method table, CLI watch over projections, and native wire types (bigint/bytes query values).
  Marked `fixme`/skipped until their feature is on the log (each listed below): restricted
  branch invites (`agentic-and-multiuser-live`), Personal Home and recovery
  (`dashboard-pages`), encrypted publications (`declared-groups-and-privacy`). Re-seeding a
  deleted host copy (`page-restore`) is back on the log (below). Passkey keyrings (`passkey-unlock`), source publication and published branch
  views (`git-dx-and-branches`, `offline-branches-and-removal`) are back on the log (below).
- 2026-12-08, Personal Home and its recovery on the log. Home's log is created by the owner's
  first browser with its declared `access` group (owner and `home-recovery`, no agents); the old
  `$admission`/`$keys`/`$publications` overlays, `homeGovernance` and the steward's control-plane
  role are gone (the `homeAccess` program refuses agents with `ctx.can('agent')`). A recovery code
  derives a keyring admitted as `keyring:recovery` (`session/log-home.mjs`, served by Home's Worker
  through `servePageWorker({ extensions })`); members seal it Home's keys like any member's, and a
  new device of the account opens Home with it (`homeRecovery.open|openHosted|openPasskey`). The
  host keeps account and passkey copies under the keyring's enrollment id (`recoveryEnrollmentId`)
  and reads the active keyring from the log's registers; an account copy opens only to a device of
  the account on Home's log, sealed to the wrap key it published there. An approval-required Home
  keeps recovery private (code only); its recovery keyring is an owner, so the code admits its own
  waiting device with the account's role and opens Home with nobody online (turning approval on
  removes an earlier keyring, which the host may hold a copy of: recovery is set up again). Pages link to Home with a keyring
  `keyring:home` (`session/home-link.mjs`): Home makes a secret per page log, keeps it with the
  page's origin in its `access` group (`homeLink.prepare|secret`, the `homeAccess` program's
  `link|unlink`), and hands it to that origin only, in a pop-up the page opened; the page's
  administrator enrolls the keyring, and a waiting device of the account unlocks with it ("Open
  via Home"). The receive bridges, evidence exchange, controller grants and the dashboard's
  responders are removed, and `tendril home link|rotate` sends agents to the browser (agents never
  hold Home's access group).
- 2026-12-08, Home as every private page's keyring (`docs/design/HOME_KEYRING.md`): Home publishes
  an inbox key (`homeInbox.ensure`, `_tendril/account/home-inbox`, migration 0025); a private page's
  administrator that holds its keys (the creating agent or the owner's browser) seals the page's
  `keyring:home` secret to it (`_tendril/log/home-seal`) and admits the keyring, with Home closed;
  Home opens the seal when a new device asks. A new device's page says it waits for its key and
  offers **Open with Home**; the Home pop-up opens Home itself first. Chronolog adds
  `member_wrap_key` (an admitter states an offline member's wrap key).
- 2026-12-08, invites carry the page keys (`session/log-invite-keyring.mjs`): an invite created on a
  private page by a device that holds its keys admits a reader keyring `keyring:invite:<inviteId>`
  derived from the link's token, so the invitee opens the page with nobody online; it retires on
  withdrawal, and when an administrator device opens the page after the invite expired or was used
  up. `admission.quarantine` is not ported, by decision: it skipped a write an unmetered fold hung
  on, and the log meters every fold (`fuel` is not a log setting), so a runaway write is rejected
  alike on every replica and nothing waits behind it. It returns with unmetered folds, if ever.
- 2026-12-08, the page's Git source on the log. Every new page log has a `source` topic in its
  default domain (`PAGE_SOURCE_TOPIC`, public on a public page, under the page key on a private
  one), bound to `chronolog/source` (`sourceRepo`) on first push by a device that may `bind`; a log
  created before this has none and says `source_unavailable`. Who may push is the module's
  `publisher`, which the log answers for whoever holds `bind` (Chronolog: `ACTION_WORDS.bind`).
  The page owner serves `source.meta|init` (`session/log-source.mjs`); `createSourceRepo` stores
  commits through the topic and trees and files as the page's content (`content.put`, private
  content on a private page), with no linking CAS node. Published branches are the log's
  releases, routes and read policies (`branches.*`); a release on the log names no derivation, so
  `source publish` builds into a scratch store, and `publication()` reports `reason:
  'no_derivation'` with `drift: null` (verifiable provenance returns with derivations on the log).
  Hosted MCP serves the `source_*` tools over its log session again (`hostedSourceSession`): it reads
  private source once keyed, and pushes only where the log lets its account publish. Removed:
  `source_unported`.
- 2026-12-08, page forks on the log as independent copies (`session/log-forks.mjs`). The source
  device captures each topic it can read (JSON state as is; a SQLite topic as its schema and rows;
  topics of groups it does not hold start empty; attachments are refused), seals it to the target
  device's ML-KEM key, and the target creates the copy's log: it binds each topic to the seed
  program `tendriller/fork-seed`, writes one encrypted `seed` command (the data never enters the
  public authority facts, unlike a binding's `initialState`), then binds the app's programs, which
  keep the state. The browser panel (`browser-forks.mjs`, `forks-view.mjs`), the starter bar, the
  host's allocation (`POST _tendril/forks`, now reading the page's log) and `tendril page fork`
  (sealed to the agent; the agent seeds the copy when it first opens it) use it. The old
  `session/forks.mjs`, its fork registry and its tests are removed.
- 2026-12-08, following, merging and announcing copies (Chronolog `1993ac3`, union merges of
  REDESIGN §8.5). Every page session writes its public commands to its fork family
  (`writeTarget: 'family'`, the hosted MCP session too); a copy's genesis names its parent
  (`origin`, `forkOrigin` in `session/log-forks.mjs`), and a family's logs admit each other's
  commands with their original signatures under their own rules. The page owner serves
  `forks.familyFacts` (read) and `forks.importFamily` (admin; `admitAuthors` admits the parent's
  writers for a copy that keeps them). `tendril page fork --follow-parent [--keep-parent-writers]`,
  `tendril page follow` and `tendril page merge [--operations]` replace `fork_follow_unported` and
  `fork_merge_unported`. Seeds stay on the copy's own log. Private
  domains keep their writes on their own log (`PAGE_FORK_FOLLOW_PRIVATE`). Announcements are host
  page metadata on the parent (`announceFork`, `GET _tendril/forks`, the agent's
  `POST …/forks/announce`): id, name and origin, never the keyed link; the browser panel lists
  them and offers **List my copy on this page**.
- 2026-12-08, browser copies follow their parent (`fork_follow_workspace` is gone). A following
  browser copy's `forkHandoff` carries the parent's public address (`parentUrl`); the copy's Worker
  reads the parent's log with `openPublicLog` (`session/log-public-reader.mjs`, exported as
  `@tendriller/core/log-public-reader`): a Chronolog session with a throwaway key that never
  joins, over the parent's `/_tendril/log/<method>` with credentials omitted, verifying the genesis,
  the statement chain and every signature as a signed-out visitor's session does. The copy imports
  the family commands after its place (`parentFollower`, `forks.followParent`), kept on the device
  that made it. The host refuses following a private page with `fork_follow_private`.
- 2026-12-08, Paranoid pages hold the owner's account back too (Chronolog `87489e9`). Chronolog
  `1f5b733` lets accounts a log names join on their attestation in approval mode (the owner's
  recovery path); `admission.paranoid(true)` now also sets `approval_scope: 'every'`, so on a
  Paranoid page no host-signed attestation admits a device, and turning Paranoid off restores
  `unnamed`.
- 2026-12-08, declared groups on the log (Chronolog `63090a9`). `tendril.json` "groups" become
  genesis domains `g-<label>` under their own key groups, with a `group_policy` per group in the
  creator's first fact (`session/log-groups.mjs` maps member selectors). Members deliver a group
  only to members its policy admits, only an admitted member starts its epochs (an agent creator
  leaves an `agents: false` group to the owner's first device), leaving a group rotates it, and
  a member outside a group neither waits for its keys nor writes to it (`GROUP_NOT_HELD`).
  `groups.status|visibility|declare` on the page owner, `session.groups` on the page session, and
  `tendril --page <slug> groups list|get|of|add-member|remove-member` serve them. Groups are
  fixed at genesis (`page_groups_fixed`); `groups create|rotate` are gone. `syncAgentRoles` leaves
  the creator's account its owner role (an agent-created page with granted agents failed before).
- 2026-12-08, email invites on the log. `admission.invite` with `{ kind: 'email', email }`
  creates the invite on the log and binds the address on the host (`POST _tendril/log/invite-email`
  for the owner, `log/invite-email` for a managing agent; the address never goes on the log), and
  returns the service's invite link. The invite route (`/invite/<page>/<inviteId>#invite=<token>`,
  64-hex invite id) and `/api/invites/redeem` (`{ tendril, invite, fragment }`) check the token,
  revocation, uses, expiry and the binding against the page log (`checkLogInvite`); the account
  that used it may come back. `log/page` tells a guest who came through an invite (`invite`), and
  its Worker redeems the token on the log (`admission.redeem`) instead of self-admitting with the
  attestation, so the invite's role holds. Removed: the control-plane invite check and redemption
  records in `claimInvite`.
- 2026-12-08, release qualifications on the log. The first-app feedback qualification runs on
  the log: the agent finds the browser's writes in its settled history (`settled`, author times
  compared as decimal strings), waits for log sync (`sync-wait`) instead of RTC routes, publishes
  through the running agent (a browser-first page holds the host's bootstrap release until its
  first log release), and its consumer follows the `notes` log topic. Signals qualify the
  service's relay: the authenticated author, the page scope (`pageSession` stamps the
  application id), addressing (to the agent: delivered; elsewhere: withheld), the native reply to
  the browser. Content references name the log (`session.logId ?? session.applicationId`).
  Chronolog `539d602`: content calls through the page Worker honor an `AbortSignal` locally (it
  cannot cross the port). Chronolog `dbb9236`: the service pushes a `$log` notice to the log's
  signal watchers after each commit that appended statements; sessions keep one watch open and
  sync on each notice and on reconnect, polling only while no watch is up (every tab used to poll
  every 2 s). The Node self-hosted service (`server/node-service.mjs`) serves the same
  receive-only signal socket at `/log/signals` (a minimal RFC 6455 endpoint on `node:http`), so
  its clients are pushed too. The notes receipt counts a note the service settled as shared
  with everyone (no device reports peer retention on a log). The network lab faults the browser's
  way to the log service (offline authoring that converges once back, impaired, freeze, hidden
  sync, and a zero-request idle window); removed with RTC: the `relay-upgrade` profile, the
  direct-route waits (`wait-direct.mjs`), the connection inspector qualification
  (`first-app-connections.mjs`), and the participation route helpers of the qualification agent.
  Status events now come only on change, so `pageSession`'s `onStatus` hands a new listener the
  current status first (a page attaching to a ready session never learned it could save). A
  stored lockbox notifies like a new fact (Chronolog `8a7f4a8`), and a session still waiting
  (unsent writes, a missing key, a failed sync) keeps its interval timer while pushed
  (`53c1eb0`): CI showed an agent that wrote before its key arrived and never synced again.
  The collaboration browser qualification runs its fixture Worker on a page log against a real
  Log Service on the test origin (`openLogPage`); the tab attachment exposes `ownerInstanceId`
  where the fixture used the old session endpoint.
- 2026-12-08, every epoch's key and passkey keyrings on the log (Chronolog `c8e19e0`). An
  admitter sealed only a group's current epoch, so a device admitted after any key rotation
  stopped at the first earlier fact and read nothing. Admitters now seal every epoch they hold,
  and a device stopped at a fact it has no key for reports `awaitingKeys` (the admission state's
  `waitingForKeys`) and retries on a backed-off timer. Passkey keyrings are log members:
  `admission.keyring.enroll` admits a reader `keyring:<scope>` that publishes its own wrap key,
  `admission.keyring.unlock` lets a signed-in device take the keys sealed to it with nobody
  online, and `admission.keyring.remove` removes it and rotates (`docs/PASSKEY_UNLOCK.md`).
  The network lab mounts an official Linux Node into its container: when the running Node loads a
  shared libnode (a distribution build) or is not a Linux build, it uses the Node pinned in
  `scripts/sea-node.json`, downloaded once and checked against its pinned SHA-256 on every run. Its notes adapter names writes
  by their signed fact id (`tx.operationId`), as the receipt and the agent do.
- 2026-12-08, paranoid mode and the owner grant on the log (Chronolog `f6c82ea`). The log
  authority takes `admission_mode` (`approval` keeps a signed-in device's valid attestation as a
  join request; any admitter may require approval, and only an owner's own device, never an
  agent, lifts it) and `owner_grant` (the role the owner account's signed-in devices get).
  `admission.paranoid|ownerGrant` set them, `admission.state` lists the requests as `pending`
  (Approve admits with the account's role; Deny declines), a waiting device reads
  `waiting-approval`, and turning paranoid on removes passkey keyrings. `tendril page init
  --paranoid|--owner-grant` applies them when the agent creates the log; a browser-first page
  sets them after its first open.
- 2026-12-08, private releases on the log. A private page's app files are sealed under a key
  group's epoch key (`app.content.put` with private visibility) and published as ciphertext CAS
  nodes on the log service; a reserved encrypted topic per private domain
  (`tendriller.releases[.<domain>]`, program `tendriller/releases`, administrators only) keeps
  each branch's current release record (entry, CSS, params, tree root, each file's content
  reference). It is bound on the first publish, so no genesis change is needed, and the host
  keeps only ciphertext. Members list and open releases through owner extensions
  (`privatePub.meta|publish|list|open|readFile`); a branch of a declared group is invisible to
  devices outside it. Removed: `chronolog.publications.<group>` private publications, the
  `private-app-loader`'s direct session reads, and `publishEncryptedPage`'s derivation provenance
  (`publish_provenance_unported`).
- 2026-12-08, branch read rules and per-participant delivery on the log (Chronolog `abd4f80`).
  The log authority takes `branch_policy` (admin only): who a page host serves a published branch
  to, in the shape `evaluateBranchRead` reads (`all`, `members` or `restricted` with accounts,
  device keys, links such as `invite:<id>` and org groups; `hidden`; a personal branch's owner).
  The host builds its branch view from the log's `release`, `route` and `branch_policy`
  registers and members (`logBranchState`) and serves `P`, `P~branch/`, pinned assets, the
  publication watch and page info through it, so root `P` follows each participant's route.
  Owner extensions `branches.list|setPolicy|route|inviteRoute` write them; `tendril page invite
  --branch B --restricted --hidden` routes the invite and restricts the branch in one fact.
  Removed: branch write policies (`--write`, `--write-keys`, `--write-scopes`: the log's `bind`
  capability decides who publishes) and branch labels and descriptions. Page builds keep a
  dependency's dynamic `node:` import external (Chronolog's WASI isolation), and the CLI gives
  page builds a 300 s default deadline.
- 2026-12-08, client callers of the retired v2 control plane. `prepareHost` states the
  application definition on `/log/definition` (the log itself is created when the agent opens
  it); the agent's publication control port (`publicationControl`, used by attached terminals and
  the re-seed) stores files on `/log/assets` and states the release with `publishRelease`;
  organization Home setup asks `_tendril/log/page` whether the log exists; in-browser upstream
  upgrades and rollbacks upload to `_tendril/log/assets` and publish on the log; the starter bar
  reads source through the log's content. Failing clearly until anonymous public read is on the
  page log: `git clone tendril::<url>` of a page outside the workspace (`public_read_unported`)
  and Tendril-page upstreams (`UPSTREAM_TENDRIL_UNPORTED`, `UPSTREAM_CAS_UNPORTED`).
- 2026-12-08, Home governance on the page log is its roles, admission mode and approval scope.
  Organization Home setup no longer asks for controller keys and an approval threshold
  (`configuration.homeAuthority`; `configureHomeAuthority` is now `requireHomeSetup`, which only
  checks the reservation), and the multisig controller panel (`helpers/home-authority.mjs`,
  `session.authority` proposals and endorsements) and `homeAuthorityPolicy` /
  `validHomeAuthorityPolicy` are removed. Gallery media goes through the log's content: a put is
  stored on the device and on the log service at the next sync, and the owner's
  `content.status|retry|release` extensions (`contentExtensions`) replace the blind mirror's
  per-attachment leases (`attachments.*`).

- 2026-12-08, Home's control over access on the page logs (`docs/design/HOME_KEYRING.md`): central
  access (the Cloud Steward successor; the host's `keyring:central` key courier, on by default for
  non-paranoid pages, removable and re-attachable from Home, delivering keys to members including
  open-role joins); Home's keyring is an owner of each linked page, so Home's **Access to connected
  pages** sheet lists members, join requests, invites and central access and approves, declines,
  removes and invites (log invites that carry the keys, email-bound) with the page closed;
  `approveHomeDevice` approves a log join request; `admission.removeHomeDevice` makes Home's list the
  source of truth (`homeRoster`, which Home now exports as its delegation view); organization Homes may
  require N of M approvers (`session/log-governance.mjs`). Not restored: **Import app template**
  (from a v2 `PageBlueprint`): the log has `blueprint export` but no import into a new log yet.
- 2026-12-08, access through Home (Chronolog 2d609ca delegation; `docs/design/HOME_KEYRING.md`,
  **Access through Home**): Home publishes its people's page roles as a `chronolog-delegation-view/v1`
  view whenever its roster changes (owner/admin → admin, writer, reader; never owner); linking a
  page (`linkPageToHome`, paranoid pages too) imports it under `home` and delegates up to `admin`,
  with no staleness bound. The host moves following pages to each new cut as their central-access
  keyring right after Home publishes; members move paranoid pages as they open. A dropped account
  loses its delegated role, the host stops serving it on the page and the owner's device removes its
  devices (`homeDropped`); a page's own removal wins. Home's view is served only to its owner, the
  accounts it lists and the account's pages. `removeHomeDevice` no longer removes accounts by hand
  on pages that follow Home; Home's sheet shows and toggles following per page.
- 2026-12-08, access through Home finished (Chronolog 2c5721a `default_join_role`, inheriting
  approvals, exported delegation helpers): a page that follows Home has no default join role
  (`setDefaultJoinRole(null)`; turning following off restores the genesis's after removing the
  devices Home's list took out; devices that held the default when following was turned on keep it
  as the page's own grant), so a dropped account's devices hold no role on the page's log itself and
  the host stopgap (`homeDropped`, `suspendedAccount` for dropped accounts, `revokeHomeDropped`) is
  gone; the host's sign-in mirror follows `effectiveRole`. An unlisted account's sign-in is a join
  request with role null, shown in Home's sheet. Approvals of a listed account's devices inherit
  (`approveJoin(device, 'inherit')`, also `tendril page approve --inherit`). The host reads cuts
  with `parseDelegationViewEntries` and roles with `defaultJoinRoleOf`. Team pages follow their
  team's Home; a managing agent learns Home's log (`homeLogId`, `log/home/*` on its page API) and
  sets following up itself; Home lists its owner accounts with no Home device (never accounts only
  the host's roster names).
- 2026-12-09, an organization Home follows the host's roster through a team roster log
  (`server/src/team-roster.ts`, `HOME_KEYRING.md`): the host keeps one log per team in the team
  Home's object, signed by an identity derived from a per-team secret, and publishes its delegation
  view (`roster`: owner/admin → admin, member → writer, billing → none, expiring with the
  membership) whenever the roster changes, then moves Home's log and every following page as their
  central keyring before the change returns. A team's Home and pages import it under `roster`
  (`delegateToRoster`, `rosterLogId` in `log/page`, `_tendril/log/roster/*` and `log/roster/*` on a
  managing agent's page API); a departure takes effect with no device online. Home's own view lists
  only what Home's log decides; the device-written roster path (`syncHomeRoster`, `homeRoster.sync`,
  the five-minute timer, `GET _tendril/log/roster`) is gone. Personal Homes are unchanged. Roster
  changes are durable (D1 migration `0026_team_roster_revision.sql`: revision, published revision,
  backed-off retry) and retried by team requests, team page or Home opens and the scheduled sweep;
  a deleted team keeps a tombstone (`0027_team_roster_tombstones.sql`) until its empty cut is out.
- 2026-12-08, starting over after host loss: when no device holds the log the host lost, the owner
  chooses **Start over with a new log** (Home's page sheet, `start_over` in
  `/_tendril/account/pages/bulk`, `POST /api/agent/pages/<id>/restore` with `{ start_over: true }`,
  `tendril page restore <slug> --start-over`): the lost log is set aside as a deleted one
  (`abandonLostLog`; `log/page` names it `deletedLogId`), the re-seed ends, and the next open by the
  owner or a managing agent creates a new log. The old data is gone unless a device that kept it
  returns, and even then it is no longer restored as the page's log.
- 2026-12-08, host-loss restore on the log (Chronolog `LogApplicationSession.restoreHost`). Deleting a
  page's host copy keeps its tombstone (naming the log) and the page's sequencer key, and frees
  its log store, releases (`log_release:*`, `branch_versions`) and files. `log/page` names the lost
  log as `restoreLogId` (and a log its administrators deleted with `deleteLog` as `deletedLogId`,
  which nobody restores); `openLog`/`beginAdoption` answer `PAGE_LOG_RESTORING` while it waits.
  `openLogPage` never starts a new log over a lost one: a device that kept it (its `lsh/<logId>/`
  history and the retained genesis) opens it from its store, and an administrator's device or the
  agent holding the whole verified history (`status.canRestoreHost`) gives the host its log back
  (`app.restoreHost()`); other devices open offline with `awaitingRestore`, and devices without
  it get `PAGE_LOG_AWAITING_RESTORE`. The page routes `beginRestore`/`restoreRecords`/
  `completeRestore`/`abortRestore` only for the log it lost (never a second log, never through
  Home's proxy); Chronolog checks every statement against the page's sequencer signatures and
  lets only an administrator open it. A completed restore names the log again, mirrors its
  members, and serves its release once a publisher re-sends the files (`tendril page restore`
  with `tendril agent run`), which ends the re-seed. Not restored (Chronolog keeps them off the
  history): other members' lockboxes (an admitter seals them again), notice subscriptions,
  exported views, checkpoint claims and content not re-sent.
- 2026-12-09, recovery with trusted contacts (guardians) on the log (Chronolog guardian recovery,
  `session/log-recovery.mjs` `recovery.*`, `tendril admission recovery-*`). Personal Home names
  other accounts' guardian keys as its trusted contacts (`session/log-home-guardians.mjs`,
  `server/src/home-guardians.ts`, `docs/design/HOME_KEYRING.md` "Trusted contacts"); verified by
  `scripts/test/home-guardians.test.mjs` and `server/test/home-guardians.public.test.ts`.
- 2026-12-09, the CLI off the old session (`tools/cli`, `session/native.mjs`, `session/upstream.mjs`).
  The agent's signing key is a seed in `.tendriller/agent/signing-key.json`, the page-log identity
  with the ML-KEM-768 pair (no `identity.sqlite`, no per-page `device.sqlite`). `tendril checkpoint`
  is gone: the page log has no device-store export, so a workspace moves by copying its stopped
  `.tendriller/` and `tendriller.json` (docs/tools/CLI.md "Move a workspace"). Gone too:
  `tendril registry init`, the session commands the log replaced or does not have (`mount`,
  `builders`, `derive`, `publish`, `publication-operation|history|recover|rollback`,
  `reducers set`, `sql history`, `seals seal|spec|audit`, the old `admission` subcommands,
  `groups create|rotate`, `content status|release`; each is now an unknown command, no
  `session_command_replaced|unported`), MCP `seals_spec_set` and `verifications_audit`, the
  owner's `publicationOperation` and `evaluateDerivation` control methods, and the upstream
  reducer migration (a home-bundle release carries no reducers). `seals inspect` (CLI and MCP)
  reads `log.bindings`; `reducers publish` and `page sync-template` load a module in the reducer
  sandbox before binding it (`checkReducerModule`), and `sync-template` compares imports by
  content address with the log's bindings. Verified by the tools suite (`session-log`,
  `mcp-stdio`, `workspace`, `workspace-devices`, `agent`) and `scripts/test/upstream-upgrades.test.mjs`.

### Old session members on the log session

Kept or translated: `applicationId`, `identity.publicKey`, `submit`, `command` (definition
routes), `query`, `topic`, `readView`, `onChange`, `changes`, `status`/`onStatus`,
`operations.get|retry|subscribe`, `inspect`/`materialized`/`finalized`, `content.*`, `signal`,
`extensions.call|subscribe` (`admission.state|refresh|invite|revokeInvite|redeem|approve|remove|removeAccount`,
`app.definition`, `log.bindings|bind`), `signals.send|subscribe`, `history`, `describe`,
`connectedPeers` in `status` (1 while the session reaches the page's log service, its one peer;
0 offline: devices do not connect to each other).
Not yet on the log (each is a next step, none is dropped):
row-level private groups (`session.groups.seal`),
copies that follow their parent, fork announcements and merges, private-label modules.
The agent program on the log does not yet run release retention (`attachReleaseRetainer`,
`attachPrivateReleaseKeeper`): it comes back with publications on the log. Closing signed
frontiers (`attachFrontierCloser`) is gone: the log's sequencer settles every write. `tendril page init` refuses the genesis settings the log does not take
yet (`page_setting_unported`: groups, ownerGrant, authority, seals, consensus, paranoid, …).

## Next, in order

1. Milestone 3 surface still to port: copies that follow their parent and merges (cross-log
   imports), `forkSql`, publications, private-label modules.
2. Milestone 2: releases/routes/read rules, scopes and caveats, retention,
   path seals, fork notices, builder claims as Datalog relations with preset rules.
3. Milestone 4 then 5: page DO serves its log/content/releases from `LogService` only; Tendriller's
   browser Worker, native owner, agents and CLI open `LogApplicationSession`.
