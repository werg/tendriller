# Admin checkpoints: default trust and adaptive writing (design)

> **Decisions (product owner, 2026-11-29):**
> - New pages default to `$admission.snapshotTrust: 'administrators'`. `verify` and `none` stay available; paranoid mode ([Paranoid mode](PARANOID_MODE.md)) forces `none`.
> - Only administrators write the checkpoints the host serves to `administrators` pages. The owner's agent is the preferred writer.
> - No new coordination protocol. Writers avoid storms with a randomized backoff that scales with the number of online admins, and they stand down on evidence the host already returns.

Status: implemented. Snapshot bundles use Chronolog v6 and commit topic state together with partitioned execution-state roots.

## 1. What exists

| Piece | Where | Today |
| --- | --- | --- |
| App snapshot upload | `session/checkpoint-writer.mjs`, called by `session/participation.mjs` | After host sync, eligible writers compare replay cost with export/upload cost, wait a randomized backoff, and stand down on a newer host frontier. The writer samples envelope bytes once and reads fact counts without exporting the whole history on each sync. Client cap 31 MiB. |
| Host store/serve | `server/src/app-snapshot.ts` `handleSnapshot` (`GET`/`POST _tendril/peers/snapshot`) | Reads only the sealed header. Trust mode controls sealer eligibility; exact host-held coverage, the current private epoch, minimum progress and rate limits govern replacement. One R2 object `t/<tid>/snapshots/<hash>`, meta `latest_snapshot`. Compaction requires exact verified state evidence; public/control-only evidence cannot compact private envelopes. Cap 32 MiB. |
| Cold boot | `participation.mjs` `hydrateFromSnapshot`, `snapshotPrefetch` | A device that `wantsSnapshotBootstrap()` fetches the bundle beside the genesis bootstrap and adopts it. |
| Control snapshots | `server/src/control-snapshot.ts` | Precedent: reader-sealed control bundle, ≥ 16 ops and ≥ 16 more than the stored one, exact coverage, roots equal the host's blind replay, served inside `?bootstrap=1`, not served once the sealer stops being a reader. |
| Adoption trust | Chronolog `peer-session/src/snapshot.ts` `adopt` | Own or evidence-verified bundle: verified. `administrators` and a sealer authorized at the frontier and still an administrator in the replica's own current control state: trusted and readable immediately. Once covered facts are held, background replay audits the state and becomes the main kernel (`eventsFrom: 0`). Reload retains the original bundle; it cannot become an own sealed cache before audit. Otherwise provisional with background replay. `none`: never adopted. |
| Change push | `server/src/discovery.ts` `notifyDiscoveryWatchers(t, scope)` | Bumps the scope counter and sends `{type:'changed', rev}`; clients re-sync the stale scopes. |
| Sync reply meta | `server/src/sync-store.ts` `scopeMeta` | Flat CBOR fields on every `sync/control` and `sync/mailbox` reply (`stateRoot`, `controlRevision`, `mailboxRevision`, …). |
| Timing | Chronolog `perfCounters()` | Process-wide `kernel.materialize` / `kernel.materialize.ms` (per pass, not per op). |

Control bootstrap carries reducer and data dependencies plus the public execution
descriptor for the served snapshot. The host retains that snapshot's execution
graph across later control changes and restarts, but does not include every trie
node in each bootstrap response. Ordinary bounded sync rounds request only the
missing paths needed for the next transition. This delivery rule does not change
the snapshot's trust policy or turn an unaudited administrator seal into local
verification.

## 2. Trust default

`createPageGenesis` / `openPageGenesis` (`session/admission.mjs`) write `snapshotTrust: 'administrators'` into the genesis `$admission` state unless the caller passes another mode or `paranoid: true` (then `none`). `snapshotTrustOf` keeps reading `verify` for an absent field (pages created before the change keep their behaviour; no migration). The CLI default `--snapshot-trust` follows.

Chronolog semantics (confirmed in `snapshot.ts`):
- admin at the bundle frontier and still an administrator in the replica's own known current `$admission` state: trusted without waiting for replay; `status.snapshot === 'trusted'` until the background audit of held covered facts settles it;
- any other sealer: provisional, background replay (verify);
- a device's own bundle: verified.

**Removed admins (C1 implemented).** A foreign administrator bundle requires both frontier authorization and current authorization from the replica's own control state. `stillAdministrator` rejects removed members; later control changes revalidate a trusted base. The host independently stops serving the app bundle when its sealer loses the required role. These checks use the verified control facts available to the device; a host withholding a revocation cannot make the device know a fact it has not received.

**Conditional trust survives reload.** A retained administrator bundle keeps its original signature and trust status. Saving it locally or later receiving the covered operations does not make it an independently verified local snapshot. The session refuses app/control snapshot export until a replay audit confirms that base; newer operations can still fold over its complete state while it remains conditionally trusted.

## 3. Host acceptance (`POST peers/snapshot`)

The host reads the page's mode from its blind replica: `trust = $admission.snapshotTrust` (`state.control.topics.$admission`), `paranoid = admissionPolicy(state).mode === 'paranoid'` (see Paranoid mode for the name).

1. `paranoid` or `trust === 'none'`: `403 snapshots_disabled`. GET answers 204. Control snapshots likewise (§7).
2. `trust === 'administrators'`: the sealer must be `isAdministrator(state, sealer)` and not blocked (`403 forbidden`, "Snapshot sealer is not an administrator"). `trust === 'verify'`: today's writer rule.
3. Header checks as today (scope `state`, log id, sealing matches privacy, epoch not ahead; older epoch answers `stale_epoch`).
4. **Coverage:** every covered operation (`header.ops.ids`, on both private and public pages) must appear in the host's control/mailbox rows or its exact receipts from the last stored bundle. Every covered private envelope must map to one of those covered operations. The receipts are replaced with the new bundle's checked coverage and survive mailbox eviction or verified compaction; their size stays bounded by that bundle. An unknown op, unknown envelope or mismatched association returns `{stored:false, reason:'coverage'}`.
5. **Strictly newer:** same epoch needs `opCount ≥ prev.opCount + 16` (`APP_SNAPSHOT_STEP`); a later epoch is always newer. Otherwise `{stored:false, reason:'stale', currentOps}`.
6. **Rate:** at most one accepted bundle per page per 5 min (`APP_SNAPSHOT_MIN_INTERVAL_MS`), unless backstop: `opCount − prev.opCount ≥ 2000`, a later epoch, or no stored bundle. Otherwise `{stored:false, reason:'rate', retryAfterMs}`.
7. On store: write R2 + meta (adds `admin: boolean`) without a discovery push or mailbox revision change. Existing peers already hold the covered facts; cold devices fetch the bundle at boot. Writers observe the new frontier in the next ordinary sync reply (§4). Verified compaction keeps exact operation/envelope identities as tombstones so replicas never reoffer discarded bytes.

GET and the boot prefetch serve the stored bundle only while rule 1 is off and, on `administrators` pages, the sealer is still an administrator; otherwise 204 (meta kept, so a re-admitted sealer's bundle returns). All rejections are cheap JSON; the host parses the header before hashing.

**Cold-visit counter.** `applicationMetadata({ includeControl: true })` (the `?bootstrap=1` read only never-opened devices make) increments a rolling per-hour counter in DO meta `cold_visits: { hour, counts: number[24] }`. No identifiers. Writes stop for the hour once that hour's count exceeds 20, so a busy public page costs at most 21 writes/hour. Reported as a bucket: `0` (none in 24 h), `1` (1–3), `2` (4–20), `3` (> 20).

## 4. Fields in existing replies (no new protocol)

`scopeMeta` (every sync-v3 reply, both scopes) gains flat fields:

| Field | Value |
| --- | --- |
| `snapshotOps` | `ops.count` of the stored app bundle, `-1` when none is served |
| `snapshotEpoch` | its epoch (`-1` none) |
| `snapshotAt` | its `uploadedAt` ms (`0` none) |
| `coldVisits` | bucket 0–3 |
| `mailboxBytes`, `mailboxMaxBytes` | live private mailbox usage and cap, on mailbox replies |
| `mailboxItems`, `mailboxMaxItems`, `mailboxTrimmed` | live item usage, cap and quota-evicted envelope count |

The host reads the bounded upload body before entering its authority mutation queue, then checks current permissions, trust, epoch and previous frontier. The queue remains held through storage and publication, and authenticated access is rechecked before committing. A slow body cannot preserve an earlier permission or trust policy, and concurrent writes cannot replace a newer frontier using stale checks.

The boot path already returns the bundle itself; its header gives the same numbers. `contract/peers.mjs` `uploadSnapshot` passes the JSON answer through unchanged (`reason`, `currentOps`, `retryAfterMs`).

## 5. The writer (`session/participation.mjs`)

Replaces `maybeUploadSnapshot`. It runs only where participation runs: the native agent (`tendril agent run`, `session/native-rtc.mjs`) and every browser tab's Worker (`session/browser.mjs`; every tab networks for itself, [multi-tab](../MULTI_TAB.md)). Several tabs of one device may each write a checkpoint; the host keeps the newest and an equal one is a no-op.

**Eligibility.** `trust === 'administrators'`: this device is an administrator. `verify`: it can author (today's rule). `none`/paranoid: never. Never while either `status.snapshot` or `status.controlSnapshot` is `provisional` or `trusted`, while `status.stuck` or a materialization is unsettled, before `status.extensions.history === 'current'`, or while a cold snapshot check is pending (`!snapshotChecked`).

**When it evaluates.** After each successfully completed ordinary host sync (writes, pushes and reconnects cause those), provided that the same participation run still owns the network. The shared session scheduler owns control, admissions, mailbox, directory and checkpoint timing; the writer schedules its delays through that scheduler and starts no sync itself. A backoff that expires within the one-second activity tail exports and uploads then; a later expiry marks the work `deferred`, waiting for the next completed ordinary sync. A quiet page starts no delayed upload. Concurrent evaluations share the current envelope sample; they recheck closure, eligibility and the host frontier before scheduling one tracked backoff timer.

**Pending work.** `participation.pendingWork`, the local owner extension `session.extensions.call('participation.pendingWork', [])`, and the browser's bounded `tendril.transport.pendingWork()` read expose checkpoint evaluation, scheduled backoff, deferred work, in-flight writing and control-snapshot upload. The browser reads the owner explicitly installed with `tendril.transport.install(session)`; the application backend does not expose owner extensions. Their `network` flag includes evaluation, a still-scheduled checkpoint backoff, active writing, control upload, and scheduled or running control, admissions, mailbox and directory work, including retries whose backoff has not expired. A due checkpoint with `deferred: true` has no timer and waits for new activity; it stays visible but does not itself make `network` true. Scheduled/running audits are reported separately: they replay held local facts and do not initiate synchronization or another checkpoint. Reading these diagnostics has no network or scheduling effect. Qualification waits for pending network work and the existing two-second quiet interval within its unchanged 30-second settlement bound, then measures the same strict 15-second idle window. It retains work transitions and all settled requests as evidence; it does not add a fixed sleep or excuse requests inside the measured window. Pending network work at that bound fails qualification, including a backoff that remains scheduled beyond that bound. Once only deferred work remains, the ordinary quiet interval can settle. Closing a writer cancels its timers and prevents a still-running sample, export or coverage inspection from starting a later upload. A failed coverage check or an unavailable export leaves the operation mark unchanged so the next successful sync can offer a corrected bundle of the same held facts.

**Signals.**

| Input | Measured how | Cost |
| --- | --- | --- |
| `H_ops` | `snapshotOps` from the last sync meta (`-1` → 0) | free |
| `U_ops` | `held − H_ops`, `held` = `session.factIds('private').size` (private log: envelopes) or `factIds('public').size` (public log); no `exportFacts()` per sync | O(1) |
| `U_bytes` | `U_ops × b̄`, `b̄` = mean envelope bytes, sampled from `exportFacts()` only when the floor below passes (default 1 KiB until sampled) | rare |
| `U_ms` | `U_ops × m̄ × k_device`; `m̄` = EWMA of Δ`kernel.materialize.ms` / Δ`held` between evaluations (`perfCounters()`), default 2 ms/op; `k_device = 3` (a phone may be the cold visitor) | free |
| `D_bytes` | size of this writer's last exported bundle (first time: `U_bytes + held × b̄ / 4`). Full bundles: the host stores whole bundles, not CAS pages | free |
| `E_ms` | last measured export duration, scaled by `D_bytes / last D_bytes` | free |
| `V` | `coldVisits` bucket → expected visits per 24 h: 0, 2, 10, 30 | free |

Upload cost "changed pages only" needs **Chronolog request (C2):** `session.snapshotDelta(sinceStateRoot) → { pages, bytes }` (CAS page diff between two state roots) and a CAS-backed bundle (header + root, pages uploaded through `/_tendril/cas`). Until then `D_bytes` is the full bundle size, which over-counts cost and so only makes the writer lazier.

**Rule.**
- Floor: `U_ops ≥ 16`, this writer's last accepted or attempted upload ≥ 5 min ago, and the host's checkpoint ≥ 5 min old (first seen locally, or its `snapshotAt`) unless `U_ops ≥ 2000`: the host's own rate rule, mirrored so a rival never uploads into a certain `rate` refusal.
- Write when `benefit ≥ α · cost`, with `benefit = (U_ms + U_bytes / bw_down) · max(1, V_expected)`, `cost = E_ms + D_bytes / bw_up`, `α = 2`, `bw_down = 2 MB/s`, `bw_up = 0.5 MB/s`.
- Mailbox backstop: live private envelope bytes reach 50% of the host cap. This overrides the client's recent-host-checkpoint wait, while keeping operation, client interval and upload-size floors; the host still enforces its acceptance policy.
- Backstop (ignores V): `U_ops ≥ 2000`, `U_bytes ≥ 8 MB`, or `U_ms ≥ 2000` (already phone-scaled), or the host serves none (`H_ops = -1`) and `U_ops ≥ 16`.
- Skip with a diagnostic (`participation:checkpoint-skipped`, reason `too_large`) above 15 MB; and when this writer's daily budget (64 MB uploaded per page per UTC day, kept in memory; the agent is long-lived) would be exceeded.

**Randomized backoff (storm avoidance).** When the rule fires, the writer records `H₀ = H_ops` and waits `d`:
- `n` = online administrators counting itself: distinct `lastDirectory` peers with `session.isAdministrator(identity)` + 1;
- agent: `d ~ U[0, W)`; desktop browser: `d ~ U[0, W·n)`; phone (`navigator.userAgentData?.mobile`, else a mobile UA): `d ~ W + U[0, W·n)`;
- `W = max(10 s, 4·L̂)`, `L̂ = E_ms + D_bytes/bw_up + 1 s` (the time from a rival's decision until its bundle is visible).

During the wait any ordinary reply meta with `snapshotOps > H₀` cancels the write and resets the counters. Timer expiry inside the activity tail may export and upload immediately; later expiry only marks it due. The next successfully completed ordinary sync rechecks the frontier and eligibility before exporting deferred work. A failed round leaves it deferred. The writer never sends a preflight sync. A `stored:false` answer or upload failure advances the attempted mark, so it does not retry; an unavailable export leaves the mark unchanged.

**Duplicate math.** Let a writer's chosen time be `T_i` and the first be `T₁`. A rival duplicates only if it starts uploading before the first bundle's evidence reaches it: `T_i ∈ [T₁, T₁ + L)`. With `n` browser admins each uniform on `[0, Wn)`, the expected number of duplicates is at most `(n − 1)·L/(Wn) < L/W`. With the agent present it is usually first (`U[0,W)` vs `U[0,Wn)`) and the same bound holds. Since `W ≥ 4L̂`, the bound is ≤ 0.25 per trigger in the worst case; for a small page (`L ≈ 1 s`, `W = 10 s`) it is ~0.1. During ongoing activity, ordinary sync replies deliver the rival's frontier; no checkpoint-specific sync is added. The host rejects a duplicate cheaply (`stale`/`rate`), and the daily budget bounds the wasted bytes.

**Rotation and removal.** A rotation makes the stored bundle a previous epoch: the host still serves it (members hold historical keys) but any later-epoch bundle is newer and bypasses the rate limit, so the next eligible writer replaces it promptly. Removing the sealer stops the host serving it (`snapshotOps = -1` in meta), which trips the backstop for the remaining admins.

## 6. Defaults

| Constant | Value | Where |
| --- | --- | --- |
| `APP_SNAPSHOT_STEP` | 16 ops | host + writer floor |
| `APP_SNAPSHOT_MIN_INTERVAL_MS` | 300 000 | host rate, per-writer floor |
| backstop | 2000 ops / 8 MB / 2 s phone replay | host (ops only) + writer |
| `α`, `bw_down`, `bw_up` | 2, 2 MB/s, 0.5 MB/s | writer |
| `W` | max(10 s, 4·L̂) | writer |
| activity tail / mailbox fill | 1 s / 50% | writer |
| `k_device`, default `m̄`, default `b̄` | 3, 2 ms/op, 1 KiB | writer |
| upload cap / daily budget | 15 MB / 64 MB per page | writer (host cap 16 MB) |
| cold-visit buckets → V | 0 / 1–3 / 4–20 / > 20 → 0 / 2 / 10 / 30 | host / writer |

## 7. Paranoid and `none`

No app or control bundle is written (writer ineligible; control uploads skip), stored (403) or served (GET 204, bootstrap omits `control.snapshot`), and no mailbox envelope is compacted, because every device must be able to replay the full history. Chronolog itself refuses foreign bundles under `none`.

## 8. Threat model

- **Compromised admin key:** can hand cold devices a forged state on `administrators` pages until an audit catches it. An admin can already admit/remove members and rewrite reducers, so the boundary barely moves. Paranoid or `verify` pages keep full verification.
- **Removed admin:** host stops serving its bundle (§3); replicas also reject trust when their own current control state removes the sealer (C1).
- **Malicious host:** can withhold or serve stale bundles (availability only; the device verifies the seal and decides trust from its own control replay); can lie about `snapshotOps` / `coldVisits` to make writers over- or under-write (bounded by the per-writer floor and budget).
- **Non-admin writer on an `administrators` page:** refused by the host; a peer-pushed bundle from it is provisional in Chronolog anyway.
- **Audits:** a writer whose application or control snapshot is still conditionally trusted waits for its own replay audit before exporting another snapshot. An incomplete audit remains eligible for a later attempt after synchronization; a null export does not advance the writer’s uploaded frontier. Admin devices and the agent run `session.auditSnapshot()` at low priority when idle (agent: after 60 s without writes; browser: only when not on battery or charging, via `navigator.getBattery()` when present). A disproved bundle becomes a `SnapshotRejection` (`SNAPSHOT_REJECTED` diagnostic) and is never adopted again.

## 9. Tests and measurement

Unit (host, `server/test`): admin-only acceptance on `administrators`; writer path on `verify`; 403 under `none`/paranoid; unknown operation and mismatched envelope coverage, including after mailbox eviction; slow-body policy changes; step; rate limit and each backstop; sealer removed → GET 204 and `snapshotOps = -1`; cold-visit buckets and the per-hour write cap; meta fields in both sync scopes; unchanged discovery revision on snapshot store; quota tombstones preserve exact signed targets through revocation.

Unit (writer, `session/test`): rule inputs (floor, benefit/cost, backstops, cap, budget); eligibility guards; backoff ranges per device kind; suppression on `snapshotOps > H₀`; no retry after `stale`/`rate`/`coverage`.

**Storm test** (`scripts/test/checkpoint-storm.test.mjs`, simulated clock, in-process host handler): 3 admin browsers (one phone) + the agent, bursts of 50 ops every 30 s and 1 op/s background for 1 simulated hour, host propagation latency 1 s. Report intents (rule fired), uploads, accepted, rejected. Assert: accepted ≤ 13 over the simulated hour, including the initial checkpoint; uploads − accepted ≤ 0.25 × triggers + 1; no writer uploads twice inside 5 min; with the agent online, ≥ 60 % of accepted checkpoints are the agent's.

**Large page** (the perf session's gate scenario: 5k ops, 5 MB state, 100 members; run through `scripts/bench`, which that session owns): cold first data, time to `current`, background bytes for `administrators` vs `verify` vs `none`; checkpoints and bytes written per hour at 1 op/s and under bursts. Until that scenario lands, the storm test logs bundle bytes per hour from a synthetic 5 MB state.
