// A host alarm is a hint. Only a local agent explicitly assigned a page,
// topic and PID can turn it into a signed step, after a fresh read of the
// state as this device holds it. A timer never waits for finality
// (docs/TIME_AND_FINALITY.md): the step's fence (incarnation, checkpoint,
// consumed step) makes a step that another continuation overtook a no-op.
import { createHash } from 'node:crypto';
import type { LogApplicationSession } from '@chronolog/peer-session';
import { stepFence } from '@chronolog/wasm-os/step-refusals';
import type { ProcFence } from '@chronolog/wasm-os/shapes';

/** A process as the tree's queries answer it. */
export interface ProcRow {
  pid: string;
  lifecycle?: string;
  status?: string;
  waitReason?: string;
  nextDeadlineMs?: number;
  inboxLen?: number;
  inbox?: unknown[];
  /** Whose devices have to sign a step before some of the job goes on. */
  waitsFor?: readonly string[];
  step?: number;
  incarnation?: unknown;
  checkpointRoot?: string;
  pendingContinuation?: {
    stepId?: string;
    incarnation?: unknown;
    checkpointRoot?: string;
    wakeAtMs?: number;
    reason?: string;
  } | null;
}

export type TimerApp = LogApplicationSession;

interface TimerItem {
  topic: string;
  args: {
    pid: string;
    deadlineMs?: number;
    fence?: ProcFence;
  };
  operationId: string;
  at: number;
}

function selectedTimers(config: string, pageId: string): Map<string, Set<string>> {
  const topics = new Map<string, Set<string>>();
  for (const item of config.split(',')) {
    const [id, topic, pid, ...extra] = item.trim().split(':');
    if (id !== pageId || !topic || !pid || extra.length || /[*\s]/u.test(topic + pid)) continue;
    let pids = topics.get(topic);
    if (!pids) {
      pids = new Set();
      topics.set(topic, pids);
    }
    pids.add(pid);
  }
  return topics;
}

/**
 * The step a job waits for from this agent's account: at once, and without a fence, since no other
 * account's step moves it. A step another device of the account sent first is refused.
 */
function awaitedStep(topic: string, proc: ProcRow): TimerItem {
  const args = { pid: proc.pid };
  const operationId = 'timer.' + createHash('sha256').update(JSON.stringify([topic, args, proc.incarnation, proc.step, proc.checkpointRoot])).digest('hex');
  return { topic, args, operationId, at: 0 };
}

function timer(topic: string, row: ProcRow): TimerItem | null {
  const { pid, pendingContinuation: pending, nextDeadlineMs: deadlineMs } = row;
  const inbox = Number.isSafeInteger(row.inboxLen) && (row.inboxLen as number) > 0;
  if (row.lifecycle !== 'resident' || !inbox && (!Number.isSafeInteger(deadlineMs) || (deadlineMs as number) < 0)
    || !(row.status === 'waiting' && row.waitReason === 'input' || row.status === 'yielded' && row.waitReason === 'quantum')
    || !pending || pending.wakeAtMs !== deadlineMs || pending.reason !== row.waitReason
    || !pending.stepId || !pending.incarnation || !pending.checkpointRoot) return null;
  const fence = stepFence(pending as Parameters<typeof stepFence>[0]);
  // A queued message resumes the continuation instead of synthesizing an
  // additional timer message. The wake still passes through the page alarm.
  const args = inbox ? { pid, fence } : { pid, deadlineMs, fence };
  const operationId = 'timer.' + createHash('sha256').update(JSON.stringify([topic, args])).digest('hex');
  return { topic, args, operationId, at: inbox ? 0 : (deadlineMs as number) };
}

export interface CreateProcessTimersOptions {
  pageId: string;
  app: TimerApp | null | undefined;
  request: (path: string, options: { method: string; body: object; signal: AbortSignal }) => Promise<unknown>;
  report: (event: { state: string }) => unknown;
  signal?: AbortSignal;
  config?: string;
  now?: () => number;
}

export function createProcessTimers({
  pageId, app, request, report, signal, config = process.env.TENDRIL_PROC_TIMERS ?? '', now = Date.now,
}: CreateProcessTimersOptions) {
  const topics = selectedTimers(config, pageId);
  if (!topics.size || signal?.aborted) return;
  if (!app?.query || !app.simulate || !app.submit) { report({ state: 'proc_timers_unavailable' }); return; }

  const lifetime = new AbortController();
  const active = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  let scheduled: number | null | undefined;
  let running: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let dirty = false, wakeRequested = false;
  const refused = new Set<string>();
  // Steps this agent submitted: not stepped again while the same continuation still shows
  const submitted = new Set<string>();

  async function pendingTimers(): Promise<TimerItem[]> {
    const live = app as TimerApp;
    const items: TimerItem[] = [];
    for (const [topic, pids] of topics) {
      if (!live.session.hasTopic(topic)) continue;
      const tree = (await live.query(topic, { query: 'tree', arguments: {} })) as (ProcRow & { pid: string })[] | null | undefined;
      const account = live.session.authority?.latest()?.registers.accounts.get(live.id) ?? live.id;
      for (const row of tree ?? []) {
        if (!pids.has(row.pid)) continue;
        if (row.lifecycle === 'resident' && row.status !== 'exited' && row.status !== 'killed' && row.waitsFor?.includes(account)) {
          const detail = (await live.query(topic, { query: 'get', arguments: { pid: row.pid } })) as ProcRow | null | undefined;
          if (!detail) throw new Error('proc_tree_changed');
          items.push(awaitedStep(topic, detail));
          continue;
        }
        // Some proc-tree versions omit inboxLen from tree summaries. Only
        // query the assigned PID locally, for the same continuation.
        let inboxLen = row.inboxLen;
        if (inboxLen === undefined && row.pendingContinuation && ['input', 'quantum'].includes(row.waitReason as string)) {
          const detail = (await live.query(topic, { query: 'get', arguments: { pid: row.pid } })) as ProcRow | null | undefined;
          if (detail?.pendingContinuation?.stepId !== row.pendingContinuation.stepId) throw new Error('proc_tree_changed');
          inboxLen = (detail as ProcRow).inbox?.length ?? 0;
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

  async function reconcile(wake: boolean): Promise<void> {
    const live = app as TimerApp;
    if (wake) { scheduled = undefined; await live.sync(); }
    let items = await pendingTimers();
    if (wake) {
      for (const { topic, args, operationId, at } of items) {
        if (at > now()) continue;
        active.throwIfAborted();
        const submission = { updates: [{ topic, command: 'step', input: { command: 'step', arguments: args } }], operationId };
        // A step can write files, with the rights of whoever signs it. Only the agent's own process
        // may use this agent's: another's step lands only where it runs as in this preview
        const view = await live.readView();
        const lastEntry = view.topics.includes('vfs') ? view.topicLastOpId('vfs') ?? null : undefined;
        await view.release();
        const preview = await live.simulate({ ...submission, states: [topic] });
        const state = preview.states[topic] as { drive?: string; procs?: Record<string, { ownerKey?: string }> } | undefined;
        if (preview.outcomes.some(item => item.outcome !== 'accepted')) {
          refused.add(operationId);
          report({ state: 'proc_timer_rejected' });
          continue;
        }
        const selfId = live.id ?? live.publicKeyHex;
        const own = Boolean(selfId) && state?.procs?.[args.pid]?.ownerKey === selfId;
        const wroteDrive = preview.outcomes.some(item => (item.applies ?? []).some(a => (a.commands?.length ?? 0) > 0));
        if (wroteDrive && (!own ||
            typeof state?.drive !== 'string' || state.drive !== 'vfs' || live.session.domainOf(state.drive) !== live.session.domainOf(topic))) {
          refused.add(operationId);
          report({ state: 'proc_timer_drive_denied' });
          continue;
        }
        active.throwIfAborted();
        const op = await live.submit({ ...submission,
          ...(own || lastEntry === undefined ? {} : { expects: [{ topic: 'vfs', entry: lastEntry }], operationId: `${operationId}.${String(lastEntry).slice(0, 12)}` }) });
        await live.sync();
        // Folded here at its authored place; the fence makes a step that lost a race a no-op.
        const result = await op.materialized();
        if (result.outcome !== 'accepted') {
          // The drive moved since the preview: the next alarm tries again
          if (result.rejectionCode?.startsWith('ASSUMPTION_FAILED')) { report({ state: 'proc_timer_retry' }); continue; }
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

  function schedule(wake = false): Promise<void> | undefined {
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
