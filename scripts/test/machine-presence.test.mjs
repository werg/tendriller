// A machine's live report says how long it counts as live, and the hub page believes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectHub, machineLiveMs } from '../../docs/tutorial/shared/helpers/project-hub.mjs';

/** What `machines.stream` sends: the frame's payload and its own lifetime. */
async function reportOf(/** @type {{ ttlMs?: number }} */ options) {
  /** @type {{ payload: { ttlMs?: number }, ttlMs: number | undefined }[]} */
  const sent = [];
  const hub = createProjectHub({
    command: async () => null, query: async () => ({ value: null }), identity: { publicKey: 'a'.repeat(64) },
    signals: { send: (_topic, payload, frame) => { sent.push({ payload: /** @type {{ ttlMs?: number }} */ (payload), ttlMs: frame?.ttlMs }); } },
  });
  assert.equal(await hub.machines.stream('m1', { cpuPct: 5 }, options), true);
  return sent[0];
}

test('a report carries its lifetime to the reader, and its frame stays within what a signal may live', async () => {
  const usual = await reportOf({});
  assert.deepEqual([machineLiveMs(usual.payload), usual.ttlMs], [60_000, 60_000]);
  // A runner that scans every minute counts as live for three; Chronolog refuses a frame over 120 s
  const slow = await reportOf({ ttlMs: 180_000 });
  assert.deepEqual([machineLiveMs(slow.payload), slow.ttlMs], [180_000, 120_000]);
});

test('a report that names no usable lifetime counts as live for the usual minute, and none for more than five', () => {
  assert.equal(machineLiveMs({}), 60_000);
  assert.equal(machineLiveMs({ ttlMs: 'soon' }), 60_000);
  assert.equal(machineLiveMs({ ttlMs: 10 ** 9 }), 300_000);
});
