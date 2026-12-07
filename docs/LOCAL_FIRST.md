# Local-first page loading

After its first visit, a page opens instantly from the device. It updates itself quietly, and it blocks or disappears only when access is actually lost, never because a sign-in session lapsed.

## Two local layers

A page opens from two things the device already holds:

| Layer | Where it lives | How it opens |
| --- | --- | --- |
| Code: the signed, immutable release | Service worker cache | A saved, complete release opens at once, online or offline. The network response only refreshes the cache for the next launch (stale-while-revalidate). |
| Data: Chronolog state | IndexedDB: device keys, the encrypted journal, prolly-tree snapshots, and a materialized view snapshot | `createLiveView(session, derive, { persistKey, storage: liveViewStorage(profileId) })` stores each coherent snapshot in the profile's `chronolog-views:<profileId>` database. `shared/helpers/persisted-view.mjs` reads it at startup and paints it, marked stale, before the worker has opened. |

The network never sits on the launch path. The only exceptions are the first visit, and an explicit forced refresh, which waits at most 3 s before falling back to the saved release. A device that already holds the page opens its session from the local copy without the host. An open that still fails for a transient reason (host unreachable, timeout, 429, 5xx) retries by itself with jittered backoff from 1 s doubling to 30 s, honouring Retry-After (`openBrowserOwner`'s `onRetry` reports each wait); permanent causes such as an expired sign-in or a missing page do not retry. A Worker script that fails to load (`WORKER_LOAD_FAILED`) or never reports ready (`BOOT_TIMEOUT`) is transient too: that Worker is terminated and a new one opens on the same backoff.

A page module script that fails to load (a 5xx, a truncated response, a dropped connection) is retried by the runtime (`runtime/src/boot-retry.ts`), with the same backoff and an "Opening retries in N s…" notice. The first retries re-add the entry script under a fresh `?tendril-retry=N` query (the document's module map keeps a failed URL failed); after that the runtime reloads the document, once a probe shows it answers again. The runtime script itself is covered too: the host injects a small inline retry before the deferred `tendril.js` tag (`server/src/runtime-retry.ts`), so a runtime that fails to load shows the same notice and reloads the document once both the runtime and the document answer, instead of leaving the page half-loaded. Once the service worker controls the page, it retries every GET it serves for a page document or an immutable page or runtime asset through a 408/429/502/503/504 answer (three more attempts within about 4 s; a request that fails outright, as offline, falls through at once) after checking its caches, and a document it has not saved that keeps failing opens as an "Opening this page" status page that retries by itself with the same backoff. The starter pages load their public `configuration.json` with `loadPublicConfiguration()` (`shared/helpers/boot-fetch.mjs`): a network error, a 408/429/5xx or a truncated body retries the same way with the notice, and only a 404 is final. In the owner Worker, a failed configuration or WASM download rejects with a `host_*` code, so `openBrowserOwner` opens a new Worker on backoff. A failed service worker registration retries later in the session (5 s doubling to 5 min, and when the device comes online). The publication watch (`_tendril/publication-ready`) reconnects only after its socket closed. It waits with jittered backoff from 1 s doubling to 60 s, and never less than the Retry-After its one failure probe reads on a 429 or 503. The backoff resets only after a socket stayed open for 30 s, so a socket that keeps dropping right after it opens keeps backing off.

## First visit, 1-RTT boot, and unified catch-up

A usable page needs its current first view and the permissions and keys for its ordinary actions; a painted cached view alone does not establish that. The load benchmark's `usable` milestone requires current-view readiness, the expected records, and an enabled authoring control.

Keep optional work outside that path. The genesis/authority bootstrap does no upstream update polling; updates arrive via subscriptions and discovery pushes. The encrypted shell imports its required helpers directly, leaving the broad helper kit importable without preloading it. Service Worker readiness starts beside release selection and verified content retrieval, and keeps the Blob fallback when no controller is available.

### 1-RTT boot (returning principal vs. new device)

- **Returning authenticated principal:** One round trip (`GET _tendril/application?bootstrap=1`) returns genesis, the latest authority settlement statement, the latest settlement statement of each readable domain, a **prolly-tree authority proof** (`authorityRoot`, verifiable in kilobytes of pure JS without SQLite WASM), the best acceptable checkpoint claim for the client's rules, and the tail of facts after that checkpoint. State pages load lazily.
- **Brand-new unauthenticated device:** RTT #1 returns public genesis and public authority state; RTT #2 enrolls its ML-DSA-65 signing key and mandatory ML-KEM-768 `wrapKey` with a fresh single-use proof (`issuedAt` + `nonce`) and **self-admits** against the authority clock's `statement.time`. If a pre-sealed passkey keyring, Personal Home recovery box, or invitation capsule exists, the device unlocks keys immediately with zero members online; otherwise it downloads ciphertext while waiting and unlocks as soon as a member pushes its lockbox over the open discovery socket.

See [session bootstrap](SESSION_BOOTSTRAP.md#first-visit-enroll-at-boot-admission-pushed) for the wire details.

### Sequenced catch-up, content-intrinsic Negentropy & offline rewrap retry

One sync protocol runs across HTTP, WebSocket, and WebRTC:

- **Sequenced cursor catch-up (`O(new facts)`):** Pulls facts after position `N` per domain with settlement statements and their prolly-tree `delta` roots as integrity checks (assertions first, then commands for readable labels, then content lazily by hash).
- **Content-intrinsic Negentropy & prolly diffs:** For peer-to-peer links, unsequenced local edits, and clockless logs, reconciliation uses **Negentropy** keyed strictly by **content-intrinsic keys** — `(authorTime, factId)`, or `(0, factId)` under Hardened Metadata when outer `authorTime` is hidden — never by local or sequencer positions. Peers already holding prolly trees of a set can diff them directly in `O(Δ)`.
- **Honest offline-writer rewrap retry (`minWriteEpoch`):** When an offline device reconnects with locally authored edits encrypted under an epoch superseded by a key rotation (`minWriteEpoch`), the client automatically fetches the new epoch key, **rewraps (re-encrypts)** those edits (re-binding any signed outer notice header), and re-submits them so honest offline work is never lost.
- **Notifications & epoch-rotation wakeup fallback:** Layer-1 content-free position wakeups drive live UI refresh, background sync, and agent wakeups, including an automatic **Layer-1 wakeup on every group epoch rotation** so sleeping Web Push clients and offline agents wake once, sync the new epoch key, and re-register their Layer-2 opaque HMAC tags (which ride in signed outer notice headers verified against the pinned notification view, with confirmed `bad_notice` revoking `notify`). Hardened Metadata (Paranoid) uses Layer-1 wakeups only.

### Checkpoints, late earlier facts, and independent verification

A checkpoint is a derivation claim (`@chronolog/derivations`) covering a range of settled **positions** (not a time prefix):

- Under **`authored` order with a contract** (the default), a late fact authored before the watermark is **clamped** to the current watermark by default (with its original `authorTime` kept for display), so offline work is reordered rather than lost and checkpoints taken at the watermark never rewind. (Strict domains such as ledgers may choose `reject` instead.)
- Under **`arrival` order**, position is order, so nothing rewinds after settlement.
- **Without a contract** (P2P / Paranoid), `index` principals keep a logarithmic **checkpoint ladder** so a late earlier fact rewinds in one fetch.

On the default Data Path, thin clients may trust service-claimed `authorityRoot`s and checkpoint claims for immediate first paint and verify them asynchronously in the background (with explicit provisional presentation while background replay runs). Setting the **Data Path** trust axis to **Hardened (Paranoid)** refuses service-claimed roots and provisional candidates altogether, requiring independent local replay or trusted member claims.

The UI remains editable while `status.presentation === 'provisional'`. `syncState(status, { stale })` shows “Checking in background…”. Submission acknowledges durable storage immediately; do not await `materialized()` to clear an ordinary editing form during catch-up. Retain the original operation identity and draft until its replayed outcome is known. Controls, code installation, permissions, keys, receipts, outgoing messages, imports, and irreversible effects always use independently verified state. See [verified checkpoints](VERIFIED_CHECKPOINTS.md).

#### Host storage and missing history

The host moves older original operations and encrypted envelopes into immutable archive segments while keeping hot storage bounded and retaining required control dependencies. A history-admission frontier no longer authorizes permanent deletion of signed operation bytes.

Mailbox replies report `mailboxTrimmed`, storage budgets, and unavailable facts. If original history cannot be recovered from the archive or a peer, replay verification remains incomplete; a signed snapshot cannot replace it. A converged host round describes the host's held facts, not global completeness or availability of bytes reported missing.

### `session.status.extensions.history`

The tab's `session.status.extensions.history` says whether this device holds the page's existing history yet, so a view with zero records can tell "nothing here" from "not here yet":

| Value | When |
| --- | --- |
| `awaiting-admission` | The admission phase is `waiting-admission` or `waiting-approval`. |
| `unknown` | The latest host round failed and no peer is connected (also for a removed or closed device). Nothing can be said. A round that failed only because its holder closed the link (`HTTP_SYNC_CLOSED`, participation closing), or a failure that ends after a later round started, does not count. |
| `catching-up` | The page keys are still missing, or no qualifying host round has converged yet. |
| `current` | A host round that **started** after admission and key arrival completed with the authority/control scope `converged: true` and, on a private log where this device is a reader, the mailbox scope `converged: true` and not held back for a snapshot. |

`current` means exactly this: at that round, this device held everything the host held. It never claims more. When the device becomes ready, its owner requests one host round, and retries with backoff from 1 s to 5 min until a round converges. A later round that does not converge returns it to `catching-up`. A later round that fails turns a `current` device `unknown`, and the owner keeps retrying on the same backoff until the host answers again. These rounds are the owner's own (`history:host-sync` on the timeline). Every tab runs them for itself ([multi-tab](MULTI_TAB.md)).

The owner Worker derives it (`trackHistory`, from the admission phase and host sync rounds) and publishes it as the `history` status extension (`session.setStatusExtension('history', …)`, from `serveBrowserOwner` in `session/worker.mjs`); a change is an ordinary status notice.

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

A new publication's files are cold at the edge until something reads them. When the host accepts a publish (`page publish`, or a browser publisher), the Worker that forwarded it reads every pinned asset of the release once, in the background (`warmPinnedAssets` in `server/src/files.ts`), through the same path that serves `_publications/<n>/` files. It skips HTML (the page object renders it) and stops at 256 files, 8 MiB per file, or 64 MiB in all. That byte cache is the Workers Cache API, which is per data center. So warming covers the data center that handled the publish, which for an agent next to its person is usually theirs. A visitor elsewhere still reads each file from R2, which is global, on the first request in their data center.

The page runtime starts the page Worker from the document before the page's modules load (`runtime/src/prestart.ts`), and posts it the WASM it compiled from the document's preloads. `openBrowserOwner` takes it explicitly with `tendril.takeWorker(workerUrl)` and passes it as `worker` to Chronolog's `connectTabWorkerOwner`. The take hands the Worker over once, for its own module URL only, and replays every message the Worker posted meanwhile after the caller's listeners are attached. `window.Worker` is never replaced. A take for another URL, a second take, a take after the Worker failed to load or after 60 s unadopted (when the runtime terminates it), or a take once local data closed returns `undefined`, and `openBrowserOwner` constructs its own Worker (as every retry does). A device whose page data was removed starts no Worker until a sign-in navigation. Every reload starts and takes its own new Worker.

The starter build (`shared/page-build.mjs`) turns the session's own lazy chunks into static imports of `worker.mjs`. These are Chronolog's and QuickJS's `import()` splits: the session runtime, the IndexedDB store, and the QuickJS FFI and Emscripten loader. They then download with the Worker's first module wave instead of in sequential waves inside session creation. A page's own `import()` calls stay lazy.

## Why stale code is safe

State semantics live on the log: program bindings and atomic `upgrade(topic, newProgramHash, migrationInput)` transitions are pinned in the log, not in the UI release. Every peer, including a tab running an older release, materializes state with the same reducers. An older release can only *display* newer state imperfectly; it cannot corrupt it.

So launch always opens the saved release. A newer release takes over through the live update controller as soon as no application hold, IME composition, pointer gesture, or typed draft defers it. Agents should write views that tolerate fields and rows they don't recognise.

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
- this device's key is revoked in the verified on-log authority state (and not readmitted);
- the host agreed: either two consecutive completed host authority/control syncs, or the host refused this principal's mailbox sync with 403 `participant_member_required` (no key of the signed-in account or link reads the log any more).

The host never refuses a removed device's public authority sync, so the device can always learn of its removal and of a readmission. A transient failure (offline, 429, 5xx, a truncated reply) never counts as agreement.

The confirming syncs do not wait for the next scheduled poll. As soon as the phase is `removed` and the key is revoked on-log, the controller runs the next sync 250 ms later, so a pushed removal wipes the device in about 1.5 s. A failed sync retries after 250 ms, doubling to 4 s and never sooner than the host's Retry-After (`removalConfirmDelayMs`, `maxRemovalConfirmDelayMs`).

A device that learns of its removal from a peer while the host is unreachable waits until the host syncs before it wipes anything. A device that is merely waiting for admission is never `removed`.

Only one tab needs to confirm. Every tab of the page shares one profile and one origin, whatever base it was entered through (`/s/<key>/` or the bare `/`). The confirming tab tells the others over the origin's `tendril-local` BroadcastChannel, and each of them closes and wipes at once, without a confirmation of its own.

Admission traffic is never starved by other traffic on the page. Each page request (except pinned `_publications/<n>/` asset files, which have their own per-principal allowance) is charged to the page budget and to its owner account's budget (`PAGE_RATE`, `ACCOUNT_RATE`), shared by every device on the page. A refused request gets 429 `page_rate_limited` or `account_rate_limited` with `Retry-After: 5`. A control/authority sync that these budgets refuse can still pass on the page's control lane (`CONTROL_LANE` in `server/src/traffic-budget.ts`), which is used only then (burst of 6 syncs per account refilling 1 every 3 s; burst of 30 page-wide refilling 1/s). The session's own retries back off and honour Retry-After too: the participation retry (1 s doubling to 2 min, jittered), its bounded dialing ([Many participants online](PEER_CONNECTIONS.md#many-participants-online)), and the host-sync link's background rounds.

### Nothing is written after the wipe starts

From the moment a removal wipe starts (a confirmed removal, or **Sign out and remove this page's data from this device**), the document writes no more local data. A late `pagehide`, `visibilitychange`, or input handler cannot leave fresh data on a removed device.

- **`tendril.local.closed`** turns true synchronously, before any wipe runs, and stays true for the life of the document. `tendril.local.onClose(listener)` runs each listener once, at that moment. For sign-out, it turns true before the logout request.
- **Every tab closes before anything is deleted.** Each open tab announces itself on the origin's `tendril-local` channel at boot, when it becomes visible and when it resumes, answers other tabs' announcements, and says goodbye when it enters the back/forward cache, freezes, or unloads. At the close the tab broadcasts it to the page's other tabs, which close and acknowledge. Nothing is deleted until every live tab it knows of has acknowledged and the channel has been quiet for 50 ms (`CLOSE_QUIET_MS`), and never later than 1 s after the close (`CLOSE_ACK_MAX_MS`).
- **Every wipe registered when the removal starts still runs**, including one whose owner unregisters it from a close listener. Afterwards the runtime also deletes every `chronolog-*` database left at the origin, unregisters every service worker there, and removes every `tendril:` key.
- **The runtime blocks writes in the document.** Right after the close, `localStorage.setItem` and `sessionStorage.setItem` do nothing (removal still works). `indexedDB.open` throws `InvalidStateError` (`deleteDatabase` still works), `new Worker` and `new SharedWorker` throw, and service worker registration and `caches.open` reject.
- **A removal marker survives the wipe.** The close writes `tendril:local-removed` (`{ reason, at }`, not page data) to `localStorage`. A tab opened or reloaded later closes at boot and shows the removal page. Only a sign-in navigation (`?_tendril_signin=1`, the removal page's **Open this page again** link) clears the marker and boots as a new device.
- **A tab that boots after the removal runs none of the page's code.** The host injects a small removal gate right after the deferred runtime tag that makes the rest of the document inert when the marker is set.
- **The removal page carries no app element ids**, and starter helpers (`openPageStorage`, `liveViewStorage`, `registerLifecycleFlush`, `mountDevTelemetry`, `mountObservations`, `pageElement`, `untilLocalOpen`) stop cleanly at the close.

Afterwards the device holds no `chronolog-*` IndexedDB database and no key of this page in `localStorage` except the removal marker.

## History closing on open-write pages

A page that accepts anonymous writes (`openWrite`) can close history behind a settlement / history-admission contract (`signed-frontier` or committee):

- **Who signs.** The page's contract names a `signed-frontier` signer (a member or administrator device, or the page's agent program — never the host by default).
- **When.** After each completed host sync the signer's checkpoint writer (`session/checkpoint-writer.mjs` → `session/history-closing.mjs`) signs a statement/checkpoint through `now - lagMs` once the last frontier is at least `cadenceMs` older (default: daily checkpoint 24 h behind now).
- **Coverage & retention.** Every statement commits its covered set by **prolly-tree root**, never an unbounded inline list, and closing history changes inclusion policy without deleting original signed bytes from archives or peers.
- **Late inputs.** Under `authored` order with clamping, late offline writes are placed at the current watermark; under strict `reject` policies, an omitted input stays inspectable as excluded and can be explicitly re-submitted via `resubmitExcluded(session, opId)` from `@tendriller/core/history-closing`.

## Durable storage

A local-first page is only reliable if the browser won't evict its storage. Browsers keep "best-effort" storage until disk pressure, so a page asks for persistent storage only when it protects something real:

- **When the app is installed.** Chromium grants persistence to installed apps without a prompt.
- **The first time this device holds local writes it could not deliver,** because it is offline or the host is unreachable. The session's host link counts facts the host has not received (`HttpSyncLink.pendingDelivery`, forwarded to the tab as the `delivery` owner extension). The runtime shows "Keep this page's data on this device?" in its own chrome when that count is above zero while offline, signed out, or with the host unreachable, or for more than 10 s otherwise. Its button calls `tendril.local.storage.request()` (`navigator.storage.persist()`), so the browser prompt follows a user gesture. The notice is offered once per device.

Pages never request persistence at boot; `openBrowserOwner` no longer has a `persistStorage` option. Diagnostics read `persistentStorageState()` and never request.

## Rollout

Published releases bundle their own Chronolog and Tendriller browser code, so existing pages pick these changes up when their agent updates its packages and republishes.
