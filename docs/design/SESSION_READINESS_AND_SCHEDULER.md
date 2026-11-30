# Session readiness, one sync scheduler, explicit coverage (design)

Status: design, for review. Implementation follows in four separate steps (below), each with the
full `npm run check`, chaos seeds 31 and 7, and the cold-agent bench.

## Why

The bugs of 2026-11-29 share causes, not code:

| Bug | Cause |
|---|---|
| New device admitted during its control-bundle replay waited ~16 s, no data (staging) | Admission and participation re-judged access on `onChange` only; the replay's end is a status notice. A third re-check was added by hand. |
| Agent-only first visit did 4x the control decode/verify work | The fix added its own poll and its own control/mailbox round beside the admission controller's. |
| A never-admitted tab would poll every 5 s forever | Each module schedules itself; nobody owns cost. |
| Large page: admissions stall after removals (owner waits 22-171 s) | Admission's control sync queues behind participation's long mailbox reconcile on the shared link. |
| A new device shows no pre-snapshot history (chaos seed 7) | A fast path (trusted snapshot) has no after-the-fact check, so a wrong state stays until reload. |
| CI-only test failure | The test's precondition depended on timing. |

Three structural causes: (1) "can this device read/author, and is its state current?" is derived
separately in admission, participation, host-sync, the checkpoint writer and the views; (2) six
independent timers and loops decide when the host is contacted; (3) host-sync's snapshot coverage
is implicit in five interacting fields. Plus (4) fast paths without verification and (5) a harness
that differs from production.

## 1. One readiness state per session (`session/readiness.mjs`)

A pure derivation from Chronolog's `session.status` and `session.revision` (incl. `revision.basis`,
Chronolog 37fb4b0), never from host-side facts:

```js
readiness = {
  access: 'none' | 'awaiting' | 'reader' | 'writer' | 'administrator' | 'removed',
  control: 'own' | 'provisional' | 'trusted',   // status.controlSnapshot (absent: own)
  state:   'own' | 'provisional' | 'trusted',   // status.snapshot
  history: 'current' | 'catching-up',           // status.extensions.history
  keys:    status.keyState,
  settled: control !== 'provisional' && state !== 'provisional' && history === 'current',
}
```

- `createReadiness(session)` subscribes to **both** `onChange` and `onStatus` once, recomputes, and
  notifies subscribers only when a field changed (`subscribe(listener, { fields })`).
- Every consumer reads it instead of calling `session.isReader(...)`/`status.*` itself:
  admission (`awaiting` → `admitted`), participation (directory/links/first reader round),
  host-sync (mailbox scope only for readers, coverage backfill), the checkpoint writer
  (`eligible()` = `settled && access >= writer`, plus #2's invariant), views (`settled` for
  revisable reads).
- Transition edges are named events (`became-reader`, `control-settled`, `state-settled`,
  `removed`) so "do X once when Y" is one subscription, not a hand-rolled `wasReader`.

## 2. Fast paths verify themselves afterwards

Each fast path records what it skipped and checks it cheaply once the skipped work is possible:

| Fast path | Cheap check | On mismatch |
|---|---|---|
| Trusted application snapshot | When its covered envelopes are all held: the folded op count and the state root of the covered prefix equal the bundle header's (counts and digests, no full scan) | Reject the bundle (`snapshotRejections`), rematerialize from held facts, report the sealer |
| Provisional/trusted control bundle | Existing background replay; readiness flips `control` and fires `control-settled` | Existing rejection, now one event for every consumer |
| Checkpoint export | Header coverage = exactly the folded envelope ids (no held-but-unfolded or undecryptable ids) | Do not upload |
| Prestart (Worker before admission) | Readiness `awaiting` → `reader` edge drives the first reader round | n/a (ordering only) |

Checks run only after the fast path was taken; a page that never took one pays nothing. The
snapshot-content part depends on the Chronolog fix for the trusted-adoption bug.

## 3. One sync scheduler per session (`session/sync-scheduler.mjs`)

Modules never set timers to contact the host. They call `scheduler.dirty(scope, { reason, urgency })`
with scope ∈ `control | mailbox | admissions | directory | checkpoint`:

- **Push first.** Discovery `changed`/`admitted` frames, local authoring and readiness edges mark
  scopes dirty. A round starts at once for `urgent` (admission, first reader round, removal
  confirmation), after a short coalescing window (250 ms) otherwise.
- **One round at a time, coalesced.** A round takes every dirty scope; marks arriving mid-round
  join the next round (one follow-up, never a queue). Control never waits behind a long mailbox
  reconcile: control and admissions run first and finish the round's critical part; mailbox and
  backfill continue as the round's tail while a new control round may start.
- **One backoff policy.** Failures back off per scope (1 s doubling to 60 s, `Retry-After`
  first); success resets it.
- **Bounded fallbacks replace polls.** While `access === 'awaiting'`: control+admissions every
  1→5 s for 2 min, then 60 s (today's admission-wake policy, now owned here). Removal
  confirmation: the existing 250 ms→4 s schedule. Discovery heartbeat: only while a fallback is
  armed or the socket is the only liveness source.
- **Visibility.** Hidden: fallbacks pause; push still marks dirty; becoming visible runs one round.
- **Idle invariant.** No dirty scope, `settled`, socket healthy: no timers, no requests
  (IDLE_SOAK and the discovery-watch zero-timer test keep holding).
- **Cost accounting.** `scheduler.stats()` counts rounds and requests per scope and reason; the
  bench gate can budget them like the perf counters.

The admission controller, participation, the checkpoint writer and the metadata index become
scope owners: they react to round results and readiness edges and call `dirty`. Their own timers
(`schedule`, `scheduleAdmissionPoll`, `scheduleRemovalConfirmation`, `indexTimer`, writer delay
timers except the jittered checkpoint delay, which becomes a `dirty('checkpoint', { at })`) go away.

## 4. Host-sync coverage as a state machine

One coverage per sync scope (`mailbox`: a private snapshot's envelopes; `control`: a public
snapshot's operations), both the same pure reducer (`coverageTransition`) and object
(`createCoverage` in `session/host-sync.mjs`).

```
none ──cover(ids)──▶ covered ──round ok & reader & verifying──▶ backfilling ──reconciled──▶ held
  ▲                    │  ▲   ──audit & reader──────────────────▲      │
  └──────(rejected)────┘  └────────────(failed / not reader)───────────┘
```

- `covered`: rounds reconcile the scope as if holding `ids`; the link skips the scope meanwhile.
- `backfilling`: one background reconcile without the cover. Entered only when something replays
  the covered facts: readiness `state === 'provisional'` (a `verify` bundle's verifying replay), or
  an explicit audit (`hostSync.audit()`, then `session.auditSnapshot()`). A trusted bundle stays
  `covered`, so its history is never downloaded or merged twice. On failure or a non-reader
  readiness it returns to `covered` (never drops the cover).
- `held`: cover cleared. A rejected snapshot returns to `none` and schedules a round.

## 5. Harness reflects production

- Browsers reach the local host through an HTTP/2 front (`scripts/harness/h2-front.mjs`), as they
  reach Cloudflare; `--h1` keeps the old path for comparison. (Done in the bench and chaos.)
- Tests that need an ordering hold it explicitly (host `hold()`/`release()`, deferred bootstrap
  ops) instead of racing; a precondition assert documents the hold. New tests follow this.

## Order of work

1. (5) harness: done first, so later steps are measured on a production-like transport.
2. (4) coverage state machine: smallest, isolated in host-sync.
3. (1) readiness: introduce, then migrate consumers one by one (admission, participation,
   host-sync, checkpoint writer, views); delete each consumer's own derivation.
4. (3) scheduler: absorbs the admission-wake poll and heartbeat; removes per-module timers.
5. (2) invariants: after the Chronolog trusted-adoption fix; uses readiness edges.

Guardrails for every step: idle zero-timer/zero-traffic, push-first with bounded fallbacks,
agent-only first visit admits in < 1 s, breaking internal APIs allowed (no compatibility shims).
