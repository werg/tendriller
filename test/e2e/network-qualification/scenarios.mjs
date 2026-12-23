import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { activityTimeline, assertIdle, assertSyncedWork, counterDelta } from './evidence.mjs';
import { observeIdleDuration } from './idle-progress.mjs';

// A page's data path is its log service: each profile faults the browser's way to it.
export const NETWORK_PROFILES = Object.freeze(['offline', 'impaired', 'freeze', 'background', 'idle']);
const proofFields = ['commandApplied', 'remoteRead', 'operationIdentityPreserved', 'signalDelivered', 'cameraDelivered'];

function assertWork(proof) {
  for (const field of proofFields) assert.equal(proof?.[field], true, `Missing actual application proof: ${field}`);
}

// The maintained first-app adapter owns the real application assertions. No
// synthetic protocol, test command handler or copied application implementation
// is supplied here. All asynchronous adapter methods must honor their signal.
/** @typedef {{ signal: AbortSignal }} Step */
/** The application under a network profile. Its own assertions live behind these methods.
 * @typedef {object} NetworkAdapter
 * @property {{ impair(): unknown, restoreImpairment(): unknown }} faults
 * @property {(step: Step) => PromiseLike<import('./evidence.mjs').Counters>} snapshot
 * @property {(step: Step) => unknown} exercise
 * @property {(offline: boolean, step: Step) => unknown} setOffline
 * @property {(step: Step) => unknown} authorOffline
 * @property {(step: Step) => unknown} verifyOfflineWork
 * @property {(step: Step) => unknown} waitForSynced
 * @property {(step: Step) => unknown} reloadAndVerify
 * @property {(step: Step) => unknown} settle
 * @property {(frozen: boolean, step: Step) => unknown} setFrozen
 * @property {(options: Step & { pauseMs: number }) => unknown} background
 * @property {(before: import('./evidence.mjs').Counters, after: import('./evidence.mjs').Counters, options: { startedAt?: string }) => unknown} [requestsBetween]
 * @property {() => unknown} cleanup
 */
/**
 * @param {NetworkAdapter} adapter
 * @param {{ profile?: string, idleMs?: number, pauseMs?: number, signal?: AbortSignal, phaseMs?: number, timeline?: ReturnType<typeof activityTimeline>,
 *   onProgress?: (value: { state: string, profile?: string, [detail: string]: unknown }) => unknown }} [options]
 */
export async function runNetworkScenario(adapter, {
  profile, idleMs = 15_000, pauseMs = 2000, signal,
  phaseMs = 45_000, timeline = activityTimeline(),
  onProgress = async () => {},
} = {}) {
  assert.ok(NETWORK_PROFILES.includes(profile));
  for (const duration of [pauseMs, phaseMs]) assert.ok(Number.isSafeInteger(duration) && duration > 0 && duration <= 120_000);
  assert.ok(Number.isSafeInteger(idleMs) && idleMs >= 1000 && idleMs <= 48 * 60 * 60 * 1000);
  signal?.throwIfAborted();
  const startedAt = new Date().toISOString();
  const started = performance.now();
  let phase = 'startup';
  let supported = true;
  let idle;
  let failure;
  let cleanup;

  async function bounded(action) {
    const deadline = AbortSignal.timeout(phaseMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    combined.throwIfAborted();
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = () => reject(combined.reason); });
    combined.addEventListener('abort', rejectAbort, { once: true });
    try { return await Promise.race([action(combined), aborted]); }
    finally { combined.removeEventListener('abort', rejectAbort); }
  }

  async function work() {
    assertWork(await bounded(signal => adapter.exercise({ signal })));
    timeline.record(phase, 'command');
    timeline.record(phase, 'signal-verified');
    timeline.record(phase, 'sensor-verified');
  }

  try {
    timeline.record(phase, 'start');
    await onProgress({ state: 'qualifying', profile, startedAt, at: new Date().toISOString() });
    if (profile === 'offline') {
      phase = 'offline';
      await bounded(signal => adapter.setOffline(true, { signal }));
      timeline.record(phase, 'fault-on');
      // Local-first: the browser saves while it cannot reach the log service, and nobody else sees it yet
      await bounded(signal => adapter.authorOffline({ signal }));
      timeline.record(phase, 'disconnected');
      await sleep(pauseMs, undefined, { signal });
      await bounded(signal => adapter.setOffline(false, { signal }));
      phase = 'restored'; timeline.record(phase, 'fault-off');
      await bounded(signal => adapter.waitForSynced({ signal }));
      // What was saved offline reaches the other device once the browser is back
      await bounded(signal => adapter.verifyOfflineWork({ signal }));
    } else if (profile === 'impaired') {
      phase = 'impaired';
      await bounded(() => adapter.faults.impair());
      timeline.record(phase, 'fault-on');
      await work();
      await bounded(() => adapter.faults.restoreImpairment());
      phase = 'restored'; timeline.record(phase, 'fault-off');
    } else if (profile === 'freeze') {
      phase = 'frozen';
      await bounded(signal => adapter.setFrozen(true, { signal }));
      timeline.record(phase, 'fault-on');
      await sleep(pauseMs, undefined, { signal });
      await bounded(signal => adapter.setFrozen(false, { signal }));
      phase = 'restored'; timeline.record(phase, 'fault-off');
      await bounded(signal => adapter.waitForSynced({ signal }));
    } else if (profile === 'background') {
      const result = await bounded(signal => adapter.background({ signal, pauseMs }));
      supported = result.hiddenObserved === true;
      // Headless browsers can keep all tabs visible. Record unsupported instead
      // of pretending bringToFront simulated mobile background execution.
      if (supported) await bounded(signal => adapter.waitForSynced({ signal }));
    }

    if (supported) {
      const before = await bounded(signal => adapter.snapshot({ signal }));
      await work();
      const after = await bounded(signal => adapter.snapshot({ signal }));
      assertSyncedWork(before, after);
      timeline.record(phase, 'synced');
      assertWork(await bounded(signal => adapter.reloadAndVerify({ signal })));
      timeline.record(phase, 'reload-verified');
      await bounded(signal => adapter.waitForSynced({ signal }));
      await bounded(signal => adapter.snapshot({ signal }));

      phase = 'idle';
      await bounded(signal => adapter.settle({ signal }));
      const initial = await bounded(signal => adapter.snapshot({ signal }));
      timeline.record(phase, 'start', initial);
      const idleStarted = performance.now();
      const numeric = value => Object.fromEntries(Object.entries(value).filter(([, number]) => typeof number === 'number'));
      idle = { before: numeric(initial), requestedMs: idleMs, closed: false };
      const times = await observeIdleDuration(idleMs, { signal,
        onProgress: value => {
          Object.assign(idle, { idleStartedAt: value.idleStartedAt, idlePlannedEndAt: value.idlePlannedEndAt });
          return onProgress({ ...value, profile, baseline: idle.before });
        } }); // No polling/requests during this segment.
      const final = await bounded(signal => adapter.snapshot({ signal }));
      const observedMs = performance.now() - idleStarted;
      // Retain exact endpoints and elapsed overruns even when the zero-cost
      // assertion fails. The report must not erase an observed nonzero segment.
      Object.assign(idle, { ...times, after: numeric(final), observedMs, closed: true });
      timeline.record(phase, 'end', final);
      idle.delta = counterDelta(initial, final);
      // Name every request the segment counted (fixed labels only) before asserting zero.
      if (idle.delta.hostRequests && typeof adapter.requestsBetween === 'function') {
        try { idle.requests = await adapter.requestsBetween(initial, final, { startedAt: idle.idleStartedAt }); }
        catch { idle.requests = null; }
      }
      Object.assign(idle, assertIdle(initial, final, { requests: idle.requests }));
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
  const report = { version: 1, profile, startedAt, finishedAt: new Date().toISOString(),
    elapsedMs: performance.now() - started, supported, success: !failure && supported, cleanup, idle,
    scope: 'sealed-first-app-browser-network-emulation', timeline: timeline.snapshot(),
    hardwareScope: 'No physical mobile radio, carrier NAT or OS sleep qualification.' };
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
  if (failure) { failure.networkReport = report; throw failure; }
  return report;
}
