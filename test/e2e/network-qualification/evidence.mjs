import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const phases = new Set(['startup', 'blocked', 'restored', 'offline', 'impaired', 'frozen', 'idle', 'cleanup']);
const events = new Set(['start', 'end', 'fault-on', 'fault-off', 'command', 'signal-verified', 'sensor-verified', 'reload-verified', 'network-event', 'disconnected', 'direct', 'relay', 'stop-request', 'failure']);
const counters = ['hostRequests', 'relayBytes', 'sentReliableBytes', 'receivedReliableBytes', 'sentLiveBytes', 'receivedLiveBytes'];

export function activityTimeline({ now = () => new Date().toISOString(), limit = 256 } = {}) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0 && limit <= 256);
  const items = [];
  let dropped = 0;
  return {
    record(phase, event, values = {}) {
      assert.ok(phases.has(phase) && events.has(event), 'Unknown timeline label');
      const item = { at: now(), phase, event };
      assert.match(item.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      for (const key of counters) {
        if (values[key] === undefined) continue;
        assert.ok(Number.isSafeInteger(values[key]) && values[key] >= 0, 'Invalid counter');
        item[key] = values[key];
      }
      // Unknown fields are intentionally discarded, including IDs, URLs and payloads.
      if (items.length === limit) { items.shift(); dropped++; }
      items.push(item);
    },
    snapshot: () => ({ items: structuredClone(items), dropped }),
  };
}

export function validateCounters(value) {
  assert.equal(typeof value.instance, 'string');
  assert.ok(value.instance.length > 0, 'Counter epoch required');
  for (const key of counters) assert.ok(Number.isSafeInteger(value[key]) && value[key] >= 0, `Invalid ${key}`);
  return value;
}

export function counterDelta(before, after) {
  validateCounters(before); validateCounters(after);
  assert.equal(after.instance, before.instance, 'Counter restart invalidates the segment');
  return Object.fromEntries(counters.map(key => {
    const delta = after[key] - before[key];
    assert.ok(Number.isSafeInteger(delta) && delta >= 0, `Counter reset: ${key}`);
    return [key, delta];
  }));
}

// Fixed-label receipts only (sequence, method, category, surface); never paths or identities.
export function describeRequests(requests) {
  if (!Array.isArray(requests) || !requests.length) return '';
  return requests.slice(0, 16).map(item => `#${item.sequence} ${item.method} ${item.category}` +
    (item.surface ? ` (${item.surface})` : '') + (Number.isFinite(item.idleOffsetMs) ? ` at ${item.idleOffsetMs} ms` : '')).join(', ') +
    (requests.length > 16 ? `, and ${requests.length - 16} more` : '');
}

export function assertIdle(before, after, { requests } = {}) {
  const delta = counterDelta(before, after);
  const named = describeRequests(requests);
  assert.equal(delta.hostRequests, 0, 'Idle segment made host requests' + (named ? `: ${named}` :
    delta.hostRequests ? ' (no receipt attribution available)' : ''));
  assert.equal(delta.relayBytes, 0, 'Idle segment carried host relay payload');
  return { delta, modelTurns: null, modelScope: 'not-observed', byteScope: 'application-transport-counters',
    limitation: 'No claim about kernel internal work, provider infrastructure, physical radio sleep or future model wake.' };
}

export function assertDirectWork(before, after) {
  const delta = counterDelta(before, after);
  assert.equal(delta.relayBytes, 0, 'Authenticated direct work used relay payload');
  assert.ok(delta.sentReliableBytes > 0 && delta.receivedReliableBytes > 0, 'Bidirectional reliable work required');
  assert.ok(delta.sentLiveBytes > 0 && delta.receivedLiveBytes > 0, 'Bidirectional live work required');
  return delta;
}

/**
 * Converged includes a device's own tail work after its last sync (a snapshot upload, say).
 * Wait until the host has received no request for `quietMs`, reading only the uncounted
 * measurement endpoint, and return the requests waited out so they stay visible in evidence.
 * Bounded: after `timeoutMs` the caller measures anyway and a persistent poller fails idle.
 */
export async function waitForHostQuiet({ counters, quietMs = 2000, pollMs = 250, timeoutMs = 30_000, signal,
  now = () => performance.now(), wait = ms => sleep(ms, undefined, { signal }) }) {
  const started = now();
  const first = await counters();
  let last = first, quietSince = now();
  while (now() - quietSince < quietMs) {
    if (now() - started >= timeoutMs) break;
    await wait(pollMs);
    signal?.throwIfAborted();
    const next = await counters();
    assert.equal(next.instance, first.instance, 'Counter restart invalidates the settle');
    if (next.httpRequests !== last.httpRequests) quietSince = now();
    last = next;
  }
  const requests = (last.requestActivity?.items ?? []).filter(item =>
    item.sequence > first.httpRequests && item.sequence <= last.httpRequests);
  return { quiet: now() - quietSince >= quietMs, waitedMs: Math.round(now() - started), quietMs,
    tailRequests: last.httpRequests - first.httpRequests, requests };
}

/** The receipts a closed segment counted, from the activity ring of its final counter read. */
export function requestsInSegment(before, after, activity, startedAt) {
  const start = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
  const items = (activity?.items ?? []).filter(item => item.sequence > before.hostRequests && item.sequence <= after.hostRequests);
  return { items: items.map(item => ({ ...item, ...(Number.isFinite(start) ? { idleOffsetMs: item.receivedAt - start } : {}) })),
    unrecorded: after.hostRequests - before.hostRequests - items.length };
}
