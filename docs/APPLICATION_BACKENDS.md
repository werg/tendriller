# The application session contract

New application? Start with [Build an app](BUILD_AN_APP.md) and its [complete session bootstrap](SESSION_BOOTSTRAP.md). This reference explains the contract implemented by that session.

Every application uses the same owned Chronolog session and one Tendriller binding. `ApplicationSelection` contains only `{id}`. There is no execution-profile discriminator or host fallback.

## Installation

```js
import { createApplicationBackend } from '@chronolog/peer-session/browser';
const application = createApplicationBackend(session);
tendril.application.install(application);
const installed = await tendril.application.ready();
```

The ID must equal the session's pinned application ID. Installation is single-assignment. `available` and `ready()` describe whether the adapter is installed, not whether peers are reachable or operations are synchronized. `session.identity.publicKey` is the signing identity.

## Owned local storage and materialization

Passive package imports do not open a database. Opening the page with `openLogPage`
(`@tendriller/core/log-page`, which the starter Worker's `servePageWorker` calls) opens the
device's owned local storage and the log state it kept. Materialization warms
independently of the first command or query; facts received from the log service can also
trigger a fold. Do not rely on the fold staying idle until the page asks for data.

Install the owning Worker's session when the page starts. Installing its backend
and awaiting `application.ready()` indicate adapter installation, not successful
materialization, peer connectivity or finality. Local signing and storage
prerequisites determine whether Save is available. A missing peer, failed view
query or an unreachable log service must not disable independent local authoring.

The device owns its signing identity, exclusive storage lock, pinned record
backend and signed journal. Existing storage resumes with the same identity and
backend; a failure must not silently switch storage or create an empty replacement
history. Explicit new-device capability checks choose a supported backend before
initialization. There is no migration or in-memory durability fallback.

SQL topics bind directly to built-in `chronolog/sql` (or a custom ES Module reducer importing `chronolog:sqlite` and `chronolog/rls`) over deterministic Merkle-paged `sqlite-cas.wasm`. Zero native C/C++ builds or separate materializer factories are required — SQLite-CAS loads lazily only when an active topic binds `chronolog:sqlite` / `chronolog/sql`. Platform trust initialization does not freeze application tables; ordinary authorized signed transactions (`migrate`, `exec`, `setRls`) create and evolve schema and write RLS rules.

On a page session, `status.database` is `ready` once the session is open, separately
from `online` and the sync fields (`pendingOperations`, `lastSyncAtMs`, `syncError`).
There is no `materializationError`: a write the reducers reject shows as a rejected outcome,
and `syncError` reports a failed sync. Keep stored original operations and drafts visible.
Missing keys are sealed to the device by an online member after admission (or taken from a
keyring), never replaced by new signing identities or keys. A device that stopped at a fact it
holds no key for reports `status.awaitingKeys`.
A device never needs a coordinator to author or read its own operations.

The owning Worker exposes `probeBrowserCapabilities()` from the Chronolog
`/worker` entry for an **explicit** scratch-only eligibility check. It separates
portable ML-DSA-65/ML-KEM-768 and Web Locks from OPFS and IndexedDB record writability.
The returned `events.backend` is only a recommendation for a *new* store, not
a reading of an existing device's immutable pin. A diagnostic does not open or
mutate a Tendriller application device; it is not an implicit enrollment,
database activation, or a proof of synchronized peers.

**SQLite-CAS shares the exact same `BytesStore` / Merkle-DAG CAS backend.** Both
browser OPFS and IndexedDB stores persist SQLite-CAS 4 KiB Merkle pages cleanly
through `ContentAddressedStore` with zero OPFS SAH-pool VFS requirement. Browser
workers get QuickJS-NG and, when the page passes `sqliteWasmUrl`, `sqlite-cas.wasm` from
`servePageWorker` (`@tendriller/kit/helpers/page-worker`), which hands them to `openLogPage`
as its reducer sandbox and SQLite driver. See
[browser qualification](E2E_TESTING.md#record-storage-and-browser-eligibility).

Native agents use the session directly. Browser code owns its session in a Worker and uses the public Worker facade. Both expose the same operation, query and status model. The Tendriller adapter changes API composition, not application semantics.

## Mandatory behavior

| Surface | Meaning |
| --- | --- |
| `submit({updates,operationId?,authorTimestampMs?})` | Sign and durably store one authored operation; success means stored locally, not executed or delivered |
| `operations.get(operationId)`, `.retry(operationId)` | Inspect or exactly retry the retained signed intent |
| `operations.subscribe({operationId})` | Observe stored, materialized, retained and finalized state changes |
| `readView()` | Capture one coherent materialized revision for query and event reads |
| `changes()` | Coalesced `materialized`, `finalized` and `dependency` invalidations with revised proposal IDs |
| `status`, `onStatus(...)` | Session phase, database state, pending dependencies, `canAuthor` and connected peers |
| `events.read(...)`, `events.publish(topic, payload)` | Read emitted facts from a captured view; publish through a declared event path |

The adapter derives SQL query availability from the session's materializer capabilities. `eventCommand` names an ordinary declared command accepting `{topic,payload}`; it enables `events.publish`. An unspecified event command does not create a hidden generic write path.

## Outcomes and reads

A `stored` operation retains its signed intent locally, with its operation ID, `opId` and author timestamp. A `materialized` operation records an accepted or rejected outcome, and rejection code at one revision. Rejected operations still keep their signed intent. A missing body, key or authority predecessor is a pending dependency, not a rejection. `finalized()` resolves with the outcome once an anchor statement from the log's settlement signers covers the write (or `rejected` with `late` if no signer took it within the window), and that outcome can differ from the provisional one. It is an [opt-in hook](APP_PATTERNS.md#finality-is-an-opt-in-hook) for genuine transactions; ordinary flows use `materialized()`. `retained()` always resolves to an empty list on the page log: anchor statements, not peer retention, make a write final. The facts are independent.

A read view captures a `local` (or, with finality, `final`) view and a revision `{digest, stateRoot, historyDigest, view, orderLength}`. Read query results and events from that view, then release it. Query results arrive as `{applicationId, revision, value}`. Coalesced change notifications tell a consumer to capture another view; they are not a replay log. An event cursor is consumer delivery progress bound to its revision and must be committed atomically with the consumer's own work.

A late operation with an earlier author time can revise outcomes that were previously reported. Closing signed frontiers are not on the page log yet, so `inspect().excluded` is always `false` there. The operation keeps its original signed intent. Expose the revision change and rederive from a coherent snapshot. There is no reapplication API. If intent is still wanted, the person reviews and submits a new operation, and the old one is never silently retimestamped.

For a complete native `changes()` → `readView()` → retained `feed` query loop with `await view.release()` in `finally`, cancellation and handled checkpoints, see [native event-consumer lifetime](AGENT_RESTART.md#native-event-reads-and-captured-view-lifetime). Read a topic's retained events from the captured view and acquire a new view after invalidation; a captured view is not an updating subscription.

## Host authority connection

A page session reads and writes through the page's log service (`_tendril/log/<method>`; see [Authority records and signed publications](AUTHORITY_AND_PUBLICATIONS.md)). It verifies each signed fact, the anchor statements of the log's settlement signers and the authority itself, and code release uses the independent publisher flow: a device with the log's `bind` capability signs a `release` fact. Local authoring and materialization continue while the service is unreachable. Service availability affects only syncing, finality (`finalized()`, when the host anchors), enrollment and publication.


## Owned participation

The page session owns its sync. `openLogPage` starts syncing with the log service in the background: on each notice pushed over `_tendril/log/signals`, on reconnect, and by polling only while no watch is up. Applications do not implement a second policy loop, and there is no coordinator or recovery selection. Sync never blocks Save. `status.online` says whether the session reaches the log service; `status.connectedPeers` counts the devices it is linked to directly over Chronolog's peer mesh (one per device, however many of its tabs are linked). See [peer participation](PEER_CONNECTIONS.md) for connections between devices.
