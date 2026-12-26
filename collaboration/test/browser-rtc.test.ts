import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApplicationWorkerEndpoint } from '@chronolog/peer-session/webrtc';
import {
  BROWSER_RTC_PROTOCOL, checkRtcMessage, createTabRtcEndpoint,
  createWorkerRtcEndpoint, MAX_RTC_MESSAGE_BYTES, startTabRtcHost,
} from '../../session/browser-rtc.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

type Port = ApplicationWorkerEndpoint & EventTarget;

/** Two ends of a message channel. */
function portPair(): [Port, Port] {
  const left = new EventTarget();
  const right = new EventTarget();
  const to = (target: EventTarget) => ({
    postMessage: (data: unknown) => {
      queueMicrotask(() => target.dispatchEvent(new MessageEvent('message', { data })));
    },
  });
  return [fake(Object.assign(left, to(right))) as Port, fake(Object.assign(right, to(left))) as Port];
}

test('opaque binary RTC messages enforce finite bounds and reject cycles/non-plain prototypes', () => {
  checkRtcMessage({ ok: true, bytes: new Uint8Array(1024), list: [1, 'two', null] });
  assert.throws(() => checkRtcMessage(new Uint8Array(MAX_RTC_MESSAGE_BYTES + 1)), /RTC_MESSAGE_LIMIT/);
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  assert.throws(() => checkRtcMessage(cycle), /RTC_MESSAGE_INVALID/);
  assert.throws(() => checkRtcMessage(new Map()), /RTC_MESSAGE_INVALID/);
});

test('1:1 tab RTC host and worker RTC endpoint demultiplex isolated RTC messages and forward network changes', async () => {
  const [left, right] = portPair();

  const stop = new AbortController();
  const leftEp = createTabRtcEndpoint(left, { signal: stop.signal });
  const rightEp = createTabRtcEndpoint(right, { signal: stop.signal });

  const received: unknown[] = [];
  rightEp.addEventListener('message', ({ data }) => received.push(data));
  leftEp.postMessage({ hello: 'rtc' });
  left.postMessage({ protocol: 'other-protocol', type: 'rtc', payload: { ignored: true } });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(received, [{ hello: 'rtc' }]);

  let networkChanges = 0;
  const opener = createWorkerRtcEndpoint(right, { signal: stop.signal, onNetworkChange: () => { networkChanges++; } });
  const host = startTabRtcHost(left, { signal: stop.signal });
  assert.equal(typeof opener.endpoint.postMessage, 'function');
  assert.deepEqual(host.peers(), []);
  left.postMessage({ protocol: BROWSER_RTC_PROTOCOL, type: 'network-change' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(networkChanges, 1);

  await host.close();
  opener.close();
  stop.abort();
});
