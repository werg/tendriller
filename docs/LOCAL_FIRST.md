# Local-first page loading

After its first visit, a page opens instantly from the device. It updates itself quietly, and it blocks or disappears only when access is actually lost, never because a sign-in session lapsed.

## Two local layers

A page opens from two things the device already holds:

| Layer | Where it lives | How it opens |
| --- | --- | --- |
| Code: the signed, immutable release | Service worker cache | A saved, complete release opens at once, online or offline. The network response only refreshes the cache for the next launch (stale-while-revalidate). |
| Data: Chronolog state | IndexedDB: the device's log identity and keys, the signed facts and anchor statements of the page's log that it has pulled, the last page info and genesis, and pictures of the first screen | `createPageView(profileId, derive, { render })` (`@tendriller/kit/helpers/page-view`) draws from a picture at once, marked stale, and follows the session handed to its `attach` once that is open. See [the first screen](#the-first-screen). |

The network never sits on the launch path. The only exceptions are the first visit, and an explicit forced refresh, which waits at most 3 s before falling back to the saved release. A device that already holds the page opens its session from the local copy without the host. An open that still fails for a transient reason (host unreachable, timeout, 429, 5xx) retries by itself with jittered backoff from 1 s doubling to 30 s, honouring Retry-After (`openBrowserOwner`'s `onRetry` reports each wait); permanent causes such as an expired sign-in or a missing page do not retry. A Worker script that fails to load (`WORKER_LOAD_FAILED`) or never reports ready (`BOOT_TIMEOUT`) is transient too: that Worker is terminated and a new one opens on the same backoff. A question to the page service whose answer is lost (a connection that died on a phone) is asked again after 6 s and after 16 s, and given up 20 s later (`session/page-fetch.ts`; `openBrowserOwner`'s `onService` hears of each wait); writes are sent once. The frame of a private page says which step is slow or failed, offers to try again, and keeps the failure with the page's errors (`tendril page errors`).

A page module script that fails to load (a 5xx, a truncated response, a dropped connection) is retried by the runtime (`runtime/src/boot-retry.ts`), with the same backoff and an "Opening retries in N s…" notice. The first retries re-add the entry script under a fresh `?tendril-retry=N` query (the document's module map keeps a failed URL failed); after that the runtime reloads the document, once a probe shows it answers again. The runtime script itself is covered too: the host injects a small inline retry before the deferred `tendril.js` tag (`server/src/runtime-retry.ts`), so a runtime that fails to load shows the same notice and reloads the document once both the runtime and the document answer, instead of leaving the page half-loaded. Once the service worker controls the page, it retries every GET it serves for a page document or an immutable page or runtime asset through a 408/429/502/503/504 answer (three more attempts within about 4 s; a request that fails outright, as offline, falls through at once) after checking its caches, and a document it has not saved that keeps failing opens as an "Opening this page" status page that retries by itself with the same backoff. The starter pages load their public `configuration.json` with `loadPublicConfiguration()` (`shared/helpers/boot-fetch.mjs`): a network error, a 408/429/5xx or a truncated body retries the same way with the notice, and only a 404 is final. In the owner Worker, a failed configuration or WASM download rejects with a `host_*` code, so `openBrowserOwner` opens a new Worker on backoff. A failed service worker registration retries later in the session (5 s doubling to 5 min, and when the device comes online). The publication watch (`_tendril/publication-ready`) reconnects only after its socket closed. It waits with jittered backoff from 1 s doubling to 60 s, and never less than the Retry-After its one failure probe reads on a 429 or 503. The backoff resets only after a socket stayed open for 30 s, so a socket that keeps dropping right after it opens keeps backing off.

## The first screen

A picture is the answers to the queries a page asks first; the page's own `derive` runs on it, so there is nothing to keep in step with the page's code. There are two sources:

- **This device's own**, of what it last drew, in the profile's `chronolog-views:<profileId>` database.
- **The signers' published one**, kept beside the log's checkpoints. A device that has nothing yet gets it with the log's first answer: the owner Worker posts it to the tab, which draws while the log opens.

Which queries are published is what the first drawing asked; nothing is declared. A page that asks something a picture does not hold is not drawn from it. A picture is stale until the live read replaces it, and `zeroRecordState` never takes it for an empty page.

## First visit and catch-up

A usable page needs its current first view and the permissions and keys for its ordinary actions; a painted cached view alone does not establish that. The load benchmark's `usable` milestone requires current-view readiness, the expected records, and an enabled authoring control.

Keep optional work outside that path. Opening the page's log does no upstream update polling; updates arrive via subscriptions and discovery pushes. The encrypted shell imports its required helpers directly, leaving the broad helper kit importable without preloading it. Service Worker readiness starts beside release selection and verified content retrieval, and keeps the Blob fallback when no controller is available.

### Opening the log (a device that holds the page vs. a new device)

- **A device that already holds the page:** `openLogPage` opens its `LogApplicationSession` from the device's own store with no network round trip (it keeps the last page info and the genesis) and catches up in the background.
- **A new device:** `GET _tendril/log/page` returns the log id, the host's sign-in key (`issuerPublicKeyHex`), its anchor key (`anchorKeyHex`), the page's `finality` setting and the caller's account and role, and `genesisOf` returns the genesis. The session's first sync then makes one `boot` call, which returns the genesis, per-domain delta entries with a cursor for each domain, the anchor statements the service holds, eligible checkpoint claims, group epochs and the authenticated device’s lockboxes. State pages load lazily. A signed-in device joins with the host's attestation (`POST _tendril/log/attest`), and an invitee redeems its invite. If a passkey, Personal Home, invite or central-access keyring exists, the device can recover its keys without another device online once the required authority facts and lockboxes are available; otherwise it reads what it can and unlocks as soon as an online member seals it the keys.

See [session bootstrap](SESSION_BOOTSTRAP.md#admission-wire-contract) for the wire details.

### Cursor catch-up, content-intrinsic Negentropy & offline rewrap retry

One sync protocol runs over the page's log service (`_tendril/log/<method>`):

- **Store cursor:** `pullAfter(logId, domain, cursor)` pages a domain's entries after an opaque cursor and returns the anchor statements held after the anchor cursor. Cursors page; they order nothing. Every fact sorts by its signed `(authorTime, factId)`, and the device checks each signed fact and each anchor statement itself. A pulled page is not a proof that the service returned every fact. See [time and finality](TIME_AND_FINALITY.md).
- **Content-intrinsic Negentropy:** reconciliation of local edits uses `(authorTime, factId)`, not the store cursor.
- **Honest offline-writer rewrap retry (`minWriteEpoch`):** When an offline device reconnects with locally authored edits encrypted under an epoch superseded by a key rotation (`minWriteEpoch`), the client automatically fetches the new epoch key, **rewraps (re-encrypts)** those edits, and re-submits them so honest offline work is never lost.
- **Pushed notices and idle polling:** a live signal-room watch wakes sync after a change and on reconnect. Without a watch, idle foreground polling backs off exponentially to 60 s; a hidden, idle document polls at 5 min. Pending writes, keys and errors retry; even a visibility-triggered sync respects `Retry-After`.

### Checkpoints, late earlier facts, and independent verification

A checkpoint binds a domain's final state through an author-time cut (`throughMs`), signed by an owner or admin. The service cannot tell whether the cut is final: readers trust a checkpoint by its signer, check it against the anchor statements they hold, and verify the publisher's authority before using it. A fact authored below a final cut is refused as `late`, so a final checkpoint is never rewound. Paranoid pages replay instead.

The UI remains editable while `status.presentation === 'provisional'`. `syncState(status, { stale })` shows “Checking in background…”. Submission acknowledges durable storage immediately; do not await `materialized()` to clear an ordinary editing form during catch-up. Retain the original operation identity and draft until its replayed outcome is known. Controls, code installation, permissions, keys, receipts, outgoing messages, imports, and irreversible effects always use independently verified state. See [verified checkpoints](VERIFIED_CHECKPOINTS.md).

#### Host storage and missing history

The stateless Worker reads and commits signed facts, anchor statements and CAS nodes in R2 through a conditional per-page manifest. Ordinary log RPCs cost zero Durable Object invocations. The page object hosts live signals and lightweight admin operations, not the log. A new device can start from an eligible checkpoint and pull its tail. Default retention (`auto`) can discard old bodies behind the previous checkpoint. A device that comes back behind that point starts again from the newest checkpoint (`HISTORY_PRUNED`) and keeps its unsent writes ([how much history the service keeps](VERIFIED_CHECKPOINTS.md#how-much-history-the-service-keeps)). `tendril page retention <slug> all` keeps everything. A page at its storage limit refuses further writes with 413 `quota`. A completed sync describes what the service held, not what other devices hold.

If the host loses its log (its copy of the page was deleted, or its store was lost), a device that kept the log (its signed history and the retained genesis) still opens it from its own store. An administrator's device, or an agent holding the whole verified history, gives the host its log back (`app.restoreHost()`); other devices open offline with `awaitingRestore` until then.

### `session.status.extensions.history`

The tab's `session.status.extensions.history` says whether this device holds the page's existing history yet, so a view with zero records can tell "nothing here" from "not here yet":

| Value | When |
| --- | --- |
| `awaiting-admission` | This device is not a member of the page's log yet (the admission phase is `waiting-admission` or `waiting-approval`). |
| `unknown` | The device is a member that is offline and has not completed a sync yet. Nothing can be said. |
| `catching-up` | The device is a member and online, and its first sync has not completed. |
| `current` | A sync has completed (`status.lastSyncAtMs` is set): at that sync, this device held everything the page's log service held. |

`current` means exactly this: at its last sync, this device held everything the service held. It never claims more. The session syncs on each pushed notice and on reconnect, and keeps retrying on its own timer while writes are unsent, a key is missing or a sync failed (`status.syncError`).

`pageStatus` in `session/page-session.mjs` (`@tendriller/core/page-session`) derives it from the session's membership and `lastSyncAtMs`, and adds `keyState`.

Starter helpers:

- `zeroRecordState(history, { empty })` in `shared/helpers/persisted-view.mjs` returns what a zero-record view shows: "Joining — waiting for approval", "Syncing existing records…", an offline note for `unknown`, and the page's own empty state only when `current`. Pass it `currentSnapshotReads(session).historyFor(snapshot)`, not the raw status: a read that began before the host round became current, a copy saved on this device and a provisional presentation of an unverified snapshot can still be painted, but none of them may claim the page is empty. `reads.updateHistory(history)` on each status change and `reads.refresh(live)` on the transition to `current` obtain a read begun after it, also for a page that is genuinely empty.
- `describeAdmissionStatus` in `shared/connection.mjs` adds `history`, and `syncing: true` with "Syncing existing records…" while a connected device catches up; the connection card stays visible meanwhile.

Local authoring is never blocked by any of these: Save works in every state.

### Back/forward cache

`attachment.resume()` (Chronolog's `resumeAttachment()`) re-notifies status listeners and emits one `materialized` change, so live views and status listeners re-derive by themselves after the page returns from the back/forward cache. Pages need no manual `live.refresh()` on `pageshow`.

### Check the first useful action

Measure from the user's click to the first working control or useful data, then separately to admission, encrypted reads and saved changes. Test in a clean browser and again with retained state. Hold the log response open in a browser test. The shell should explain what is pending and independent actions should work. For example, Personal Home can show recent account links while device admission is pending. A private bookmark or a key backup still requires the owner's session.

Run `tendril page build <slug>` and inspect `startup` (inside `build` for portable builds). The local MCP `page_build` and `page_preview` results also include `startup` for pages with boot hints. `hintedFiles`, `hintedBytes` and `largest` describe the local files named by the boot hints, counted once each before compression. They exclude the host runtime, remote SDK files, additional imports and log traffic. Check the browser waterfall for those and for repeated downloads across the page and Worker. A smaller package can be slower if the browser now fetches a series of tiny chunks.

- Use the standard page builder and keep `tendriller-boot.json` in the publication. Its worker path lets the runtime start the device while page modules load. Reuse that worker through `openBrowserOwner`. Resolve publication assets against `document.baseURI` even when the importing module lives under `chunks/`.
- Load optional editors, diagnostics and verifiers when requested. A dynamic import inside a single-file bundle can still transfer every byte at startup. Verify the requests on a real build.
- Share one open promise per device in a tab. Render retained state while sync proceeds. Wait for catch-up only where the result depends on fresh state. Do not remove admission, signature verification or write acknowledgements to improve a timing.
- Count requests to open the log, load configuration and start the Worker. Test a stalled or failed request as well as a successful one. A spinner or zero placeholder is not a successful first render.

### First-visit performance targets

These are targets, not guarantees: on an email-sized page, first data renders in under 3 s on a desktop and under 5 s on a phone, from navigation on a new device whose only online member is the agent program. Measure with the bench `cold-agent` scenario (`dataRendered`):

```sh
npm run build
npm run bench -- --scenarios cold-agent --shape email --small-items 80              # desktop
npm run bench -- --scenarios cold-agent --shape email --small-items 80 --throttle   # phone proxy: 4x CPU, 150 ms RTT
```

See `scripts/bench/README.md`.

### The first visit after a publish

A new release's files are cold at the edge until something reads them. The host no longer reads a release's pinned assets ahead of time when it is published (the old `warmPinnedAssets` went with the previous publish path), so the first request in each data center reads each file from R2, which is global, through the path that serves `_publications/<n>/` files. The byte cache is the Workers Cache API, which is per data center.

The page runtime starts the page Worker from the document before the page's modules load (`runtime/src/prestart.ts`), and posts it the WASM it compiled from the document's preloads. `openBrowserOwner` takes it explicitly with `tendril.takeWorker(workerUrl)` and passes it as `worker` to Chronolog's `connectTabWorkerOwner`. The take hands the Worker over once, for its own module URL only, and replays every message the Worker posted meanwhile after the caller's listeners are attached. `window.Worker` is never replaced. A take for another URL, a second take, a take after the Worker failed to load or after 60 s unadopted (when the runtime terminates it), or a take once local data closed returns `undefined`, and `openBrowserOwner` constructs its own Worker (as every retry does). A device whose page data was removed starts no Worker until a sign-in navigation. Every reload starts and takes its own new Worker.

The starter build normally adds static imports for session chunks to the worker. Desktop opts into a shared build graph instead. The build recipe records `runtimeGroups: 1` to group dynamic imports inside selected pinned session and QuickJS packages. The worker can download those dependencies together and still initialize the code on demand. Dynamic imports in page code remain separate, including the module that joins the room.

The document starts QuickJS. The worker loads SQLite-CAS and the Linux machine when a program asks for them. The log can suggest an earlier SQL download through its boot answer. Desktop uses `prefetch: false` for these heavyweight hints because an installed tool may never run. A foreground wait shows progress after 400 ms.

### Desktop startup

Set `"sharedRuntime": true` in `tendril.json` to share a single dependency graph between the worker and the page. Put session-only imports behind one dynamic import. Both realms still execute their own instances. The build gives shared chunks stable hashed names beside the entries so that `import.meta.url` resolves copied documents correctly. A public edge cache can reuse verified bytes across publications and pages after checking the current request's access. Private objects keep their page-scoped cache keys.

The host-injected application ID scopes a small index of the last 24 shared windows. It stores identifiers and built-in app types. A click records a focus preference. The worker restores its IndexedDB replica and checks the signed checkpoint and later facts in the background. The first non-provisional room view replaces that index. The index grants no rights, contains no file data and cannot launch a command. Private apps can already edit and save on this device. A queued launch runs once after handoff or is cleared on permanent failure.

When the browser has idle time it can warm a small bundled document. Focus and hover can nominate another. Data Saver, very slow connections and hidden tabs suppress speculation. Only a catalog entry with `prestart:true` may prepare a private frame. This is for self-contained, side-effect-free starts. The frame expires after a minute. Browsers without atomic moves use the verified document instead. Prestarting never opens a shared window or creates a history entry.


## Why stale code is safe

The log pins reducer bindings. An older UI still submits commands to the
program in force for the write. That program must validate every request.
Older clients can misunderstand new state or send an obsolete command.
Preserve drafts after rejection and re-read the current view before retrying.

Launch opens the saved release. A newer release takes over through the live
update controller once application holds, IME composition, gestures and
typed drafts allow it. Keep readers tolerant of new fields. Test the
[page migration](STATE_MODELS.md#change-a-deployed-page) with an old tab
and a fresh device.

## Access changes

| What happened | How the device learns it | What the device does |
| --- | --- | --- |
| The sign-in session expired or was reset (including a storage cutover) | Revalidating the navigation returns a sign-in redirect or 401 (the service worker posts `session_expired`), or the publication watch's probe sees one | Keeps the saved release and local data. The page opens normally, with a "Sign in to sync" notice in the page chrome (`tendril.local.session === 'expired'`); its **Later** button hides the notice until the session state changes again. Its **Sign in** link adds `?_tendril_signin=1`, which the service worker always sends to the host, so the browser follows the host's sign-in redirect and comes back to the page's main address. Local authoring continues and syncs after sign-in. Nothing new is granted, because the host still authenticates every request. |
| The device was removed from the page | The admission state reports `selfRemoved: true` | Wipes this page's local data and keys on this device (`wipeBrowserProfile`), plus its saved releases and service worker, in every open tab of the page, and shows a removal page. |
| The page was deleted or suspended | Revalidation returns 404 or 410, or 403 "unavailable" | Drops the saved document and reloads, so the host's own page shows. |
| The user signs out | Page options → Sign out | Offers two choices: **Sign out**, which ends this browser's page session (`POST _tendril/auth/logout`) and keeps this device's copy, or **Sign out and remove this page's data from this device**, for shared computers. Neither signs the account out of the service. |

### While the sign-in has expired

The page behaves as if the host were unreachable. Page API requests use manual redirects, so a sign-in redirect surfaces as `session_expired` rather than a cross-origin network error. The publication watch stops after one probe. The log sync and peer discovery back off as they do offline. Nothing reloads: every navigation opens the saved release again and repeats the notice.

### The removal trigger

Removal is never inferred from a host reply or a transient phase. The page owner (`session/log-admission.mjs`) reports `phase: 'removed'` with `selfRemoved: true` only when this device is no longer a member and its key is in the `revoke_device` register of the log's latest verified authority state. The runtime wipes the device when it sees that state (`runtime/src/device.ts`). A transient failure (offline, 429, 5xx, a truncated reply) never counts, because only a signed authority fact does, and a device learns of it by syncing: a pushed notice wakes the sync, so the wipe follows within moments of the removal being written. A device that is merely waiting for admission is never `removed`.

Only one tab needs to confirm. Every tab of the page shares one profile and one origin, whatever base it was entered through (`/s/<key>/` or the bare `/`). The confirming tab tells the others over the origin's `tendril-local` BroadcastChannel, and each of them closes and wipes at once, without a confirmation of its own.

Each page request (except pinned `_publications/<n>/` asset files, which have their own per-principal allowance) is charged to the page budget and to its owner account's budget (`PAGE_RATE`, `ACCOUNT_RATE`), shared by every device on the page. Device-signed log calls such as `pullAfter` and `submitEntries` charge only the page budget, never the owner account's. A refused request gets 429 `page_rate_limited` or `account_rate_limited` with `Retry-After: 5`.

Page-object traffic has separate limits. Three daily UTC counters (requests, SQL rows read and rows written) are shared across a page owner’s pages under that account’s plan. A refused DO request returns 429 `do_daily_quota_exceeded` with `Retry-After` to the next UTC day. The page object also has short-term per-principal and page-wide `READ_BUDGET` and `WRITE_BUDGET` buckets. Respect `Retry-After` rather than polling through debt. Neither DO row budget applies to ordinary R2 log reads or writes.

### Nothing is written after the wipe starts

From the moment a removal wipe starts (a confirmed removal, or **Sign out and remove this page's data from this device**), the document writes no more local data. A late `pagehide`, `visibilitychange`, or input handler cannot leave fresh data on a removed device.

- **`tendril.local.closed`** turns true synchronously, before any wipe runs, and stays true for the life of the document. `tendril.local.onClose(listener)` runs each listener once, at that moment. For sign-out, it turns true before the logout request.
- **Every tab closes before anything is deleted.** Each open tab announces itself on the origin's `tendril-local` channel at boot, when it becomes visible and when it resumes, answers other tabs' announcements, and says goodbye when it enters the back/forward cache, freezes, or unloads. At the close the tab broadcasts it to the page's other tabs, which close and acknowledge. Nothing is deleted until every live tab it knows of has acknowledged and the channel has been quiet for 50 ms (`CLOSE_QUIET_MS`), and never later than 1 s after the close (`CLOSE_ACK_MAX_MS`).
- **Every wipe registered when the removal starts still runs**, including one whose owner unregisters it from a close listener. Afterwards the runtime also deletes every `chronolog-*` database left at the origin, unregisters every service worker there, and removes every `tendril:` key.
- **The runtime blocks writes in the document.** Right after the close, `localStorage.setItem` and `sessionStorage.setItem` do nothing (removal still works). `indexedDB.open` throws `InvalidStateError` (`deleteDatabase` still works), `new Worker` and `new SharedWorker` throw, and service worker registration and `caches.open` reject.
- **A removal marker survives the wipe.** The close writes `tendril:local-removed` (`{ reason, at }`, not page data) to `localStorage`. A tab opened or reloaded later closes at boot and shows the removal page. Only a sign-in navigation (`?_tendril_signin=1`, the removal page's **Open this page again** link) clears the marker and boots as a new device.
- **A tab that boots after the removal runs none of the page's code.** The host injects a small removal gate right after the deferred runtime tag that makes the rest of the document inert when the marker is set.
- **The removal page carries no app element ids**, and starter helpers (`openPageStorage`, `registerLifecycleFlush`, `mountDevTelemetry`, `mountObservations`, `pageElement`, `untilLocalOpen`) stop cleanly at the close.

Afterwards the device holds no `chronolog-*` IndexedDB database and no key of this page in `localStorage` except the removal marker.

## History closing on open-write pages

A page that accepts anonymous writes (`--access write-anonymous`: anyone with the link reads and writes without signing in) takes them as guest writes (no join; each fact is signed by the visitor's key and checked by every replica), and the page's log service stores each write within the page's guest limits (`tendril page guests`).

A guest write sorts by the author time its signer chose, like any other. Anchor statements close history: a write that reaches the settlement signers after they closed its date is refused as `late`, and the device writes it again under a new date. Above the latest final cut, a later offline input can still sort earlier and revise provisional outcomes.

## Durable storage

A local-first page is only reliable if the browser won't evict its storage. Browsers keep "best-effort" storage until disk pressure, so a page asks for persistent storage only when it protects something real:

- **When the app is installed.** Chromium grants persistence to installed apps without a prompt.
- **The first time this device holds local writes it could not deliver,** because it is offline or the host is unreachable. The runtime reads the count of facts the host has not received (`tendril.local.storage.pendingDelivery`) from the owner's `delivery` extension, and shows "Keep this page's data on this device?" in its own chrome when that count is above zero while offline, signed out, or with the host unreachable, or for more than 10 s otherwise. The page log owner does not serve that extension yet (the runtime's `delivery.pending` call), so on a page log this trigger does not fire; the install trigger above still does. Its button calls `tendril.local.storage.request()` (`navigator.storage.persist()`), so the browser prompt follows a user gesture. The notice is offered once per device.

Pages never request persistence at boot; `openBrowserOwner` no longer has a `persistStorage` option. Diagnostics read `persistentStorageState()` and never request.

## Rollout

Published releases bundle their own Chronolog and Tendriller browser code, so existing pages pick these changes up when their agent updates its packages and republishes.
