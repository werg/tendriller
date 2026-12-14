// A host alarm is a hint. Only a local agent explicitly assigned a page,
// topic and PID can turn it into a signed step, after a fresh read of the
// state as this device holds it. A timer never waits for finality
// (docs/TIME_AND_FINALITY.md): the step's fence (incarnation, checkpoint,
// consumed step) makes a step that another continuation overtook a no-op.
import { createHash } from 'node:crypto';

function selectedTimers(config, pageId) {
  const topics = new Map();
  for (const item of config.split(',')) {
    const [id, topic, pid, ...extra] = item.trim().split(':');
    if (id !== pageId || !topic || !pid || extra.length || /[*\s]/u.test(topic + pid)) continue;
    if (!topics.has(topic)) topics.set(topic, new Set());
    topics.get(topic).add(pid);
  }
  return topics;
}

function timer(topic, row) {
  const { pid, pendingContinuation: pending, nextDeadlineMs: deadlineMs } = row;
  const inbox = Number.isSafeInteger(row.inboxLen) && row.inboxLen > 0;
  if (row.lifecycle !== 'resident' || !inbox && (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0)
    || !(row.status === 'waiting' && row.waitReason === 'input' || row.status === 'yielded' && row.waitReason === 'quantum')
    || !pending || pending.wakeAtMs !== deadlineMs || pending.reason !== row.waitReason
    || !pending.stepId || !pending.incarnation || !pending.checkpointRoot) return null;
  const fence = { incarnation: pending.incarnation, expectedCheckpointRoot: pending.checkpointRoot, consumedStepId: pending.stepId };
  // A queued message resumes the continuation instead of synthesizing an
  // additional timer message. The wake still passes through the page alarm.
  const args = inbox ? { pid, fence } : { pid, deadlineMs, fence };
  const operationId = 'timer.' + createHash('sha256').update(JSON.stringify([topic, args])).digest('hex');
  return { topic, args, operationId, at: inbox ? 0 : deadlineMs };
}

export function createProcessTimers({ pageId, app, request, report, signal, config = process.env.TENDRIL_PROC_TIMERS ?? '' }) {
  const topics = selectedTimers(config, pageId);
  if (!topics.size || signal?.aborted) return;
  if (!app?.query || !app.simulate || !app.submit) { report({ state: 'proc_timers_unavailable' }); return; }

  const lifetime = new AbortController();
  const active = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  let scheduled, running, retry, dirty = false, wakeRequested = false;
  const refused = new Set();
  // Steps this agent submitted: not stepped again while the same continuation still shows
  const submitted = new Set();

  async function pendingTimers() {
    const items = [];
    for (const [topic, pids] of topics) {
      const domain = app.session.domainOfTopic(topic);
      if (!domain) continue;
      const tree = await app.query(topic, { query: 'tree', arguments: {} });
      for (const row of tree ?? []) {
        if (!pids.has(row.pid)) continue;
        // Some proc-tree versions omit inboxLen from tree summaries. Only
        // query the assigned PID locally, for the same continuation.
        let inboxLen = row.inboxLen;
        if (inboxLen === undefined && row.pendingContinuation && ['input', 'quantum'].includes(row.waitReason)) {
          const detail = await app.query(topic, { query: 'get', arguments: { pid: row.pid } });
          if (detail?.pendingContinuation?.stepId !== row.pendingContinuation.stepId) throw new Error('proc_tree_changed');
          inboxLen = detail.inbox?.length ?? 0;
        }
        const item = timer(topic, { ...row, inboxLen });
        if (item) items.push(item);
      }
    }
    // A rejection cannot be retried with the same operation ID. Keep at
    // most one refusal per assigned PID until its continuation changes.
    for (const id of refused) if (!items.some(item => item.operationId === id)) refused.delete(id);
    for (const id of submitted) if (!items.some(item => item.operationId === id)) submitted.delete(id);
    return items.filter(item => !refused.has(item.operationId) && !submitted.has(item.operationId));
  }

  async function reconcile(wake) {
    if (wake) { scheduled = undefined; await app.sync(); }
    let items = await pendingTimers();
    if (wake) {
      for (const { topic, args, operationId, at } of items) {
        // The step is dated by this device's log clock: never before what it has seen in the domain
        const authorTimeMs = app.session.nextAuthorTime(app.session.domainOfTopic(topic));
        if (at > authorTimeMs) continue;
        active.throwIfAborted();
        const updates = [{ topic, command: 'step', input: { command: 'step', arguments: args } }];
        // A quantum can exit with a file delta. Only the agent's own process
        // may apply it with this agent's signing authority, in the same fact.
        const preview = await app.simulate({ updates, authorTimeMs });
        const state = preview.states[topic];
        if (preview.outcomes[0]?.outcome !== 'accepted') {
          refused.add(operationId);
          report({ state: 'proc_timer_rejected' });
          continue;
        }
        if (state?.driveOutput?.commands?.length) {
          if (!app.publicKeyHex || state.procs?.[args.pid]?.ownerKey !== app.publicKeyHex ||
              state.drive !== 'vfs' || app.session.domainOfTopic(state.drive) !== app.session.domainOfTopic(topic)) {
            refused.add(operationId);
            report({ state: 'proc_timer_drive_denied' });
            continue;
          }
          updates.push({ topic: state.drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } });
        }
        active.throwIfAborted();
        const op = await app.submit({ updates, authorTimeMs, operationId, target: 'log', attest: true });
        await app.sync();
        // Folded here at its authored place; the fence makes a step that lost a race a no-op.
        const result = await op.materialized();
        if (result.outcome !== 'accepted') {
          refused.add(operationId);
          report({ state: 'proc_timer_rejected' });
        } else submitted.add(operationId);
      }
      items = await pendingTimers();
    }
    const nextDeadlineMs = items.length ? Math.min(...items.map(item => item.at)) : null;
    if (nextDeadlineMs === scheduled || active.aborted) return;
    await request('/proc-deadline', { method: 'POST', body: { nextDeadlineMs }, signal: active });
    scheduled = nextDeadlineMs;
  }

  function schedule(wake = false) {
    if (active.aborted) return;
    dirty = true;
    wakeRequested ||= wake;
    return running ??= Promise.resolve().then(async () => {
      try {
        while (dirty && !active.aborted) {
          const due = wakeRequested;
          dirty = wakeRequested = false;
          await reconcile(due);
          clearTimeout(retry); retry = undefined;
        }
      } catch {
        if (active.aborted) return;
        report({ state: 'proc_timer_retry' });
        if (!retry) {
          retry = setTimeout(() => { retry = undefined; schedule(true); }, 30_000);
          retry.unref?.();
        }
      } finally { running = undefined; }
    });
  }

  const stop = app.onChange(change => {
    if (!change?.changedTopics?.length || change.changedTopics.some(topic => topics.has(topic))) schedule();
  });
  active.addEventListener('abort', () => { clearTimeout(retry); stop(); }, { once: true });
  return { ready: schedule(true), wake: () => schedule(true), close: () => lifetime.abort() };
}
