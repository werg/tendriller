/** What the setup channel says of the assistant. */
export interface SetupNotice {
  readonly assistant?: {
    readonly approved?: boolean;
    readonly proposalId?: string;
    readonly revision?: unknown;
  };
}

export interface SetupStatus {
  readonly state: string;
  readonly next?: string;
}

export interface SetupChannel {
  readonly closed?: unknown;
  close(): unknown;
}

export interface AdapterStatus {
  readonly reason?: string;
}

/** An assistant's transport. */
export interface Adapter {
  readonly closed?: unknown;
  waitUntilOnline(options: { signal: AbortSignal }): unknown;
  close(): unknown;
}

export interface SuperviseParticipantOptions<A extends Adapter> {
  owned: { readonly session: { readonly signal: AbortSignal } };
  signal?: AbortSignal;
  watch: (options: {
    signal: AbortSignal;
    onChange: (notice?: SetupNotice | null) => void;
    onStatus: (status: SetupStatus) => void;
  }) => SetupChannel | null | undefined;
  startAdapter?: (options: { signal: AbortSignal; onStatus: (status: AdapterStatus) => void }) => A;
  prepareAdapter?: (options: { signal: AbortSignal }) => string | Promise<string>;
  proposalId?: string;
  onOnline?: (adapter: A, signal: AbortSignal) => unknown;
  report?: (event: Record<string, unknown>) => unknown;
  retryMs?: number;
  maxRetryMs?: number;
}

/**
 * Own one application lifetime. Optional integration failures never close its signing store.
 */
export function superviseParticipant<A extends Adapter>({
  owned, signal, watch, startAdapter, prepareAdapter, proposalId, onOnline, report = () => {},
  retryMs = 1000, maxRetryMs = 60000,
}: SuperviseParticipantOptions<A>) {
  const stop = new AbortController();
  const lifetime = AbortSignal.any([owned.session.signal, stop.signal, ...(signal ? [signal] : [])]);
  let notice: SetupNotice | undefined;
  let setupFailure: SetupStatus | undefined;
  let adapter: A | undefined;
  let adapterAbort: AbortController | undefined;
  let waitingConsentFor: string | null | undefined;
  let adapterTask: Promise<unknown> | undefined;
  let adapterKey: string | undefined;
  let blockedKey: string | undefined;
  let optionalTimer: ReturnType<typeof setTimeout> | undefined;
  let preparing: Promise<unknown> | undefined;
  let optionalFailures = 0, optionalStopped = false;
  const optionalStop = new AbortController(), optionalLifetime = AbortSignal.any([lifetime, optionalStop.signal]);
  const tasks = new Set<Promise<unknown>>();
  const track = (task: Promise<unknown>) => { tasks.add(task); task.finally(() => tasks.delete(task)).catch(() => {}); return task; };
  const codeOf = (error: unknown): string | undefined => typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  const safeCode = (error: unknown): string => {
    const code = codeOf(error);
    return code && /^[A-Za-z0-9_]{1,96}$/.test(code) ? code : 'participant_component_unavailable';
  };
  function stopAdapter() {
    const previous = adapter; adapter = undefined;
    adapterAbort?.abort(); adapterAbort = undefined;
    return previous ? Promise.resolve().then(() => previous.close()).catch(error => report({ state: 'adapter_cleanup_failed', code: safeCode(error) })) : Promise.resolve();
  }
  const terminal = (error: unknown): boolean => {
    const code = codeOf(error);
    return code !== undefined && ['forbidden', 'unauthorized', 'agent_binding_revoked', 'access_revoked'].includes(code);
  };
  function stopOptional(reason: string) {
    if (optionalStopped) return;
    optionalStopped = true; optionalStop.abort(); clearTimeout(optionalTimer); optionalTimer = undefined;
    track(stopAdapter());
    report({ state: 'assistant_stopped', reason, participantRunning: true });
  }
  function retryOptional() {
    if (optionalLifetime.aborted || optionalTimer) return;
    const ms = Math.min(maxRetryMs, retryMs * 2 ** Math.min(optionalFailures++, 6));
    report({ state: 'assistant_retry', retryInMs: ms, participantRunning: true });
    optionalTimer = setTimeout(() => { optionalTimer = undefined; if (proposalId) updateAdapter(); else prepare(); }, ms);
  }
  // A cancelled optional request cannot retain ownership of native shutdown,
  // even when an injected provider ignores its abort signal. Late results are fenced.
  function cancellable<T>(task: T, abortSignal: AbortSignal = optionalLifetime): Promise<Awaited<T>> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(abortSignal.reason);
      abortSignal.addEventListener('abort', abort, { once: true });
      Promise.resolve(task).then(resolve, reject).finally(() => abortSignal.removeEventListener('abort', abort));
      if (abortSignal.aborted) abort();
    });
  }
  function prepare() {
    if (!prepareAdapter || preparing || proposalId || optionalLifetime.aborted || optionalTimer) return;
    preparing = track((async () => {
      try {
        const id = await cancellable(Promise.resolve().then(() => {
          optionalLifetime.throwIfAborted(); return prepareAdapter({ signal: optionalLifetime });
        }));
        optionalLifetime.throwIfAborted();
        if (typeof id !== 'string' || !id) throw Error('A prepared assistant proposal ID is required.');
        proposalId = id; optionalFailures = 0; updateAdapter();
      } catch (error) {
        if (optionalLifetime.aborted) return;
        report({ state: 'assistant_preparation_failed', code: safeCode(error), participantRunning: true });
        if (terminal(error)) stopOptional(safeCode(error)); else retryOptional();
      }
    })());
    preparing.finally(() => { preparing = undefined; }).catch(() => {});
  }
  const approvedKey = () => notice?.assistant?.approved && notice.assistant.proposalId === proposalId && proposalId
    ? `${proposalId}/${notice.assistant.revision}` : undefined;
  function updateAdapter() {
    if (optionalLifetime.aborted) return;
    const key = approvedKey();
    if (key) waitingConsentFor = undefined;
    if (!startAdapter || !key || blockedKey === key) {
      // Abort a start in flight as well as an online adapter on revocation.
      if (adapter || adapterAbort) track(stopAdapter());
      if (startAdapter && !key && waitingConsentFor !== (proposalId ?? null)) { waitingConsentFor = proposalId ?? null; report({ state: 'awaiting_assistant_consent', participantRunning: true }); }
      return;
    }
    if (adapterTask) {
      if (adapterKey !== key) track(stopAdapter());
      return;
    }
    if (optionalTimer) return;
    adapterKey = key;
    adapterTask = track((async () => {
      await stopAdapter();
      if (optionalLifetime.aborted || approvedKey() !== key || blockedKey === key) return;
      const controller = adapterAbort = new AbortController(), componentSignal = AbortSignal.any([controller.signal, optionalLifetime]);
      let current: A | undefined;
      try {
        const started = startAdapter({
          signal: componentSignal,
          onStatus: status => {
            if (componentSignal.aborted || approvedKey() !== key) return;
            report({ assistant: status, participantRunning: true });
            if (status.reason && ['approval_changed', 'participant_replaced'].includes(status.reason)) {
              blockedKey = key; track(stopAdapter());
            }
            if (status.reason === 'access_revoked') stopOptional('access_revoked');
          },
        });
        current = adapter = started;
        const closed = Promise.resolve(started.closed).finally(() => controller.abort());
        closed.catch(() => {}); // Observe transport failure even while online startup is pending.
        await cancellable(started.waitUntilOnline({ signal: componentSignal }), componentSignal);
        componentSignal.throwIfAborted();
        if (approvedKey() !== key || blockedKey === key) return;
        report({ state: 'adapter_online', participantRunning: true, roundTripVerified: false, futureWakeVerified: false });
        // Optional activity has its own failure boundary. A cursor/review error
        // cannot turn a healthy provider into a transport retry or idle heartbeat.
        if (onOnline) void Promise.resolve().then(() => {
          componentSignal.throwIfAborted();
          return onOnline(started, componentSignal);
        }).catch(() => {
          if (componentSignal.aborted || approvedKey() !== key || blockedKey === key) return;
          report({ state: 'adapter_activity_failed', code: 'adapter_activity_failed', participantRunning: true });
        });
        await cancellable(closed, componentSignal);
      } catch (error) {
        if (!optionalLifetime.aborted && !controller.signal.aborted) {
          report({ state: 'adapter_offline', code: safeCode(error), participantRunning: true });
          if (terminal(error)) stopOptional(safeCode(error));
        }
      } finally {
        if (adapter === current) await stopAdapter();
      }
    })());
    adapterTask.finally(() => {
      adapterTask = undefined;
      if (optionalLifetime.aborted || !approvedKey() || approvedKey() === blockedKey) return;
      if (approvedKey() !== key) updateAdapter(); else retryOptional();
    }).catch(() => {});
  }
  function reconcile(value?: SetupNotice | null) {
    if (lifetime.aborted) return;
    if (value) notice = value;
    updateAdapter();
  }
  let channel: SetupChannel | null | undefined;
  try {
    channel = watch({
      signal: lifetime,
      onChange: reconcile,
      onStatus: status => {
        if (['access_revoked', 'application_not_found'].includes(status.state)) setupFailure = status;
        else if (status.state === 'connected') setupFailure = undefined;
        report({ setup: status, participantRunning: true });
        if (status.state === 'access_revoked') stopOptional('access_revoked');
      },
    });
  } catch (error) { stopOptional(safeCode(error)); report({ state: 'optional_setup_unavailable', code: safeCode(error), participantRunning: true }); }
  if (channel) track(Promise.resolve(channel.closed).then(() => {
    if (!lifetime.aborted) {
      stopOptional('setup_channel_closed');
      report({
        state: 'setup_channel_closed', participantRunning: true, reason: setupFailure?.state,
        next: setupFailure?.next ?? (setupFailure?.state === 'access_revoked'
          ? 'Restore this retained host credential and reconnect; the application remains running.'
          : 'Reconnect the setup channel and inspect its preceding status if it remains unavailable; the local application remains running.'),
      });
    }
  }));
  prepare();
  const done = (async () => {
    if (!lifetime.aborted) await new Promise<Event>(resolve => lifetime.addEventListener('abort', resolve, { once: true }));
    clearTimeout(optionalTimer);
    await channel?.close(); await stopAdapter();
    await Promise.allSettled([...tasks]);
  })();
  return Object.freeze({ done, reconcile, close() { stop.abort(); return done; } });
}
