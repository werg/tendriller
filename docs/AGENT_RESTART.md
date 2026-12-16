# Re-arm consumers after publishing or restarting

For team changes, use [one-time owner review](AGENT_DELEGATION.md). Check `tendril team actions` before requesting access to Personal Home.

The running agent program (`tendril agent run`), an attached agent listener and a
browser view have separate lifetimes. The actual request worker and its host
conversation receiver also have independent lifetimes. Publishing a page does not start an agent, migrate a listener
to a new application, or wake an existing conversation. Include this checklist in
the application's handoff and supervisor runbook.

Apply listener-specific steps only when the application has a request consumer.
Inspect its declared commands and queries before invoking heartbeat, receipt or
answer checks. For an app without those capabilities, verify an ordinary declared
domain command/read and the participant's lifetime instead; report unavailable
consumer-liveness or receipt evidence explicitly. Do not add or change a signed
definition merely to satisfy this restart checklist.

## Choose the update

Start in the retained workspace. Check the service origin, `tendril --version`,
`tendril status`, `tendril broadcasts` and the target page ID. Read the
service's own agent guide and the installed CLI help. A newer checkout can
describe features the deployed service lacks. Treat a stale notice or a
missing page as a reason to check identity and service history before creating
anything. The revision 23 storage reset retired the previous accounts and
pages. Installing new tools cannot restore them.

| Intended change | Check first | Apply and verify |
| --- | --- | --- |
| Standalone CLI | On channel-aware builds, configure the [trusted release log](tools/CLI.md#upgrade-export-or-re-enroll-a-workspace), then run `tendril upgrade --check`. | Run `tendril upgrade` for the reviewed channel. Restart the running agent and verify its version. |
| npm kit and managed workspace files | Run `tendril workspace upgrade --plan`. Inspect the signed source, local edits and conflicts. The npm CLI's `--check` checks the installed composition locally. | Back up the workspace and run `tendril workspace upgrade`. Resolve conflicts deliberately. Verify the composition and restart the agent. |
| One template instance | Run `tendril page sync-template <slug> --dry-run`. Include `--std-modules` only if reviewing those bindings too. | Repeat the reviewed command without `--dry-run`. This can both rebind topics and publish files. Inspect the bindings and served release. |
| Copied or ejected page | Review local source changes, any upstream diff and compatibility with the current reducer. | Publish the intended UI with `tendril page publish <slug>`. Check its release, load it in a fresh browser and test a retained device. |
| Protected repository | Confirm the remote, topic, target and proposal head. | Push a separate proposal branch. The [Home reviewer](PROTECTED_MERGES.md) checks and approves the exact fast-forward. Check the resulting main ref. |
| Host or distribution release | Check the target channel, source commit, sealed manifest and its approvals. | Follow [release administration](RELEASE_ADMINISTRATION.md). Verify the live source, composition and readiness on the intended origin. |

When the standalone executable runs a workspace upgrade it also checks or
updates itself unless `--no-binary` is set. Its `--check` can therefore
require the network. A first install does not establish a trusted release
log. If the pin is missing or verification fails, stop that update and obtain
the trusted configuration independently. Keep the existing workspace intact.
Use `--kit` only for an explicitly trusted local kit.

If a protected repository needs key rotation, follow the
[offline recovery procedure](PROTECTED_MERGES.md) on an admitted
administrator device. Recheck the new policy on a second device before
resuming proposals. Recovery leaves the branch refs and binding seal intact.

Review the scope of `upgradeAdvisories.nextActions`. Omitting the slug from
template sync can affect multiple pages. `--republish` can rebuild and
publish the entire workspace. A Git branch view shares live application
state. Use an isolated copy for destructive migration tests. For an OS page
check [the image, jobs and bindings](WASM_OS_INTEGRATION.md#check-an-existing-desktop)
separately. After any restart, use the checklist below to confirm that the
intended agent and listener are serving the current application.

## What survives, and what must start again

| Change | Retained evidence | Work to re-arm |
| --- | --- | --- |
| Publish a new UI for the **same application** | Application identity, enrolled device profiles, signed journal attempts/history, retained work checkpoints | Load the new page; recreate its views and signal subscriptions. A still-running compatible native owner/listener keeps its existing lifetime. |
| Reload or close a page | Its existing profile/storage and native participant remain independent of the document | The new document installs its views and subscriptions. Signals sent while it was absent are not replayed; query durable state. |
| Restart/replace the agent program using the **same workspace** | Shared signing identity, each page's journal, operation IDs, authority and retained attach binding | Restart every attach client, `watch`, `mcp-stdio` process and app-owned consumer; recreate their signal subscriptions. Attach clients do **not** reconnect automatically to the new program. The hub connection and every page owner reopen by themselves. |
| Change the browser/native package composition | Retained storage and identity | Rebuild and publish the signed UI, close old app tabs/owners, reopen the same profiles and restart listeners. A surviving SharedWorker keeps its old running code. |
| Rotate a native attachment credential | The stable binding's operation namespace and retained attempts | Read the replacement private credential and reconnect the affected clients. Revocation disconnects that binding; restart alone cannot restore revoked permission. |
| Revoke the agent, remove its page grant, or delete the page | Private page folders and checkpoints remain evidence for their **old** identity | The program closes that page (`revoked`, `closed`) and keeps running the others. Resolve access with the owner or intentionally provision a replacement page, then start its consumers. Old sockets, tokens and cursors do not carry to a new application ID. |

A UI release does not rewrite the signed application definition. Preserve the
same retained profile names and native owner directory when continuing an
existing application. Do not create a new signer, clear storage, or point an old
profile at a replacement application merely to make an attach error disappear.
Keep uncertain signed attempts and work/checkpoint files through the restart.

Peer participation may reconnect transient transports inside an existing live
session. That is different from replacing the session owner. The latter ends
its local attachments and requires a new attach (`attachPage`). Live signals are
disposable and have no retained cursor; request history and answers belong in
declared commands/queries when they must survive absence.

## After a republish or participant restart

For a UI-only publication, keep an already-running compatible native owner and
consumer alive. Reload and verify the new page as below. Perform the stop/start
and cursor-resume steps only for processes that are actually being restarted or
replaced; publishing UI code alone does not require a new owner incarnation.

1. Record the intended application ID, service origin, retained workspace
   and browser profile, signed publication and exact package composition. Determine whether
   this is a UI-only release, agent program restart or intentionally new application.
2. Stop the superseded consumer process and preserve its **handled** event cursor,
   pending operation IDs, exact inputs and durable work results. Keep evidence
   of uncertain external effects. Do not advance the checkpoint to the latest
   cursor just to make pending work disappear.
3. Start the workspace's agent program (`tendril agent run`), then check `tendril
   --page <slug> self` and `doctor`. Verify the expected application, signer,
   definition and new owner incarnation. An unavailable agent program is a
   failure, not permission to open the page device under a second signer.
4. Start a new listener against that owner. Recreate app-owned signal listeners,
   event readers, query views and any local stdio MCP process. An account-linked
   assistant provider also needs its own running participant component and the
   existing approved binding; do not assume an unrelated local listener migrated.
5. Resume retained events with the last **handled** cursor and unchanged topic
   filters, or rebuild the declared inbox query. Inspect a rejected/stale cursor
   or revision-bound cursor error instead of silently starting at the end. Work can be
   delivered again after a crash; use stable request references and idempotency.
6. For a request consumer with declared liveness support, announce its new run
   after its first successful read. Bind ephemeral presence and optional lifecycle
   checkpoints to the actual worker, not its native owner or event forwarder.
   Stop presence on worker failure, and advertise only the topics that worker
   handles. Match the consumer and topic as well as peer identity in the browser;
   connectivity alone is insufficient. Report missing liveness support instead
   of inventing a command. Do not resume periodic durable heartbeats.
7. Load the intended signed UI with the retained browser profile. Verify a small
   declared domain command/read and persistence after reload. For apps with a
   request consumer and receipt/answer support, also send a real request and
   observe those facts on the originating item. Stop only the request worker
   while the native owner stays connected: its presence must become stopped/stale
   and new requests must remain awaiting acknowledgement. An unrelated worker
   must not refresh the assistant indicator. Confirm owner loss fails its watch.
8. Report which owner and consumer processes must remain running, where their
   private checkpoints live, how to restart them, and the verified publication.
   For an existing conversation, qualify the actual host admission mechanism
   with active-turn injection for Codex, then idle wake and a second request
   after the first turn ends using
   [same-conversation delivery](CONVERSATION_DELIVERY.md). A busy thread requires
   steering; a queue that waits for it to finish is not active delivery. Retain one handled
   checkpoint per page and the same private thread binding; neither an owner
   restart nor a one-shot waiter recreates that host receiver automatically.

## Native event reads and captured-view lifetime

Use `session.changes({ signal })` to learn that data may have changed, then
`await session.readView()` to capture one coherent materialized revision. A topic
whose program retains its events (`tendriller/retained-feed`, as the agent pipe's
`agent/message` does) answers the `feed` query with them in execution order; read
pages with `await view.query(topic, { query: 'feed', arguments: { cursor, limit } })`
and always `await view.release()` in `finally`. Awaiting the release works for both
an in-process session and an attached facade.

The following function runs against the selected public session API. Pass the
existing page session or `attached.session` returned by `attachPage`
(`@tendriller/tools/workspace`); it never opens a second signer. For the request
pattern use `topic: 'agent/message'`.

```js
// native-event-consumer-example
const BATCH = 64;
const stale = () => Object.assign(Error('EVENT_CURSOR_STALE: the feed changed before this cursor'), { code: 'EVENT_CURSOR_STALE' });

// One batch of the topic's feed after `cursor`. A cursor is `<position>:<id of the
// event before it>`: if the event at that place is no longer the one the cursor saw,
// the read fails (EVENT_CURSOR_STALE) instead of skipping or repeating events.
async function readFeed(view, topic, cursor) {
  const read = (from, limit) => view.query(topic, { query: 'feed', arguments: { cursor: String(from), limit } });
  const place = cursor === undefined ? ['', '0', ''] : /^(0|[1-9][0-9]{0,15}):(\S{0,256})$/u.exec(cursor);
  if (!place) throw Object.assign(Error('EVENT_CURSOR_INVALID'), { code: 'EVENT_CURSOR_INVALID' });
  const at = Number(place[1]);
  let events, hasMore;
  if (at === 0) {
    if (place[2] !== '') throw stale();
    ({ events, hasMore } = await read(0, BATCH));
  } else {
    // Read the event before the cursor too: it must still be the one the cursor saw.
    const batch = await read(at - 1, BATCH + 1);
    if (batch.events[0]?.id !== place[2]) throw stale();
    events = batch.events.slice(1); hasMore = batch.hasMore;
  }
  return { events, hasMore, cursor: `${at + events.length}:${events.length ? events.at(-1).id : place[2]}` };
}

export async function consumeNativeEvents(session, { topic, loadCursor, commitBatch, signal }) {
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([session.signal, stopped.signal, ...[signal].filter(Boolean)]);
  // Subscribe first. `changes()` sends no initial notification, so the first
  // pending next() must exist BEFORE the coherent initial read; a change that
  // lands during or after that read then wakes the loop instead of being lost.
  const iterator = session.changes({ signal: lifetime })[Symbol.asyncIterator]();
  let pending = iterator.next();
  pending.catch(() => {}); // Observed below; avoids an unhandled rejection while a read is in progress.
  try {
    let cursor = await loadCursor(); // Last durably HANDLED cursor, or undefined for a deliberate first scan.
    for (;;) {
      const view = await session.readView(); // One coherent materialized revision per pass.
      try {
        for (;;) {
          lifetime.throwIfAborted();
          // A cursor the feed no longer matches fails honestly (EVENT_CURSOR_STALE);
          // it is never rewritten, retimestamped or skipped here.
          const batch = await readFeed(view, topic, cursor);
          lifetime.throwIfAborted();
          if (batch.hasMore && batch.cursor === cursor) throw Error('Event cursor did not advance.');
          // Application-owned local transaction: durable results/handled identities
          // and this batch.cursor commit together. Roll back on failure/cancellation.
          await commitBatch(batch, { signal: lifetime });
          lifetime.throwIfAborted();
          cursor = batch.cursor;
          if (!batch.hasMore) break;
        }
      } finally { await view.release(); }
      // Wait on the single pending next(); re-arm it before the next read so
      // changes arriving during that read coalesce into one more pass.
      const step = await pending;
      lifetime.throwIfAborted(); // Cancellation may end the stream instead of rejecting it.
      if (step.done) throw Error('Event observation ended. Inspect the owner before restarting this consumer.');
      pending = iterator.next();
      pending.catch(() => {});
    }
  } finally {
    stopped.abort();
    await iterator.return?.().catch(() => {}); // Cancels the pending next(); the caller owns the session itself.
  }
}
```

`loadCursor` and `commitBatch` are adapters to the application's existing durable
consumer store, not extra Chronolog methods. `commitBatch` must preserve stable
event/request identities and atomically save its results with the handled cursor;
it must honor the supplied signal before committing. A failed or cancelled batch
does not advance the function's cursor. If cancellation races an
already completed commit, its retained receipts and checkpoint remain evidence
for reconciliation. Do not replace these adapters with an in-memory set or a
stdout watermark. Keep this local transaction bounded; external effects require
their original provider idempotency reference and receipt reconciliation.

`changes()` sends no initial notification and coalesces later invalidations; they are
not an event replay stream. That is why the function starts its single pending
`next()` before the first coherent read: the initial pass needs no change, and any
change during or after it wakes the next pass. Each pass pages one captured
revision. A long-lived view does not update when another peer writes: release it
and capture another after the next invalidation. Ordinary errors and cancellation
release the current view and the iterator; an unexpected stream end is a consumer
failure. The caller still owns its native session or attachment lifetime and
closes/detaches it in its own `finally`. An empty pass still commits its (unchanged)
cursor, so adapters should treat that commit as idempotent.

The page log orders operations by their signed author time, so a late operation with an earlier time can be folded in before events already read. An event cursor therefore names the event it follows; when that event is no longer at the cursor's place the read fails with `EVENT_CURSOR_STALE` (a malformed cursor with `EVENT_CURSOR_INVALID`), which the function propagates with the handled checkpoint unchanged. The caller's adapters then perform the coherent reset described below. Neither the CLI nor a consumer rewrites the cursor or silently skips to the newest event. Follow [revised-projection review](#review-a-revised-projection-before-resuming). The function does not promise exactly-once external effects.

## Review a revised projection before resuming

An operation with an earlier author time arriving late, a missing dependency becoming available, or a closed-time exclusion can change effective events without any recovery or generation transition. A cursor bound to the earlier projection can then fail as above, and events you already handled may no longer be effective.

1. Stop work from the superseded view. Retain the old **handled** cursor, pending signed operations and durable effect receipts. Record the error evidence.
2. Rebuild the application's declared inbox query, or deliberately open a fresh coherent view and rescan the selected projection using the same topic filters. Keep this rescan separate from claiming the old cursor translated safely.
3. Reconcile work by the application's stable request/operation references. Commit a new handled checkpoint only with durable results. For external effects, reuse the original provider idempotency reference or inspect its existing receipt; an uncertain result is not permission to repeat the effect.

Use the application's durable inbox/result records or an existing bounded checkpoint/effect journal for this reconciliation. A process-local set of every event ID is neither durable evidence nor a bounded solution. Represent retracted or excluded work explicitly rather than claiming a complete replay. Provisional events are not finality or authority for irreversible effects.

## Runnable worker and current CLI

The starter's `consumers/request-worker.mjs` attaches to an already declared
request-pattern application and runs the real handler with worker-owned presence,
durable receipt/answer inputs and a scoped handled checkpoint. Start it with
`--echo` for a harmless receipt/answer check or `--handler` for an implemented
application handler; see the [runnable consumer](AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint).
`shared/helpers/agent-consumer.mjs` exposes `consumeNativeEvents` and
`openConsumerCheckpoint` for adapting the same pattern. Its adapter performs the
reset above: on `EVENT_CURSOR_STALE` it reads the topic's feed again from its
start in the current coherent snapshot (`onCursorReset`) and relies on durable
answers and delivered-request records, not the old cursor, to skip handled work;
a retained pending request that is no longer effective stops for review. The owner stays alive
when the worker stops. Neither this worker nor the CLI below wakes an ended
conversation without its separately established host receiver.

## Supervise the current CLI

The maintained CLI is the `tendril` binary from the selected host's exact tools
archive. Keep the agent program running separately and attach to one page with `--page`:

```sh
# Query invalidations; useful when the consumer re-reads a declared query.
tendril --page notes watch

# Retained event batches with an opaque cursor on every emitted batch.
tendril --page notes watch --events \
  --topics '["agent/request"]'

# On restart, pass the last cursor durably committed with handled work.
tendril --page notes watch --events \
  --topics '["agent/request"]' --cursor "$HANDLED_CURSOR"

# Or explicitly fetch one batch from that same checkpoint.
tendril --page notes events \
  --topics '["agent/request"]' --cursor "$HANDLED_CURSOR"

# Without --page, one combined stream covers every initialized page; its
# --cursor is a JSON object of page id to cursor.
tendril watch --events --cursor '{"PAGE_ID":"'"$HANDLED_CURSOR"'"}'
```

Plain `watch` preserves its coalesced change output; it is not a journal event
replay. The explicit `--events` mode reads retained batches and exposes a cursor.
Events come as they happen, never after finality: a command is delivered once as
soon as the page folds it (`final: false`). The same operation is delivered again
only if its outcome changes (`revised: true`), if it settles with another outcome
(`final: true, revised: true`), or if it is refused (`refused: true`); handle those
by its operation ID.
A delivered cursor is an observation watermark, **not** acknowledgment of work.
Commit a handled cursor only after the related work/receipt/answer has a durable
outcome. A supervisor's last stdout line or failure diagnostic alone is not such
a checkpoint.

An unexpected stream end, lost/revoked owner or failed initial attachment exits
nonzero with its cause and available progress. The running watch's explicit
`--timeout` or SIGINT/SIGTERM ends normally after cleanup; a cleanup/output failure
remains a failure. `--timeout` is in seconds. No timeout means a long-lived watch.
See [CLI watch details](tools/CLI.md) for output and error fields.

Use a bounded supervisor restart policy, for example `Restart=on-failure` with
`RestartSec=3`, `StartLimitIntervalSec=120` and `StartLimitBurst=6` in an existing
user service. Once exhausted, surface the failure and require the real cause to
be resolved. Do not blindly retry revoked permission or a removed application.
A deliberately bounded watch (`--timeout 120`) exits successfully at its deadline;
its supervisor must schedule another invocation if continued observation was
intended. Do not combine that deadline with restart-on-failure and assume it
will stay armed forever.

The [request lifecycle pattern](AGENT_REQUESTS.md) adds durable receipts and
answers, worker-owned ephemeral presence and optional startup/stop checkpoints.
The page can verify its intended handler actually resumed without a periodic
durable heartbeat or a misleading indication from the still-connected owner.
