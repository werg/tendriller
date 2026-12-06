# Session readiness, one sync scheduler, explicit coverage (design)

Status: scheduler design with the mandatory verification boundary updated.
Foreign snapshots cannot supply verified state or control decisions before independent
verification. Explicit provisional application display remains separate. Validate changes with `npm run check`, chaos seeds 31 and 7, and the cold-agent bench.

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
  control: 'own' | 'pending-verification',   // status.controlSnapshot (absent: own)
  state:   'own' | 'pending-verification',   // status.snapshot
  history: 'current' | 'catching-up',           // status.extensions.history
  keys:    status.keyState,
  settled: control !== 'pending-verification' && state !== 'pending-verification' && history === 'current',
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

## 2. Verify foreign computation before adoption

Foreign application and control bundles remain `pending-verification` until
original signed history is independently replayed and the result matches. The
candidate supplies no reads, permission decisions, authoring base, checkpoint or
export. A mismatch rejects the bundle and reports its sealer. An admission-policy
checkpoint is not a proof of arbitrary computation.

Only locally verified execution can produce an opaque in-process frontier.
Serialized caches replay originals; missing facts fail closed. Export covers
exactly the locally folded operation and envelope identities. A saved local UI
view may be painted as stale while its owner opens, but has no authorization role.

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

## 4. Host-sync retains original history

Every missing original operation or immutable archive segment is fetched,
including history named by snapshot candidates. A candidate's coverage never
marks those facts as held and never suppresses a control or mailbox round.
Completed segment downloads can be cached by content identity; interrupted
rounds retry without pretending their missing suffix is available.

`hostSync.audit()` forces archive backfill before `session.auditSnapshot()`.
Independent verification is mandatory even if no user invokes an audit. Storage
may move originals to durable archives but a signed checkpoint never authorizes
permanent deletion of the evidence required to reproduce state.

## 5. Harness reflects production

- Browsers reach the local host through an HTTP/2 front (`scripts/harness/h2-front.mjs`), as they
  reach Cloudflare; `--h1` keeps the old path for comparison. (Done in the bench and chaos.)
- Tests that need an ordering hold it explicitly (host `hold()`/`release()`, deferred bootstrap
  ops) instead of racing; a precondition assert documents the hold. New tests follow this.

## Order of work

1. (5) harness: done first, so later steps are measured on a production-like transport.
2. (4) original-history backfill: isolated in host-sync.
3. (1) readiness: introduce, then migrate consumers one by one (admission, participation,
   host-sync, checkpoint writer, views); delete each consumer's own derivation.
4. (3) scheduler: absorbs the admission-wake poll and heartbeat; removes per-module timers.
5. (2) mandatory verification invariants: use readiness edges.

Guardrails for every step: idle zero-timer/zero-traffic, push-first with bounded fallbacks,
agent-only first visit admits in < 1 s, breaking internal APIs allowed (no compatibility shims).
