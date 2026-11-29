# Admin checkpoints: default trust and adaptive writing (design)

> **Decisions (product owner, 2026-11-29):**
> - New pages default to `$admission.snapshotTrust: 'administrators'`. `verify` and `none` stay available; paranoid mode ([Paranoid mode](PARANOID_MODE.md)) forces `none`.
> - Only administrators write the checkpoints the host serves to `administrators` pages. The owner's agent is the preferred writer.
> - No new coordination protocol. Writers avoid storms with a randomized backoff that scales with the number of online admins, and they stand down on evidence the host already returns.

Status: design; implementation in stages 2–3 of the paranoid/checkpoint work.

## 1. What exists

| Piece | Where | Today |
| --- | --- | --- |
| App snapshot upload | `session/participation.mjs` `maybeUploadSnapshot` | After each host sync, any device with `canAuthor` exports (`session.exportMaterializedSnapshot()`) once it holds 25 more ops than the host's bundle is known to cover. Calls `exportFacts()` on every sync to count ops. Client cap 15 MB. |
| Host store/serve | `server/src/authority.ts` `handleSnapshot` (`GET`/`POST _tendril/peers/snapshot`) | Reads only the sealed header (`readSnapshotBundleHeader`). POST: principal must write, sealer must be an admitted writer, private bundle under the current epoch, `ops.count` not below the stored one. One R2 object `t/<tid>/snapshots/<hash>`, meta `latest_snapshot`. Compacts covered mailbox envelopes when embedded evidence verifies. GET serves it to readers. Cap 16 MB. |
| Cold boot | `participation.mjs` `hydrateFromSnapshot`, `snapshotPrefetch` | A device that `wantsSnapshotBootstrap()` fetches the bundle beside the genesis bootstrap and adopts it. |
| Control snapshots | `server/src/control-snapshot.ts` | Precedent: reader-sealed control bundle, ≥ 16 ops and ≥ 16 more than the stored one, exact coverage, roots equal the host's blind replay, served inside `?bootstrap=1`, not served once the sealer stops being a reader. |
| Adoption trust | Chronolog `peer-session/src/snapshot.ts` `adopt` | Own or evidence-verified bundle: verified. `administrators` and sealer `can('administrator')` at the bundle's `frontierMaxTimestampMs` (`queryAt`, falling back to current state): trusted, used at once; once the covered ops are held, a background replay audits it and becomes the main kernel (`eventsFrom` 0), and the bundle is stored for reload but never sealed into the local cache before that. Otherwise provisional with background replay. `none`: never adopted. |
| Change push | `server/src/discovery.ts` `notifyDiscoveryWatchers(t, scope)` | Bumps the scope counter and sends `{type:'changed', rev}`; clients re-sync the stale scopes. |
| Sync reply meta | `server/src/sync-store.ts` `scopeMeta` | Flat CBOR fields on every `sync/control` and `sync/mailbox` reply (`stateRoot`, `controlRevision`, `mailboxRevision`, …). |
| Timing | Chronolog `perfCounters()` | Process-wide `kernel.materialize` / `kernel.materialize.ms` (per pass, not per op). |

## 2. Trust default

`createPageGenesis` / `openPageGenesis` (`session/admission.mjs`) write `snapshotTrust: 'administrators'` into the genesis `$admission` state unless the caller passes another mode or `paranoid: true` (then `none`). `snapshotTrustOf` keeps reading `verify` for an absent field (pages created before the change keep their behaviour; no migration). The CLI default `--snapshot-trust` follows.

Chronolog semantics (confirmed in `snapshot.ts`):
- admin at the bundle frontier (by the replica's own `$admission` replay): trusted, used without waiting for a replay; `status.snapshot === 'trusted'` until the background replay of the covered ops (run once they are held) settles it;
- any other sealer: provisional, background replay (verify);
- a device's own bundle: verified.

**Removed admins.** `#wasAdministrator` asks `can('administrator')` *at the frontier time*. A bundle sealed while the sealer was an admin stays trusted after removal, and a removed admin can seal a bundle whose header claims an old frontier (a cold device holds none of the covered ops to contradict it). Mitigations here: the host serves an app bundle only while its sealer is still an administrator (same rule as `bootstrapControlSnapshot`), and removal of the sealer drops the stored bundle. **Chronolog request (C1):** trust only when the sealer was an admin at the frontier *and* is not in `$admission.admission.removed` / still an admin in the replica's current control state. The host check covers honest hosts until then.

## 3. Host acceptance (`POST peers/snapshot`)

The host reads the page's mode from its blind replica: `trust = $admission.snapshotTrust` (`state.control.topics.$admission`), `paranoid = admissionPolicy(state).mode === 'paranoid'`.

1. `paranoid` or `trust === 'none'`: `403 snapshots_disabled`. GET answers 204. Control snapshots likewise (§7).
2. `trust === 'administrators'`: the sealer must be `isAdministrator(state, sealer)` and not blocked (`403 forbidden`, "Snapshot sealer is not an administrator"). `trust === 'verify'`: today's writer rule.
3. Header checks as today (scope `state`, log id, sealing matches privacy, epoch not ahead; older epoch answers `stale_epoch`).
4. **Coverage:** every covered envelope (`header.envelopes.ids`, private) or op (`header.ops.ids`, public) is one the host stores (`mailbox_envelopes.digest` / `mailbox_ops.op_id`). Otherwise `{stored:false, reason:'coverage'}`.
5. **Strictly newer:** same epoch needs `opCount ≥ prev.opCount + 16` (`APP_SNAPSHOT_STEP`); a later epoch is always newer. Otherwise `{stored:false, reason:'stale', currentOps}`.
6. **Rate:** at most one accepted bundle per page per 5 min (`APP_SNAPSHOT_MIN_INTERVAL_MS`), unless backstop: `opCount − prev.opCount ≥ 2000`, a later epoch, or no stored bundle. Otherwise `{stored:false, reason:'rate', retryAfterMs}`.
7. On store: write R2 + meta (adds `admin: boolean`), then `notifyDiscoveryWatchers(t, 'm')` — the existing push that makes every watcher run a mailbox round and read the new meta (§4). This is the suppression signal.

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

The boot path already returns the bundle itself; its header gives the same numbers. `contract/peers.mjs` `uploadSnapshot` passes the JSON answer through unchanged (`reason`, `currentOps`, `retryAfterMs`).

## 5. The writer (`session/participation.mjs`)

Replaces `maybeUploadSnapshot`. It runs only where participation runs: the native agent (`tendril agent run`, `session/native-rtc.mjs`) and the browser's single network-owner Worker (`session/browser.mjs`; follower tabs never own the network), so there is one writer per device.

**Eligibility.** `trust === 'administrators'`: this device is an administrator. `verify`: it can author (today's rule). `none`/paranoid: never. Never while `status.snapshot === 'provisional'`, while `status.stuck` or a materialization is unsettled, before `status.extensions.history === 'current'`, or while a cold snapshot check is pending (`!snapshotChecked`).

**When it evaluates.** After each completed host sync (writes, pushes and reconnects cause those) — the only hook today. An idle page runs no sync and therefore no evaluation, so it stays zero-request. The backoff timer (below) is the only timer, and it exists only while a write is pending.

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
- Backstop (ignores V): `U_ops ≥ 2000`, `U_bytes ≥ 8 MB`, or `U_ms ≥ 2000` (already phone-scaled), or the host serves none (`H_ops = -1`) and `U_ops ≥ 16`.
- Skip with a diagnostic (`participation:checkpoint-skipped`, reason `too_large`) above 15 MB; and when this writer's daily budget (64 MB uploaded per page per UTC day, kept in memory; the agent is long-lived) would be exceeded.

**Randomized backoff (storm avoidance).** When the rule fires, the writer records `H₀ = H_ops` and waits `d`:
- `n` = online administrators counting itself: distinct `lastDirectory` peers with `session.isAdministrator(identity)` + 1;
- agent: `d ~ U[0, W)`; desktop browser: `d ~ U[0, W·n)`; phone (`navigator.userAgentData?.mobile`, else a mobile UA): `d ~ W + U[0, W·n)`;
- `W = max(10 s, 4·L̂)`, `L̂ = E_ms + D_bytes/bw_up + 1 s` (the time from a rival's decision until its bundle is visible).

During the wait any reply meta with `snapshotOps > H₀` (a sync triggered by the `changed` push of §3.7, or any other round) cancels the write and resets the counters. When the timer fires the writer runs one host sync (joins a running round) and re-checks `snapshotOps`, then exports, then uploads. A `stored:false` answer of any reason moves the writer's mark to the host's `currentOps` (or its own count) and it does not retry; a network failure moves it too.

**Duplicate math.** Let a writer's chosen time be `T_i` and the first be `T₁`. A rival duplicates only if it starts uploading before the first bundle's evidence reaches it: `T_i ∈ [T₁, T₁ + L)`. With `n` browser admins each uniform on `[0, Wn)`, the expected number of duplicates is at most `(n − 1)·L/(Wn) < L/W`. With the agent present it is usually first (`U[0,W)` vs `U[0,Wn)`) and the same bound holds. Since `W ≥ 4L̂`, the bound is ≤ 0.25 per trigger in the worst case; for a small page (`L ≈ 1 s`, `W = 10 s`) it is ~0.1. The pre-upload sync shrinks `L` to the in-flight upload time. The host rejects a duplicate cheaply (`stale`/`rate`), and the daily budget bounds the wasted bytes.

**Rotation and removal.** A rotation makes the stored bundle a previous epoch: the host still serves it (members hold historical keys) but any later-epoch bundle is newer and bypasses the rate limit, so the next eligible writer replaces it promptly. Removing the sealer stops the host serving it (`snapshotOps = -1` in meta), which trips the backstop for the remaining admins.

## 6. Defaults

| Constant | Value | Where |
| --- | --- | --- |
| `APP_SNAPSHOT_STEP` | 16 ops | host + writer floor |
| `APP_SNAPSHOT_MIN_INTERVAL_MS` | 300 000 | host rate, per-writer floor |
| backstop | 2000 ops / 8 MB / 2 s phone replay | host (ops only) + writer |
| `α`, `bw_down`, `bw_up` | 2, 2 MB/s, 0.5 MB/s | writer |
| `W` | max(10 s, 4·L̂) | writer |
| `k_device`, default `m̄`, default `b̄` | 3, 2 ms/op, 1 KiB | writer |
| upload cap / daily budget | 15 MB / 64 MB per page | writer (host cap 16 MB) |
| cold-visit buckets → V | 0 / 1–3 / 4–20 / > 20 → 0 / 2 / 10 / 30 | host / writer |

## 7. Paranoid and `none`

No app or control bundle is written (writer ineligible; control uploads skip), stored (403) or served (GET 204, bootstrap omits `control.snapshot`), and no mailbox envelope is compacted, because every device must be able to replay the full history. Chronolog itself refuses foreign bundles under `none`.

## 8. Threat model

- **Compromised admin key:** can hand cold devices a forged state on `administrators` pages until an audit catches it. An admin can already admit/remove members and rewrite reducers, so the boundary barely moves. Paranoid or `verify` pages keep full verification.
- **Removed admin:** host stops serving its bundle (§3); a malicious host could still serve one, which C1 closes.
- **Malicious host:** can withhold or serve stale bundles (availability only; the device verifies the seal and decides trust from its own control replay); can lie about `snapshotOps` / `coldVisits` to make writers over- or under-write (bounded by the per-writer floor and budget).
- **Non-admin writer on an `administrators` page:** refused by the host; a peer-pushed bundle from it is provisional in Chronolog anyway.
- **Audits:** admin devices and the agent run `session.auditSnapshot()` at low priority when idle (agent: after 60 s without writes; browser: only when not on battery or charging, via `navigator.getBattery()` when present). A disproved bundle becomes a `SnapshotRejection` (`SNAPSHOT_REJECTED` diagnostic) and is never adopted again.

## 9. Tests and measurement

Unit (host, `server/test`): admin-only acceptance on `administrators`; writer path on `verify`; 403 under `none`/paranoid; coverage; step; rate limit and each backstop; sealer removed → GET 204 and `snapshotOps = -1`; cold-visit buckets and the per-hour write cap; meta fields in both sync scopes; `changed` push on store.

Unit (writer, `session/test`): rule inputs (floor, benefit/cost, backstops, cap, budget); eligibility guards; backoff ranges per device kind; suppression on `snapshotOps > H₀`; no retry after `stale`/`rate`/`coverage`.

**Storm test** (`session/test/checkpoint-storm.test.mjs`, simulated clock, in-process host handler): 3 admin browsers (one phone) + the agent, bursts of 50 ops every 30 s and 1 op/s background for 1 simulated hour, host propagation latency 1 s. Report intents (rule fired), uploads, accepted, rejected. Assert: accepted ≤ 1 per trigger window and ≤ 12/hour; uploads − accepted ≤ 0.25 × triggers + 1; no writer uploads twice inside 5 min; with the agent online, ≥ 80 % of accepted checkpoints are the agent's.

**Large page** (the perf session's gate scenario: 5k ops, 5 MB state, 100 members; run through `scripts/bench`, which that session owns): cold first data, time to `current`, background bytes for `administrators` vs `verify` vs `none`; checkpoints and bytes written per hour at 1 op/s and under bursts. Until that scenario lands, the storm test logs bundle bytes per hour from a synthetic 5 MB state.
