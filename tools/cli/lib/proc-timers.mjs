// A host alarm is a hint. Only a local agent explicitly assigned a page,
// topic and PID can turn it into a signed step, after a fresh settled read.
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
  if (row.lifecycle !== 'resident' || !Number.isSafeInteger(deadlineMs) || deadlineMs < 0
    || !(row.status === 'waiting' && row.waitReason === 'input' || row.status === 'yielded' && row.waitReason === 'quantum')
    || pending?.wakeAtMs !== deadlineMs || pending.reason !== row.waitReason
    || !pending.stepId || !pending.incarnation || !pending.checkpointRoot) return null;
  const fence = { incarnation: pending.incarnation, expectedCheckpointRoot: pending.checkpointRoot, consumedStepId: pending.stepId };
  const args = { pid, deadlineMs, fence };
  const operationId = 'timer.' + createHash('sha256').update(JSON.stringify([topic, args])).digest('hex');
  return { topic, args, operationId };
}

export function createProcessTimers({ pageId, app, request, report, signal, config = process.env.TENDRIL_PROC_TIMERS ?? '' }) {
  const topics = selectedTimers(config, pageId);
  if (!topics.size || signal?.aborted) return;
  if (!app?.session?.queryFinal || !app.write) { report({ state: 'proc_timers_unavailable' }); return; }

  const lifetime = new AbortController();
  const active = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  let scheduled, running, retry, dirty = false, wakeRequested = false;
  const refused = new Set();

  async function pendingTimers() {
    const items = [];
    for (const [topic, pids] of topics) {
      const domain = app.session.domainOfTopic(topic);
      if (!domain) continue;
      const result = await app.session.queryFinal(domain, topic, { query: 'tree', arguments: {} });
      if (result.kind !== 'final') throw new Error('proc_tree_unsettled');
      for (const row of result.value) {
        if (!pids.has(row.pid)) continue;
        const item = timer(topic, row);
        if (item) items.push(item);
      }
    }
    // A rejection cannot be retried with the same operation ID. Keep at
    // most one refusal per assigned PID until its continuation changes.
    for (const id of refused) if (!items.some(item => item.operationId === id)) refused.delete(id);
    return items.filter(item => !refused.has(item.operationId));
  }

  async function reconcile(wake) {
    if (wake) { scheduled = undefined; await app.sync(); }
    let items = await pendingTimers();
    if (wake) {
      for (const { topic, args, operationId } of items) {
        if (args.deadlineMs > app.session.serviceNowMs()) continue;
        active.throwIfAborted();
        const op = await app.write(topic, 'step', { command: 'step', arguments: args }, { operationId, target: 'log' });
        const result = await op.finalized({ signal: AbortSignal.any([active, AbortSignal.timeout(30_000)]) });
        if (result.outcome !== 'accepted') {
          refused.add(operationId);
          report({ state: 'proc_timer_rejected' });
        }
      }
      items = await pendingTimers();
    }
    const nextDeadlineMs = items.length ? Math.min(...items.map(item => item.args.deadlineMs)) : null;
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
