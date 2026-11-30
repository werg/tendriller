# Local-first page loading

After its first visit, a page opens instantly from the device. It updates itself quietly, and it blocks or disappears only when access is actually lost, never because a sign-in session lapsed.

## Two local layers

A page opens from two things the device already holds:

| Layer | Where it lives | How it opens |
| --- | --- | --- |
| Code: the signed, immutable release | Service worker cache | A saved, complete release opens at once, online or offline. The network response only refreshes the cache for the next launch (stale-while-revalidate). |
| Data: Chronolog state | IndexedDB: device keys, the encrypted journal, and a materialized view snapshot | `createLiveView(session, derive, { persistKey, storage: liveViewStorage(profileId) })` stores each coherent snapshot in the profile's `chronolog-views:<profileId>` database. `shared/helpers/persisted-view.mjs` reads it at startup and paints it, marked stale, before the worker has opened. |

The network never sits on the launch path. The only exceptions are the first visit, and an explicit forced refresh, which waits at most 3 s before falling back to the saved release. A device that already holds the page opens its session from the local copy without the host. An open that still fails for a transient reason (host unreachable, timeout, 429, 5xx) retries by itself with jittered backoff from 1 s doubling to 30 s, honouring Retry-After (`openBrowserOwner`'s `onRetry` reports each wait); permanent causes such as an expired sign-in or a missing page do not retry. A Worker script that fails to load (`WORKER_LOAD_FAILED`) or never reports ready (`BOOT_TIMEOUT`) is transient too: that Worker is terminated and a new one opens on the same backoff.

A page module script that fails to load (a 5xx, a truncated response, a dropped connection) is retried by the runtime (`runtime/src/boot-retry.ts`), with the same backoff and an "Opening retries in N s…" notice. The first retries re-add the entry script under a fresh `?tendril-retry=N` query (the document's module map keeps a failed URL failed); after that the runtime reloads the document, once a probe shows it answers again. The runtime script itself is covered too: the host injects a small inline retry before the deferred `tendril.js` tag (`server/src/runtime-retry.ts`), so a runtime that fails to load shows the same notice and reloads the document once both the runtime and the document answer, instead of leaving the page half-loaded. Once the service worker controls the page, it retries every GET it serves for a page document or an immutable page or runtime asset through a dropped connection or a 408/429/502/503/504 (three more attempts within about 4 s) after checking its caches, and a document it has not saved that keeps failing opens as an "Opening this page" status page that retries by itself with the same backoff. The starter pages load their public `configuration.json` with `loadPublicConfiguration()` (`shared/helpers/boot-fetch.mjs`): a network error, a 408/429/5xx or a truncated body retries the same way with the notice, and only a 404 is final. In the owner Worker, a failed configuration or WASM download rejects with a `host_*` code, so `openBrowserOwner` opens a new Worker on backoff. A failed service worker registration retries later in the session (5 s doubling to 5 min, and when the device comes online). The publication watch (`_tendril/publication-ready`) reconnects only after its socket closed. It waits with jittered backoff from 1 s doubling to 60 s, and never less than the Retry-After its one failure probe reads on a 429 or 503. The backoff resets only after a socket stayed open for 30 s, so a socket that keeps dropping right after it opens keeps backing off.

## First visit and catch-up

A first visit has no local copy. The device is admitted, receives the page keys, and then fetches the existing history. Nothing in that path waits for the session to be ready:

1. At boot, beside the genesis bootstrap, the device enrolls (its keys and a fresh single-use proof, for the host's attestation) and starts downloading the sealed snapshot. A device that already holds the page's genesis does neither.
2. While it waits, the device holds the snapshot and, for a device of the page owner's account, the mailbox envelopes the snapshot does not cover, all still ciphertext.
3. When a member admits it, the host pushes the admitting control op (with the device's sealed lockbox) over the device's open discovery socket, so no control round trip follows.
4. With the key, the device adopts the snapshot, merges the prefetched envelopes and renders. The next host round confirms it holds everything.

See [session bootstrap](SESSION_BOOTSTRAP.md#first-visit-enroll-at-boot-admission-pushed) for the wire details.

### Cold start from a snapshot

Instead of replaying every operation, a new device can adopt a snapshot bundle another member sealed (the host stores one). The page's `$admission.snapshotTrust` decides whose bundles it adopts without replay:

- `verify`: adopt the bundle provisionally, serve reads at once, and verify it by a background replay. A disproved bundle is discarded, the state is re-derived from signed operations, and Devices and access shows "A snapshot from <member> did not match the page's history and was discarded." Chronolog stores a provisionally adopted bundle on the device (`v2/<logId>/provisional-snapshot`) and re-adopts it when the session opens again, so a reload during a first visit, before the replay finished, shows the snapshot's state again rather than only the newer operations. The stored bundle is removed once the state settles, is disproved or is replaced.
- `administrators` (default for new pages): use a bundle sealed by an administrator at once, without waiting for a replay: reads, export and access decisions rest on it. The host serves it only while its sealer is still an administrator. Fastest, but it trusts administrators not to forge state. A device that holds every operation the bundle covers replays them in the background; that replay audits the bundle (a forged one is discarded with the same notice as under `verify`) and fills in the covered operations' events, so `revision().eventsFrom` drops to 0. A device that never fetches the covered operations keeps the trusted state unreplayed. `session.auditSnapshot()` waits for or runs that replay, and `session.status.snapshotTrusted` is true until it settles. Like a provisional bundle, a trusted one is never sealed into the local cache before it settles; its bundle is stored and re-adopted on reload.

On a public log the host archives older public operations into immutable history segments ([History archive](PROTOCOL.md#history-archive)); sync lists them but a device fetches them from the archive, and a device that adopted the host's snapshot skips every segment the snapshot covers. After adopting a bundle, host sync fetches only what it does not cover: each round reconciles as if the device held the covered operations (public log) or envelopes (private log). The covered history itself is fetched in the background only when something replays it: the verifying replay of a `verify` bundle, or an audit (`session.auditSnapshot()`, which an administrator's network owner runs through the host-sync link so the covered facts arrive first). Under `administrators` a trusted bundle's history stays on the host, so a cold device downloads and merges only what is newer than the bundle.

Chronolog's `session.status.snapshot` says how the state rests on an adopted bundle: `'provisional'` while the replay verifies it, `'trusted'` for an administrator's bundle in use before its background replay settles, and absent for the device's own or verified state.

The adopted state is readable before the newer envelopes fold. The starter templates read their live views through `adoptedSnapshotReads(session)` (`shared/helpers/persisted-view.mjs`): while `status.snapshot` is set, each read is `readView({ settled: false })`, which captures the last committed revision without waiting for the running pass; the view re-derives on the change that pass commits. Otherwise reads wait for a running materialization, so a warm boot never derives the replica before its local cache is restored. `syncState(status, { stale })` shows "Syncing…" while `status.snapshot` is `'provisional'` or history is not yet `current`; a `'trusted'` bundle alone does not count as syncing.
- `none` (also paranoid mode): never adopt another device's bundle; replay before reads. The host stores and serves none.

Choose it per page with [security scenarios](SECURITY_SCENARIOS.md#snapshot-trust).

Administrators keep the host's checkpoint fresh ([Admin checkpoints](SECURITY_SCENARIOS.md#snapshot-trust)); on a `verify` page any writer may. Every sync reply carries the host's checkpoint frontier (`snapshotOps`, -1 for none) and a coarse cold-visit bucket (`coldVisits`). After a host sync a writer weighs what a cold device would pay (replaying and downloading the operations the checkpoint does not cover, times the expected cold visits) against its own export and upload, and writes when the benefit is at least twice the cost, or when 2000 operations, 8 MB or 2 s of phone replay are uncovered, or when the host serves none. It needs 16 uncovered operations and 5 minutes since its own last attempt. It then waits a random delay (the agent up to 10 s, a desktop up to 10 s per online administrator, a phone 10 s more) and cancels when an ordinary sync meanwhile shows a newer checkpoint. If the delay expires within one second of the last completed sync it can write then; otherwise it becomes deferred until the next ordinary sync. The writer starts no sync itself, and storing the checkpoint sends no discovery push. The host accepts a strictly newer checkpoint (16 more operations or a later epoch) covering only facts it holds, at most one per page per 5 minutes unless it is 2000 operations ahead; a refusal is never retried. Only the browser tab that owns the network and the agent write. An idle page runs no sync and so never writes.

#### What the host keeps once its mailbox is full

The host's encrypted mailbox is bounded (16 MiB, 4,096 envelopes per page; an uploader other than the owner at most half). When it is full, the host evicts its oldest envelopes (those from epochs before the stored checkpoint's first), so new updates always reach it. An evicted envelope moves to the [history archive](PROTOCOL.md#history-archive) as ciphertext (its bytes are dropped only if more than 32 MiB is waiting for the archive); its row keeps its id with empty bytes, readers fetch archived envelopes from the archive's segments, and sync lists these rows as held: replicas that still hold the envelope never offer it again. (Deleting evicted rows made every full replica re-offer them in its next reconcile, which evicted others, a livelock that starved control sync and admission on large pages.) Checkpoint compaction requires admission evidence that attests the exact state and covered operations, and keeps their identities as tombstones. A public-control checkpoint does not attest private application history and cannot compact those envelopes.

The host then holds only recent history. What a device without the older envelopes can do depends on `snapshotTrust`:

- `administrators`: it adopts the checkpoint; the envelopes the checkpoint covers are not needed. Envelopes newer than the checkpoint but evicted come from peers.
- `verify`: it adopts the checkpoint provisionally; its verifying replay needs the covered envelopes, which only peers can send. Until one does, the state stays `provisional` (Syncing…), never wrong.
- `none` / paranoid: there is no checkpoint, so a new device needs every operation, and evicted ones only peers can send. Its history stays incomplete (not `current`) until a peer that holds them is online.

Every mailbox reply carries `mailboxTrimmed` (envelopes evicted so far), `mailboxBytes` and `mailboxMaxBytes`. Once anything was trimmed the session publishes `status.extensions.hostStorage = { state: 'trimmed', trimmed, bytes, maxBytes, items, maxItems, unavailable }`, and `tendril status` reports the page as `host_history_trimmed`. Admin checkpoints keep a large page below the limit.

The host serves owed envelopes oldest first and reports a tombstone this device asks for as `unavailable` (the sync client then counts it as held and never asks again), so a catch-up converges past evicted or checkpoint-covered history instead of re-asking for it each round; `hostStorage.unavailable` counts them (`state: 'unavailable'` when nothing was evicted, `host_history_unavailable` in `tendril status`). An envelope this device holds that the host refuses for good (a read-only member's write, `auth`) is `refused`: it stays local, is not offered again until this device's access changes, never keeps `history` at `catching-up`, and is published as `status.extensions.hostRefused = { facts, control, mailbox, codes }` (`host_refused:auth` in `tendril status`).

A catch-up merges and materializes once per reconcile, not once per reply page. Every session collects its CAS garbage on its own (Chronolog `autoGc`, on by default: after 32 MiB of CAS writes, right after persisting its cache), and a state checkpoint carries the current state only, not the rollback states a long-lived device keeps.

### `session.status.extensions.history`

The tab's `session.status.extensions.history` says whether this device holds the page's existing history yet, so a view with zero records can tell "nothing here" from "not here yet":

| Value | When |
| --- | --- |
| `awaiting-admission` | The admission phase is `waiting-admission` or `waiting-approval`. |
| `unknown` | The latest host round failed and no peer is connected (also for a removed or closed device). Nothing can be said. A round that failed only because its holder closed the link (`HTTP_SYNC_CLOSED`, for example when another tab took the network role), or a failure that ends after a later round started, does not count. |
| `catching-up` | The page keys are still missing, or no qualifying host round has converged yet. |
| `current` | A host round that **started** after admission and key arrival completed with the control scope `converged: true` and, on a private log where this device is a reader, the mailbox scope `converged: true` and not held back for a snapshot. |

`current` means exactly this: at that round, this device held everything the host held. It never claims more. When the device becomes ready, its owner requests one host round, and retries with backoff from 1 s to 30 s until a round converges. A later round that does not converge returns it to `catching-up`. A later round that fails turns a `current` device `unknown`, and the owner keeps retrying on the same backoff until the host answers again. These rounds are the owner's own (`history:host-sync` on the timeline), so a tab that is not the network leader, whose participation is paused while a sibling tab syncs, still reaches `current` by itself.

The owner Worker derives it (`trackHistory`, from the admission phase and the host sync-v3 rounds) and publishes it as the `history` status extension (`session.setStatusExtension('history', …)`, from `serveBrowserOwner` in `session/worker.mjs`); a change is an ordinary status notice.

Starter helpers:

- `zeroRecordState(history, { empty })` in `shared/helpers/persisted-view.mjs` returns what a zero-record view shows: "Joining — waiting for approval", "Syncing existing records…", an offline note for `unknown`, and the page's own empty state only when `current`.
- `describeAdmissionStatus` in `shared/connection.mjs` adds `history`, and `syncing: true` with "Syncing existing records…" while a connected device catches up; the connection card stays visible meanwhile.

Local authoring is never blocked by any of these: Save works in every state.

### Back/forward cache

`attachment.resume()` (Chronolog's `resumeAttachment()`) re-notifies status listeners and emits one `materialized` change, so live views and status listeners re-derive by themselves after the page returns from the back/forward cache. Pages need no manual `live.refresh()` on `pageshow`.

### First-visit performance targets

These are targets, not guarantees: on an email-sized page, first data renders in under 3 s on a desktop and under 5 s on a phone, from navigation on a new device whose only online member is the agent program. Measure with the bench `cold-agent` scenario (`dataRendered`):

```sh
npm run build
npm run bench -- --scenarios cold-agent --shape email --small-items 80              # desktop
npm run bench -- --scenarios cold-agent --shape email --small-items 80 --throttle   # phone proxy: 4x CPU, 150 ms RTT
```

See `scripts/bench/README.md`.

### The first visit after a publish

A new publication's files are cold at the edge until something reads them. When the host accepts a publish (`page publish`, or a browser publisher), the Worker that forwarded it reads every pinned asset of the release once, in the background (`warmPinnedAssets` in `server/src/files.ts`), through the same path that serves `_publications/<n>/` files. It skips HTML (the page object renders it) and stops at 256 files, 8 MiB per file or 64 MiB in all. That byte cache is the Workers Cache API, which is per data center. So warming covers the data center that handled the publish, which for an agent next to its person is usually theirs. A visitor elsewhere still reads each file from R2, which is global, on the first request in their data center.

The page runtime starts the page Worker from the document before the page's modules load (`runtime/src/prestart.ts`), and posts it the WASM it compiled from the document's preloads. `openBrowserOwner` takes it explicitly with `tendril.takeWorker(workerUrl)` and passes it as `worker` to Chronolog's `connectTabWorkerOwner`. The take hands the Worker over once, for its own module URL only, and replays every message the Worker posted meanwhile after the caller's listeners are attached. `window.Worker` is never replaced. A take for another URL, a second take, a take after the Worker failed to load or after 60 s unadopted (when the runtime terminates it), or a take once local data closed returns `undefined`, and `openBrowserOwner` constructs its own Worker (as every retry does). A device whose page data was removed starts no Worker until a sign-in navigation. Every reload starts and takes its own new Worker.

The starter build (`shared/page-build.mjs`) turns the session's own lazy chunks into static imports of `worker.mjs`. These are Chronolog's and QuickJS's `import()` splits: the session runtime, the IndexedDB store, and the QuickJS FFI and Emscripten loader. They then download with the Worker's first module wave instead of in sequential waves inside session creation. A page's own `import()` calls stay lazy.

## Why stale code is safe

State semantics live on the log: `$reducers` are pinned in the log, not in the release. Every peer, including a tab running an older release, materializes state with the same reducers. An older release can only *display* newer state imperfectly; it cannot corrupt it.

So launch always opens the saved release. A newer release takes over through the live update controller as soon as no application hold, IME composition, pointer gesture or typed draft defers it. Agents should write views that tolerate fields and rows they don't recognise.

## Access changes

| What happened | How the device learns it | What the device does |
| --- | --- | --- |
| The sign-in session expired or was reset (including a storage cutover) | Revalidating the navigation returns a sign-in redirect or 401 (the service worker posts `session_expired`), or the publication watch's probe sees one | Keeps the saved release and local data. The page opens normally, with a "Sign in to sync" notice in the page chrome (`tendril.local.session === 'expired'`); its **Later** button hides the notice until the session state changes again. Its **Sign in** link adds `?_tendril_signin=1`, which the service worker always sends to the host, so the browser follows the host's sign-in redirect and comes back to the page's main address. Local authoring continues and syncs after sign-in. Nothing new is granted, because the host still authenticates every request. |
| The device was removed from the page | The admission state reports `selfRemoved: true` | Wipes this page's local data and keys on this device (`wipeBrowserProfile`), plus its saved releases and service worker, in every open tab of the page, and shows a removal page. |
| The page was deleted or suspended | Revalidation returns 404 or 410, or 403 "unavailable" | Drops the saved document and reloads, so the host's own page shows. |
| The user signs out | Page options → Sign out | Offers two choices: **Sign out**, which ends this browser's page session (`POST _tendril/auth/logout`) and keeps this device's copy, or **Sign out and remove this page's data from this device**, for shared computers. Neither signs the account out of the service. |

### While the sign-in has expired

The page behaves as if the host were unreachable. Page API requests use manual redirects, so a sign-in redirect surfaces as `session_expired` rather than a cross-origin network error. The publication watch stops after one probe. The host sync link and peer discovery back off as they do offline. Nothing reloads: every navigation opens the saved release again and repeats the notice.

### The removal trigger

Removal is never inferred from a host reply or a transient phase. The admission controller sets `selfRemoved` only when all of these hold:

- the phase is `removed`;
- this device's key is on the verified on-log `$admission.admission.removed` list, which an administrator-signed `removeMember` writes and readmission clears;
- the host agreed: either two consecutive completed host control syncs, or the host refused this principal's mailbox sync with 403 `participant_member_required` (no key of the signed-in account or link reads the log any more).

The host never refuses a removed device's control sync, so the device can always learn of its removal and of a readmission. A transient failure (offline, 429, 5xx, a truncated reply) never counts as agreement.

The confirming syncs do not wait for the next scheduled poll. As soon as the phase is `removed` and the key is on the verified removed list (from a host sync, a host push or a peer), the controller runs the next control sync 250 ms later, so a pushed removal wipes the device in about 1.5 s. A failed sync retries after 250 ms, doubling to 4 s and never sooner than the host's Retry-After (`removalConfirmDelayMs`, `maxRemovalConfirmDelayMs`).

A device that learns of its removal from a peer while the host is unreachable waits until the host syncs before it wipes anything. A device that is merely waiting for admission is never `removed`.

Only one tab needs to confirm. Every tab of the page shares one profile and one origin, whatever base it was entered through (`/s/<key>/` or the bare `/`). The confirming tab tells the others over the origin's `tendril-local` BroadcastChannel, and each of them closes and wipes at once, without a confirmation of its own.

Admission traffic is never starved by other traffic on the page. Each page request (except pinned `_publications/<n>/` asset files, which have their own per-principal allowance) is charged to the page budget and to its owner account's budget (`PAGE_RATE`, `ACCOUNT_RATE`), shared by every device on the page. A refused request gets 429 `page_rate_limited` or `account_rate_limited` with `Retry-After: 5`. A control sync (a browser's `POST _tendril/sync/control`, or the agent's `POST /api/agent/pages/:id/sync/control`, whose lane principal is the agent) that these budgets refuse can still pass on the page's control lane (`CONTROL_LANE` in `server/src/traffic-budget.ts`), which is used only then. The lane allows each account (or the shared open-public link) a burst of 6 syncs, refilling one every 3 s, and the whole page a burst of 30, refilling one per second. Waiting for admission, removal and readmission all travel on the control scope, so they get through on a busy page, while minting many principals still cannot bypass the page budget. The session's own retries back off and honour Retry-After too: the participation retry (1 s doubling to 2 min, jittered), its bounded dialing ([Many participants online](PEER_CONNECTIONS.md#many-participants-online)) and the host-sync link's background rounds.

### Nothing is written after the wipe starts

From the moment a removal wipe starts (a confirmed removal, or **Sign out and remove this page's data from this device**), the document writes no more local data. A late `pagehide`, `visibilitychange` or input handler cannot leave fresh data on a removed device.

- **`tendril.local.closed`** turns true synchronously, before any wipe runs, and stays true for the life of the document. `tendril.local.onClose(listener)` runs each listener once, at that moment. For sign-out, it turns true before the logout request.
- **Every tab closes before anything is deleted.** Each open tab announces itself on the origin's `tendril-local` channel at boot, when it becomes visible and when it resumes, answers other tabs' announcements, and says goodbye when it enters the back/forward cache, freezes or unloads. At the close the tab broadcasts it to the page's other tabs, which close and acknowledge. Nothing is deleted until every live tab it knows of has acknowledged and the channel has been quiet for 50 ms (`CLOSE_QUIET_MS`, which catches a tab that announced itself just before the close), and never later than 1 s after the close (`CLOSE_ACK_MAX_MS`, for a known tab that never answers). A tab alone deletes about 50 ms after its close. A tab that was not live at the time writes nothing, and closes on the removal marker when it returns.
- **Every wipe registered when the removal starts still runs**, including one whose owner unregisters it from a close listener. Afterwards the runtime also deletes every `chronolog-*` database left at the origin, unregisters every service worker there and removes every `tendril:` key.
- **The runtime blocks writes in the document.** Right after the close, `localStorage.setItem` and `sessionStorage.setItem` do nothing (removal still works). `indexedDB.open` throws `InvalidStateError` (`deleteDatabase` still works), `new Worker` and `new SharedWorker` throw, and service worker registration and `caches.open` reject. Nothing in that document recreates a deleted `chronolog-*` database, a session Worker, a device key or a saved release.
- **A removal marker survives the wipe.** The close writes `tendril:local-removed` (`{ reason, at }`, not page data) to `localStorage`. A tab that missed the broadcast closes on its `storage` event, or when it returns from the back/forward cache or becomes visible. A tab opened or reloaded later closes at boot, before the page can open its session, and shows the removal page. Only a sign-in navigation (`?_tendril_signin=1`, the removal page's **Open this page again** link) clears the marker. The page then boots as a new device.
- **A tab that boots after the removal runs none of the page's code.** The host injects a small removal gate right after the deferred runtime tag. When the marker is set, the gate makes the rest of the document inert text, so the page's markup and scripts are never parsed. The runtime then shows the removal page, and `DOMContentLoaded` and `load` still fire. If the runtime closes before the page's code has started (before `DOMContentLoaded`), it holds that code itself. During parsing it drops every node the parser adds, scripts included. As the deferred runtime it replaces the document, which drops the queued module scripts. Inline classic scripts in a document parsed before the removal began have already run. The runtime's boot retry ignores module scripts a removed document dropped.
- **The removal page carries no app element ids.** When local data closes mid-session, the removal page replaces the whole document after the wipe, so a handler that runs late finds none of the app's elements.
- **The starter helpers stop at the close**, so templates need no checks of their own:
  - `openPageStorage({ profileId })` (`shared/helpers/page-storage.mjs`) gives `{ storage, viewId, persistent }`. Pass its `storage` to `createViewStore` and `mountDevices`. Its keys live under one per-profile namespace, `tendril-page:<profileId>:`. After the close, writes are no-ops and reads return null. The wipe deletes the whole namespace and the tab's view id.
  - `liveViewStorage(profileId)` (`persisted-view.mjs`) neither reads nor writes IndexedDB after the close. This covers both live-view snapshots and `persistedSnapshot`.
  - After the close, `registerLifecycleFlush` never flushes, `mountDevTelemetry` closes, and `mountObservations` closes. The wipe deletes the panel's pending observation.
  - After the close, a guarded storage's reads return null without touching browser storage, so a view store's `readDraft` answers null and never throws.
  - `pageElement(selector)` (`page-element.mjs`) answers like `document.querySelector`. After the close, a lookup that finds nothing returns a detached stand-in element, so a late write goes nowhere. `await untilLocalOpen()` never settles once local data closed.
- **The templates shut down in a close listener.** Each template stops its live view, its listeners and its attachment from `tendril.local.onClose`, before the removal page replaces the document. The templates (notes, inventory, knowledge, call, session) look up elements with `pageElement`, and they `await untilLocalOpen()` after loading their configuration, so a page removed while it was booting starts nothing more. Their `pagehide` handlers null-guard the DOM reads they make.

Afterwards the device holds no `chronolog-*` IndexedDB database and no key of this page in `localStorage` except the removal marker.

## History closing on open-write pages

A page that accepts anonymous writes (`openWrite`) is a free-for-all chronolog. Anonymous ops enter the log with full effect: nothing is provisional and nothing is refused because a budget is full. Instead the page closes history behind a checkpoint, on a schedule:

- **Who signs.** The page's history admission (`$admission.schedule`) names a `signed-frontier` signer: a member or administrator device, or the page's agent program. It is never the host. A page created with `createPageGenesis({ admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer } }] })` gets it from the start; `session.admission.schedulePolicy` adds it later.
- **When.** After each completed host sync the signer's checkpoint writer (`session/checkpoint-writer.mjs` → `session/history-closing.mjs`) signs a checkpoint through `now - lagMs` once the last frontier is at least `cadenceMs` older, and the next sync carries the evidence. Page policy `$admission.historyClosing: { cadenceMs, lagMs, evictMembers }` sets both; the default is a daily checkpoint 24 h behind now.
- **Coverage.** A checkpoint signs a public CAS reference (`coverageRef`) to the exact set of covered operation IDs, even when their signed bodies have been evicted; the host and every replica resolve it before the admission policy verifies the frontier. A signer that restores the admitted state can close the next frontier from that state and the suffix.
- **What is evicted.** Behind the frontier, anonymous op bytes may be dropped everywhere: the host empties its hot and spilled rows and rewrites archive segments without them ([History archive](PROTOCOL.md#history-archive)); peers drop them too: after each completed host sync a device whose state frontier is settled and persisted drops the anonymous ops behind the frontier that frontier covers (`session.evictClosedOps`, through `evictClosedHistory`); their ids stay covered, so sync never pulls them again. Member ops stay unless `evictMembers` is true. Every op id stays known, so sync still settles.
- **New devices** boot from the checkpoint (the state snapshot that covers it) as usual; nothing behind the frontier is replayed.
- **Late ops.** An op that sorts before the closed frontier and is not in the checkpoint is excluded by history admission on every peer, and the host refuses to store it (`closed`). Its author's device re-stamps it: the same updates and visibility are submitted as a new op after the frontier, with the derived operation id `<original>~r<n>` (`restampExcluded`, run by the checkpoint writer after each sync). The excluded original stays inspectable through `session.operations.get`. An offline device whose writes stayed unsynced for longer than `lagMs` therefore sees them land with a new timestamp. Readiness (`session/readiness.mjs`) counts ops parked for missing history (`history/…` dependencies) in `waitingHistory` and excluded ones in `excluded`; neither makes `fold` pending, so a device booted from a snapshot stays usable.

## Durable storage

A local-first page is only reliable if the browser won't evict its storage. Browsers keep "best-effort" storage until disk pressure, so a page asks for persistent storage only when it protects something real:

- **When the app is installed.** Chromium grants persistence to installed apps without a prompt.
- **The first time this device holds local writes it could not deliver,** because it is offline or the host is unreachable. The session's host link counts facts the host has not received (`HttpSyncLink.pendingDelivery`, forwarded to the tab as the `delivery` owner extension). The runtime shows "Keep this page's data on this device?" in its own chrome when that count is above zero while offline, signed out or with the host unreachable, or for more than 10 s otherwise. Its button calls `tendril.local.storage.request()` (`navigator.storage.persist()`, like Chronolog's `requestPersistentStorage()`), so the browser prompt follows a user gesture. The notice is offered once per device.

Pages never request persistence at boot; `openBrowserOwner` no longer has a `persistStorage` option. Diagnostics read `persistentStorageState()` and never request.

## Rollout

Published releases bundle their own Chronolog and Tendriller browser code, so existing pages pick these changes up when their agent updates its packages and republishes.
