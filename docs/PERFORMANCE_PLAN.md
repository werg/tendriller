# Performance overhaul plan (Tendriller + Chronolog)

Status: historical (written 2026-11-28 and 2026-11-29). Pre-launch, so wire formats, storage layouts and
APIs may change freely. Constraint: every step stays peer-to-peer capable; central
resources (Worker, DO, R2, Cache API) are optional accelerators only.

Page data has since moved onto Chronolog's page log (`docs/design/CUTOVER.md`): each page's
Durable Object hosts a `LogService` at `/_tendril/log/<method>`, and devices sync with `pullAfter`,
content-intrinsic Negentropy and notices over `_tendril/log/signals`. That replaced the sync-v3 link,
the encrypted mailbox, control replay, the inlined control bundle, snapshot bootstrap and the
admission push described below, so the sync, control, snapshot and admission parts of sections 3 to 5
describe code that no longer exists, and their numbers do not apply to the page log. `npm run bench` and `npm run bench:log-service` measure it now.

The measurements below are historical and predate the December 2026 direct
ML-DSA-65/ML-KEM-768 format switch. They do not qualify the current archive graph.
Re-measure signing, verification, full-identity roster growth, lockbox storage
and cold startup with the exact current composition. Earlier findings about a
separate optional wrapping key or a missing-suite fallback describe removed
protocol behavior; the current protocol requires one ML-KEM-768 key and an explicit
`hpke-mlkem768-aes256gcm` lockbox suite.

## 1. Measured baseline (chronolog `pnpm bench`, KV reducer, private log)

| N=400 ops | baseline |
|---|---|
| local submit | 22 ms/op (9 QuickJS contexts, 7 `describe` calls, ~27 KB SHA-256 per op) |
| cold sync to a fresh peer | 4.8 s, 18.7 MB on the wire (~47 KB/op) |
| live op A→B | 90 ms, 90 KB on the wire per op |
| reconnect, nothing new | 7.8 s, 41.6 MB |

CPU profile of the run: 30% QuickJS `evalCode` (modules recompiled per call), ~25%
JSON+hex record codec (`encodeRecord`/`decodeRecord`/`hexToBytes`), 20% GC.

Root causes (file references in chronolog `packages/`):
- Sync pushes the full fact set on every connect and change; there is no reconciliation.
  Knowledge is per-connection, not seeded from hello (`peer-session/src/network.ts`, `network-facts.ts`).
- Derived CAS (one O(N) seen-ops node per op, SQLite page versions) is replicated (`session.ts exportFacts`).
- Wire is canonical JSON with hex bytes, decoded in 5 passes (`authority/src/codec.ts`, `network-wire.ts`).
- Kernel per op: `hashSeenOpsSet` O(N log N) + O(N) CBOR/SHA, `structuredClone` of all topics,
  `buildVisibleOutcomes` O(N), whole-map `computeStateRoot` (`materializer/src/kernel.ts`).
- Fresh QuickJS context and module compile per reduce/query/describe (`quickjs-sandbox.ts`).
- Per-op signed retention receipts, verify-before-dedupe, O(N) `inspectOperation` per envelope.

## 2. Instrumentation

- Chronolog: `perfCount`/`perfTime`/`perfCounters` in `@chronolog/canonical` (process-wide counters:
  sha256 bytes, CBOR, ML-DSA-65, VM contexts and calls, kernel and session timings, wire bytes by message type).
- Chronolog bench: `bench/sync.bench.ts` (`pnpm bench`), JSON results in `bench/results/`.
- Tendriller server: `Server-Timing` on page, asset, API and control paths, plus an opt-in timing log.
- Tendriller browser: `performance.mark`/`measure` across the boot path (`tendril:*`), exposed via
  `window.tendril.perf()` and diagnostics.
- Tendriller e2e bench: local packed host + Playwright measuring cold and warm page load to first data
  render, first-peer convergence, and op round trip, with JSON output for comparison.

## 3. Chronolog changes (protocol v3)

1. Kernel O(1)-per-op: drop the per-op seen-ops CAS node (seen set kept in memory, committed lazily
   at snapshot/checkpoint), copy-on-write topic states, lazy `opOutcome` host call, incremental
   per-topic state root, per-topic describe cache, cheaper snapshots.
2. Session: decode once, dedupe before verify, incremental rematerialize, no per-op retention signing,
   indexed `inspectOperation`.
3. Sync: small hello (no facts), range-fingerprint set reconciliation over fact ids (1 RTT when
   equal), batched binary fact frames of raw signed bytes, live push of new facts only,
   never replicate derived CAS.
4. Wire: binary CBOR messages with raw bytes; no JSON/hex on hot paths.
5. Snapshot bootstrap served over the wire and by the host, followed by suffix-only sync.

## 4. Tendriller changes

Server: isolate TTL caches (subdomain, entitlements, service mode, ICE), 304 before byte reads,
memoized publication manifest and injected HTML, key-aware `Db` invalidation, batched `meta` preload,
incremental control-state replay (no re-verify of stored ops, no full-blob reads), relay per-packet
CPU, lazy cold route modules.

Client: inline configuration, `modulepreload` hints, non-blocking runtime script, parallel
participation refresh, inlined cold-boot control bundle, shorter dial delays, stale-while-revalidate first paint.

## 5. Results so far (2026-11-28)

**Chronolog sync v3** (library benchmark at Chronolog `bffd52c`, `docs/PERFORMANCE.md`):

| N=400 | KV before | KV after | SQL before | SQL after |
|---|---|---|---|---|
| submit ms/op | 22 | ~4 (flat in N) | 26 | ~5 |
| cold sync | 4.8 s, 18.7 MB | 0.6 s, 154 KB | 9.0 s, 27.5 MB | 1.1 s, 154 KB |
| live op | 90 ms, 90 KB | 7–25 ms, 0.5 KB | 254 ms, 113 KB | 17 ms, 0.5 KB |
| reconnect, nothing new | 7.8 s, 41.6 MB | ~20 ms, 4.9 KB | 18.6 s, 60 MB | 29 ms, 4.9 KB |

**Tendriller host** (server cost tests, `server/test/host-cost.public.test.ts`): warm HTML GET and
HTML 304 need 0 SQL rows and 0 R2/Cache API reads (was 6 SQL / 7 rows + 1 cache read); router D1
reads on warm page requests 1 → 0; stored ops are no longer re-verified on sync/replay; sync reads
raw bytes only for rows the caller lacks; dependency-aware `Db` invalidation; TURN credentials reused.

**E2E baseline** (`npm run bench`, `test-results/bench/baseline-d9bb3681*.json`, before chronolog v3):
cold load to data 2.6 s (7.8 s throttled), warm reload 0.54 s, fresh device with 200 notes 6.1 s
(3–4 s CPU after the worker is ready), browser→browser op 44 ms.

**Client boot** (`perf/perf-boot`, paired `npm run bench` medians on a loaded 16-core host, before → after):

| | cold applicationReady | cold dataRendered | warm current data (tendrilReady) | warm first paint | fresh-large dataRendered |
|---|---|---|---|---|---|
| loopback | ~2.7 s → ~1.63 s | ~4.8 s → ~3.6 s | parity (0.85–1.1 s both) | ~0.9 s → ~0.12 s | 9.6 s → 7.2 s |
| throttled | 5.8 s → 2.7 s | 9.1 s → 5.3 s | 1.17 s → 0.90 s | 1.17 s → 0.27 s | not measured |

Changes: page and Worker bundled separately (page has no Worker/QuickJS code), the document preloads
configuration.json and the Worker's whole module graph + WASM, `tendril.js` is deferred, the service
worker saves the release only after `tendril.ready()` and through the HTTP cache, serves a saved release
stale-while-revalidate, and starter pages paint the persisted live-view snapshot before the session opens.
A single flat Worker module was tried and measured ~190 ms slower on warm reloads (compile before the
first reply), so the Worker keeps its chunks. The remaining cold time is admission (`canAuthor`).

**Admission push** (branch `perf/perf-admission`, `npm run bench -- --runs 5`, before/after measured
back to back on a shared loaded machine, load average 7–26): discovery notifications now carry a
per-scope host revision vector (`{"type":"changed","rev":"<nonce>.<control>.<admissions>.<directory>.<mailbox>"}`);
sync, admissions, directory and mailbox replies carry the revision they read at, so a push costs a
request only for the scopes it changed. This measured revision deduplicated independent boot control requests.
The browser boot at that time used the inlined control bundle and the controllers shared a sync-v3 link afterward (both removed with the page log).
Peer discovery no longer waits behind control, snapshot
and mailbox transfers; a not-yet-member attests in parallel with its first control sync; admins read
pending admissions and org groups in parallel; a waiting device's fallback poll is 15 s once pushes arrive.

| | before | after | throttled before | throttled after |
|---|---|---|---|---|
| cold load, canAuthor (median ms) | 4603 | 4271 | 8575 | 7804 |
| fresh 200-note device, dataRendered | 8464 | 7664 | 15287 | 13358 |
| warm reload, dataRendered | 729 | 709 | 4028 | 1719 |
| host requests per cold load | 96 | 86 | 102 | 84 |
| `peers/enrollment` requests, all scenarios | 377 | 141 | 412 | 145 |
| `peers/discovery` requests, all scenarios | 132 | 82 | 134 | 88 |
| `groups` requests, all scenarios | 78 | 30 | 82 | 30 |

**Optimization drive 2 (branch `perf/timeline`, 2026-11-28, loopback, machine load 13–40 on 16 CPUs).**

Instruments added: the `tendril:*` boot/admission timeline (`@tendriller/core/timeline`, `tendril.perf()`,
session-Worker phases replayed onto the page, DevTools Timings track); bench boot-phase tables, the admitting
owner's timeline merged into each cold run, `--cpu-profile` (page + Workers from start), host RPC routes split
by `action` with request bytes, per-scenario failure isolation with checkpointed JSON, load-average recording,
and `npm run bench:compare` (Mann-Whitney U per metric). See `scripts/bench/README.md`.

Findings and fixes:
- Snapshot bootstrap was dead since the Chronolog v3 vendoring: the host rejected every v3 Snapshot Bundle
  (`payload.version !== 2`, 400 on all uploads), so every new device replayed the whole log. The host now
  validates the v3 envelope (blind: version, log id, epoch; public-log signer), the op count travels in
  `X-Tendril-Snapshot-Ops`. Fresh 200-note device: 9–20 s → 3.5–4.8 s once a snapshot exists (admission merge
  11–13 s → ~180 ms, import 100–220 ms).
- A waiting device now fetches the encrypted snapshot during admission and holds back the mailbox download
  until it is adopted (stored envelopes otherwise disable snapshot bootstrap).
- Control sync stopped re-transferring facts both sides hold: bootstrap facts seed the uploaded sets, known CAS
  includes host-held nodes (no ~22-node resend per sync), signatures are verified only for unindexed ops.
  Request bytes per cold load −12% (p < 0.001); cold load unchanged within noise.
- Agents reported `canAuthor` (Chronolog's data-or-control flag) before page keys arrived; the agent program now
  reports data readiness plus `canAuthorControl` and `keyState`. This exposed a real bug: on a page where two
  members could admit it, the agent stays at `keyState: pending-unseal` (lockbox present, unseal fails silently).

Agent `pending-unseal` root cause: (1) at 5c7268ea the server dropped agents' ML-KEM-768 wrap keys (no
`pq_wrap_key` in grants or attestations), so admitters sealed classical boxes; (2) Chronolog's `$keys` reducer
labels a box without `suite` with the epoch's suite, so a classical box in an ML-KEM-768 epoch can never be opened.
The agent program reports `keyDiagnosis` for such a lockbox; `scripts/test/admission-policy.test.mjs` covers it.

Open (owner in parentheses): `$keys` box relabeling and PQ admission on the revendored Chronolog (Chronolog
key-group refactor); agent snapshot 401 and mailbox re-uploads (sync-v3 collapse); the admission hops: pending
attestation in the member notification, admit op pushed to the waiting device (after the sync collapse);
merging 2 genesis ops costs ~250–500 ms (first reducer run, Chronolog); passkey unlock (`docs/PASSKEY_UNLOCK.md`,
needs a `$keys` lockbox kind).

**First visit after a publish, and removal (2026-11-29).** Staging showed 6.0–9.3 s outliers on the first visit
after each publish. The new release's chunks were cold at the edge (0.6–1.0 s each), and session creation waited
on lazy chunk waves (one 1.8 s). The host now warms an accepted publication's pinned assets in the publishing data
center's byte cache (`warmPinnedAssets`; the Cache API is per colo, R2 is global). The starter build makes the
session packages' lazy chunks static imports of `worker.mjs` (`sessionChunks` in the pinned page build, `tools/cli/lib/page-derivation.mjs`). A removal
wipe no longer waits a fixed 250 ms window after the close. It waits for acknowledgements from live sibling
tabs only (each tab announces itself on `tendril-local`), so a tab alone deletes ~50 ms after its close
(removal.wipe had gone 0.8–1.0 s → 1.5–1.8 s with close-before-delete).

## 6. Next steps

1. Done in another form: Chronolog is vendored and pages run on its page log. Re-run `npm run bench` on it
   and compare against the numbers above only as history.
2. Client boot (the measures below predate the page log; check each against a current profile first): flatten the worker module graph (7 dependent import waves, ~650 ms cold), stop the
   page re-downloading worker chunks and QuickJS wasm, preload `configuration.json`, delay the
   service-worker release cache until after boot, serve warm HTML from the offline cache.
3. Admission push is gone with the control plane: a device now joins on the log service's attestation
   (`POST _tendril/log/attest`) and learns of changes from log notices. Glare-free dialing (deterministic invitation tie-break) would allow a
   shorter `passiveDialDelayMs` than 1500 ms; 500 ms made simultaneous dials supersede each other.
4. Kernel: amortize the remaining ~1 ms fresh QuickJS context + module evaluation per reducer call.
