import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { activityTimeline, assertIdle, assertSyncedWork, counterDelta, type Counters, type RequestReceipt } from './evidence.ts';
import { observeIdleDuration } from './idle-progress.ts';

// A page's data path is its log service: each profile faults the browser's way to it.
export const NETWORK_PROFILES = Object.freeze(['offline', 'impaired', 'freeze', 'background', 'idle']);
const proofFields = ['commandApplied', 'remoteRead', 'operationIdentityPreserved', 'signalDelivered', 'cameraDelivered'] as const;

function assertWork(proof: unknown): void {
  const record = proof as Record<string, unknown> | null | undefined;
  for (const field of proofFields) assert.equal(record?.[field], true, `Missing actual application proof: ${field}`);
}

export interface Step {
  signal: AbortSignal;
}

/** The application under a network profile. Its own assertions live behind these methods. */
export interface NetworkAdapter {
  faults: { impair(): unknown; restoreImpairment(): unknown };
  snapshot: (step: Step) => PromiseLike<Counters>;
  exercise: (step: Step) => unknown;
  setOffline: (offline: boolean, step: Step) => unknown;
  authorOffline: (step: Step) => unknown;
  verifyOfflineWork: (step: Step) => unknown;
  waitForSynced: (step: Step) => unknown;
  reloadAndVerify: (step: Step) => unknown;
  settle: (step: Step) => unknown;
  setFrozen: (frozen: boolean, step: Step) => unknown;
  background: (options: Step & { pauseMs: number }) => unknown;
  requestsBetween?: (before: Counters, after: Counters, options: { startedAt?: string }) => unknown;
  cleanup: () => unknown;
}

export interface NetworkReport {
  version: number;
  profile?: string;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  supported?: boolean;
  success: boolean;
  cleanup?: boolean;
  idle?: Record<string, unknown>;
  progressPublished?: boolean;
  scope: string;
  timeline: ReturnType<ReturnType<typeof activityTimeline>['snapshot']>;
  hardwareScope?: string;
  sensorScope?: string;
  [detail: string]: unknown;
}

export interface RunNetworkScenarioOptions {
  profile?: string;
  idleMs?: number;
  pauseMs?: number;
  signal?: AbortSignal;
  phaseMs?: number;
  timeline?: ReturnType<typeof activityTimeline>;
  onProgress?: (value: { state: string; profile?: string; [detail: string]: unknown }) => unknown;
}

// The maintained first-app adapter owns the real application assertions. No
// synthetic protocol, test command handler or copied application implementation
// is supplied here. All asynchronous adapter methods must honor their signal.
export async function runNetworkScenario(
  adapter: NetworkAdapter,
  {
    profile,
    idleMs = 15_000,
    pauseMs = 2000,
    signal,
    phaseMs = 45_000,
    timeline = activityTimeline(),
    onProgress = async () => {},
  }: RunNetworkScenarioOptions = {},
): Promise<NetworkReport> {
  assert.ok(profile && NETWORK_PROFILES.includes(profile));
  for (const duration of [pauseMs, phaseMs]) assert.ok(Number.isSafeInteger(duration) && duration > 0 && duration <= 120_000);
  assert.ok(Number.isSafeInteger(idleMs) && idleMs >= 1000 && idleMs <= 48 * 60 * 60 * 1000);
  signal?.throwIfAborted();
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let phase = 'startup';
  let supported = true;
  let idle: Record<string, unknown> | undefined;
  let failure: unknown;
  let cleanup: boolean | undefined;

  async function bounded<T>(action: (sig: AbortSignal) => T | PromiseLike<T>): Promise<T> {
    const deadline = AbortSignal.timeout(phaseMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    combined.throwIfAborted();
    let rejectAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = () => reject(combined.reason); });
    combined.addEventListener('abort', rejectAbort!, { once: true });
    try { return await Promise.race([action(combined), aborted]); }
    finally { combined.removeEventListener('abort', rejectAbort!); }
  }

  async function work(): Promise<void> {
    assertWork(await bounded(sig => adapter.exercise({ signal: sig })));
    timeline.record(phase, 'command');
    timeline.record(phase, 'signal-verified');
    timeline.record(phase, 'sensor-verified');
  }

  try {
    timeline.record(phase, 'start');
    await onProgress({ state: 'qualifying', profile, startedAt, at: new Date().toISOString() });
    if (profile === 'offline') {
      phase = 'offline';
      await bounded(sig => adapter.setOffline(true, { signal: sig }));
      timeline.record(phase, 'fault-on');
      // Local-first: the browser saves while it cannot reach the log service, and nobody else sees it yet
      await bounded(sig => adapter.authorOffline({ signal: sig }));
      timeline.record(phase, 'disconnected');
      await sleep(pauseMs, undefined, { signal });
      await bounded(sig => adapter.setOffline(false, { signal: sig }));
      phase = 'restored'; timeline.record(phase, 'fault-off');
      await bounded(sig => adapter.waitForSynced({ signal: sig }));
      // What was saved offline reaches the other device once the browser is back
      await bounded(sig => adapter.verifyOfflineWork({ signal: sig }));
    } else if (profile === 'impaired') {
      phase = 'impaired';
      await bounded(() => adapter.faults.impair());
      timeline.record(phase, 'fault-on');
      await work();
      await bounded(() => adapter.faults.restoreImpairment());
      phase = 'restored'; timeline.record(phase, 'fault-off');
    } else if (profile === 'freeze') {
      phase = 'frozen';
      await bounded(sig => adapter.setFrozen(true, { signal: sig }));
      timeline.record(phase, 'fault-on');
      await sleep(pauseMs, undefined, { signal });
      await bounded(sig => adapter.setFrozen(false, { signal: sig }));
      phase = 'restored'; timeline.record(phase, 'fault-off');
      await bounded(sig => adapter.waitForSynced({ signal: sig }));
    } else if (profile === 'background') {
      const result = (await bounded(sig => adapter.background({ signal: sig, pauseMs }))) as { hiddenObserved?: boolean };
      supported = result.hiddenObserved === true;
      // Headless browsers can keep all tabs visible. Record unsupported instead
      // of pretending bringToFront simulated mobile background execution.
      if (supported) await bounded(sig => adapter.waitForSynced({ signal: sig }));
    }

    if (supported) {
      const before = await bounded(sig => adapter.snapshot({ signal: sig }));
      await work();
      const after = await bounded(sig => adapter.snapshot({ signal: sig }));
      assertSyncedWork(before, after);
      timeline.record(phase, 'synced');
      assertWork(await bounded(sig => adapter.reloadAndVerify({ signal: sig })));
      timeline.record(phase, 'reload-verified');
      await bounded(sig => adapter.waitForSynced({ signal: sig }));
      await bounded(sig => adapter.snapshot({ signal: sig }));

      phase = 'idle';
      await bounded(sig => adapter.settle({ signal: sig }));
      const initial = await bounded(sig => adapter.snapshot({ signal: sig }));
      timeline.record(phase, 'start', initial);
      const idleStarted = performance.now();
      const numeric = (value: Counters) => Object.fromEntries(Object.entries(value).filter(([, number]) => typeof number === 'number'));
      idle = { before: numeric(initial), requestedMs: idleMs, closed: false };
      const times = await observeIdleDuration(idleMs, {
        signal,
        onProgress: value => {
          Object.assign(idle!, { idleStartedAt: value.idleStartedAt, idlePlannedEndAt: value.idlePlannedEndAt });
          return onProgress({ ...value, profile, baseline: idle!.before });
        },
      }); // No polling/requests during this segment.
      const final = await bounded(sig => adapter.snapshot({ signal: sig }));
      const observedMs = performance.now() - idleStarted;
      // Retain exact endpoints and elapsed overruns even when the zero-cost
      // assertion fails. The report must not erase an observed nonzero segment.
      Object.assign(idle, { ...times, after: numeric(final), observedMs, closed: true });
      timeline.record(phase, 'end', final);
      const delta = counterDelta(initial, final);
      idle.delta = delta;
      // Name every request the segment counted (fixed labels only) before asserting zero.
      if (delta.hostRequests && typeof adapter.requestsBetween === 'function') {
        try { idle.requests = await adapter.requestsBetween(initial, final, { startedAt: idle.idleStartedAt as string | undefined }); }
        catch { idle.requests = null; }
      }
      Object.assign(idle, assertIdle(initial, final, { requests: idle.requests as RequestReceipt[] | null | undefined }));
    }
  } catch (error) {
    failure = error;
    timeline.record(phase, signal?.aborted ? 'stop-request' : 'failure');
  } finally {
    phase = 'cleanup';
    try { await adapter.cleanup(); cleanup = true; }
    catch (error) { cleanup = false; failure ??= error; }
    timeline.record(phase, 'end');
  }
  const report: NetworkReport = {
    version: 1,
    profile,
    startedAt,
    finishedAt: new Date().toISOString(),
    elapsedMs: performance.now() - started,
    supported,
    success: !failure && supported,
    cleanup,
    idle,
    scope: 'sealed-first-app-browser-network-emulation',
    timeline: timeline.snapshot(),
    hardwareScope: 'No physical mobile radio, carrier NAT or OS sleep qualification.',
  };
  try {
    await onProgress({ state: failure ? 'failed' : supported ? 'complete' : 'unsupported', profile,
      at: new Date().toISOString(), idle, cleanup, success: report.success });
  } catch (error) {
    report.success = false;
    report.progressPublished = false;
    failure ??= error;
  }
  // Preserve the original assertion for the caller while making its safe report
  // available. Arbitrary exception messages never enter the public evidence.
  if (failure) { (failure as Error & { networkReport?: NetworkReport }).networkReport = report; throw failure; }
  return report;
}
