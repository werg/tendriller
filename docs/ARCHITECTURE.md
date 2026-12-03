# Architecture

Tendriller is built around **Chronolog (`chronolog`) as the central pipe**. Every application runs over one owned Chronolog session (`@chronolog/peer-session`) that combines:
- a flat, timestamp-ordered CRDT operation set (`(authorTimestampMs, author, opId)`),
- a Merkle-DAG Content-Addressed Store (`ContentAddressedStore` over `node:sqlite` or IndexedDB),
- a deterministic QuickJS-NG WASM sandbox (`TopicKernel`) running hash-pinned ES Module reducers from `$reducers`,
- built-in deterministic SQLite-CAS (`chronolog:sqlite`, `sqlite-cas.wasm` with FTS5 + `sqlite-vec` + `chronolog/rls`), and
- end-to-end encrypted peer replication (direct WebRTC + hibernating WebSocket relay + blind store-and-forward mailbox reached over one sync-v3 fact path) plus ephemeral signals (`@chronolog/signals`).

## Chronolog as the central pipe

| Pipe / transport | Package | Role and boundary |
| --- | --- | --- |
| Full peer session | `@chronolog/peer-session` (`/native`, `/worker`, `/browser`) | Durable local storage (`node:sqlite` / IndexedDB), `TopicKernel`, QuickJS-NG + `sqlite-cas.wasm`, operation journal, signals, chunked content, direct WebRTC + WS relay. |
| Blind-host control kernel | `@chronolog/peer-session/kernel` + `@chronolog/authority` | Pure `TopicKernel({ blindHostMode: true })` running in Tendriller's Cloudflare Worker Durable Object over *only* public `$*` control operations (`$reducers`, `$admission`, `$seals`, `$keys`, `$publications`, `$mounts`, `$builders`, `$branches`), also extracting `mailboxVerifyKeys` for padded envelopes, `onlog_group_rules` from `$admission.admission.groupPolicy`, committed public execution-state roots and the normalized `admissionSchedule`. The host and every session derive control state through the same `materializeControl`. |
| Host fact sync | `session/host-sync.mjs` (`connectHttpSync` from `@chronolog/peer-session`) + `server/src/sync-store.ts` | One sync-v3 link per session carries every fact to and from the host (`more` continuation; replies report `accepted`, `rejected` and `casRejected` with retryable flags and `unavailable` ids, plus `controlRevision`, `mailboxRevision`, `casWant`; the client keeps permanent refusals as `refused`). Every reconcile merges what it pulled once (`stageHttpSyncFacts`). A busy host answers 429 `sync_busy`. |
| CAS & derivation mirror | `@chronolog/peer-session/mirror` (`createCasMirrorHandler`, `isServableTree`) | Serves only the public partition at `/_tendril/{cas,derivations,audits,trees}/*`. Derivation claims (Chronolog `SignedClaim`, challengeable by re-derivation) are kept per drv hash and audit claims per audited output hash. CAS writes come only from owners and publishers; trees are served only for the served release (anything else is an inert sandboxed attachment with nosniff and private caching). |
| Reactive views & draft store | `@chronolog/peer-session` (`createLiveView`, `createViewStore`) | Coherent snapshot reads + separate local drafts and retained operation references. |
| Durable topic outbox | `@chronolog/peer-session` (`forwardSessionEvents`) | Cursor-based event pump bound to `revision.digest`. |
| Scoped tool pipe | `@chronolog/peer-session` (`createApplicationTools`, `createScopedApplicationTools`) | Capability-scoped, revision-aware tool surface for local agents and hosted MCP. |
| Local owner attachment | `@chronolog/peer-session` (`createApplicationOwner`, `connectApplicationOwner`) | Multi-tab browser and multi-CLI native attachment to one retained signing profile. |

## Ownership and reasoned exceptions

| Component | Owner | Why it is structured this way |
| --- | --- | --- |
| Application state, reducers, SQLite-CAS, replication, signals | Chronolog session (peers) | All application data and epoch keys stay strictly on admitted devices (and, while a call runs, in opt-in hosted MCP). Zero server-side application database. |
| Blind public-control host (`server/`) | Tendriller Cloudflare Worker + Durable Objects | Provides authenticated HTTPS origins, OAuth 2.1, immutable signed R2 asset hosting, WebRTC introductions/relay, a blind store-and-forward mailbox, and a blind `TopicKernel({ blindHostMode: true })` over `$*` public control topics. Reconciles active served code releases and WebSocket access automatically on late revocations. Zero `node:*` imports. |
| Opt-in hosted MCP participant (`server/src/mcp-participant.ts`) | Tendriller Worker DO (RAM-only per call) | Host-trusted, not blind: the server generates each grant's ML-KEM-768 wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it. Zero plaintext keys and zero plaintext data at rest: ML-KEM-768-sealed keys unwrap strictly in RAM from the OAuth Bearer token, hydrate an ephemeral `ApplicationSession` with static `quickjs-ng` + `sqlite-cas.wasm` directly from `$reducers`, read/write opaque AEAD envelopes against the unified blind mailbox + an epoch-encrypted materialized snapshot cache, and discard all plaintext material on exit (keys are zeroed in `finally`; exports go through the same sync store as every other participant). |
| History archive (`server/src/history-archive.ts`) | Tendriller Worker DO + R2 + edge cache | Public logs: hot snapshot + coverage + tail in the page object; older public op bytes in immutable content-addressed R2 segments listed in one manifest (`tendril-history-manifest/v1`, revision in sync-v3 meta); a viewer reads the edge-cached head and fetches only the segments its snapshot does not cover. Archived ids stay known to sync (served `unavailable`), quotas and notarization. See [protocol](PROTOCOL.md#history-archive). |
| Browser runtime & standalone tools (`runtime/`, `tools/`) | `@tendriller/runtime`, `@tendriller/tools` | Intentionally zero `@chronolog/*` runtime dependency in `runtime/` so page boot, offline cache, sensors, and voice stay tiny and decoupled. |
| Owner lifecycle & host glue (`session/`) | `@tendriller/core/{browser-owner,worker-owner,native-owner,admission,participation,native-rtc,diagnostics}` | Thin browser (WebLock dedicated Worker + tab RTC host) and Node (IPC supervisor + `node:sqlite` effect journal) wrappers over `@chronolog/peer-session`. |
| Multi-participant coordination (`collaboration/`) | `@tendriller/core/collaboration` | Optional ES Module reducer over `chronolog:sqlite` and client for addressed tasks, claims, and fan-in. |

## Strict two-way public / encrypted control partition

On private logs (`privateLog: true`), operations are partitioned strictly by visibility:
- **Public control operations (`visibility: 'public'`)** may update *only* `$*` control topics (`$reducers`, `$admission`, `$seals`, `$keys`, `$publications`, `$mounts`, `$builders`), and their reducers may read *only* public `$*` topics and public CAS nodes. On new private pages, public `$reducers` holds only `$*` control bindings and standard `chronolog/*` modules — never application reducers, schemas, or topic names.
- **Encrypted application operations (`visibility: 'encrypted'`)** are 192-bit HKDF per-op AES-256-GCM (`hkdf-aes-256-gcm`) encrypted under the current epoch key of one **key group**—`default` or an opaque 64-hex group id—with the group id bound into the AEAD AAD, optionally padded to power-of-2 buckets with `ANONYMOUS_AUTHOR` + `mailboxTag`. Each group's partition holds its own encrypted app reducers (`chronolog.reducers.<group>` with inline verified module payloads for blind-mailbox cold replay), encrypted seals (`chronolog.seals.<group>` for both paths and reducers), encrypted UI/branch manifests (`chronolog.publications.<group>`), and application topics (ordinary non-`$` names in `default`, or self-identifying `g.<groupId>.<name>` in subgroups). They may update *only* topics of their own group (`group:mismatch`) and observe only `$*` plus that group.
- **Two-layer private publications:** Public `$publications` serves a generic preloaded boot shell + Worker/WASM + `@tendriller/kit` + shared public dependencies (plus optional opt-in `publicBranding` / `publicAssets`), while bespoke app code, CSS, private params, `encryptedAssets`/`encryptedBlobs`, and confidential branch UIs are a key group's private release: files that are the group's private content, named by `chronolog.publications.<group>`, their ciphertext kept by the host's CAS mirror while public `$publications` retains it (opaque roots under an opaque key), decrypted and verified client-side by `bootPrivateApp` and mounted into the Service Worker's in-memory `/_tendril/private/` table. See [Private reducers & encrypted publications](design/PRIVATE_PUBLICATIONS_AND_REDUCERS.md).
- Idempotency is recorded in partitioned execution state and scoped to `(source log, visibility, author, operationId)`, so foreign identities and encrypted operations cannot collide with public control operations.

State and history are committed per partition: `public` plus one partition per key group (`session.partitionRoots()`). Because of this invariant, Tendriller's blind Cloudflare Worker holds only the `public` partition and derives bit-for-bit identical `$admission`, `$seals`, `$keys`, and `$publications` state to every full peer, whatever groups those peers can decrypt. Non-member control ops that the kernel rejects are not stored.

Each partition's state root commits both topic state and explicit execution-state
indexes: operation receipts, retry handles, applied-effect coverage, topic revisions,
author heads and epoch counters. Reducers and guards read those indexes by hash;
they do not require the original operation stream. Missing CAS paths suspend the
read until fetched. Snapshot bundles carry these roots, while exact source history
and its replay derivation remain verifiable audit evidence. The host retains the
reachable public execution graph alongside control code and verified derivations.
Private execution roots stay in encrypted snapshots and branch bootstrap data.
When the host serves a control snapshot, it durably pins that snapshot's verified
public execution graph within the control CAS quota. Advancing the current root
does not remove the older trie paths a new device needs to fold the suffix, and
host eviction does not discard them. A root-only bundle still omits those CAS
resources; bootstrap and ordinary CAS requests provide them separately.

Local operation inspection is asynchronous because a retained receipt can require
a CAS read. `chronolog_history` is a local top-level query diagnostic and is empty
during reductions, assumptions and nested queries. Applications that need a durable
feed retain it in topic state; see [State models](STATE_MODELS.md) and
[Page branches](PAGE_BRANCHES.md).

## Build boundaries

- `@tendriller/core` — host SDK, blind-host control client, session owners, v2 admission, participation, and collaboration.
- `@tendriller/runtime` — browser kernel, optional voice module, manifest, and assets.
- `@tendriller/engine` — bundled Cloudflare Worker (`dist/engine/worker.mjs` + static `emscripten-module.wasm` + static `sqlite-cas.wasm`), `Tendril` / `Admission` / `AgentHub` Durable Objects (bound as storage revision 17 classes `TendrilS17` / `AdmissionS17` / `AgentHubS17`), D1 migrations, and public Vitest fixture.
- `@tendriller/tools` — self-contained `tendril` and `tendril-preview` executables consuming built public artifacts.

`scripts/check-boundaries.mjs` verifies zero `node:*` imports in `dist/engine/worker.mjs`, clean `chronolog-authority-package/v2` (`dirty: false`) provenance, and strict package boundaries.
