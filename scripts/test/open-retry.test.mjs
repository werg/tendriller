// Automatic retry of a failed browser-owner open: which failures retry, and how long to wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenWatchdog, openBrowserOwner, openRetryDelay, transientOpenError } from '../../session/browser.mjs';
import { startOpenHeartbeat } from '../../session/worker.mjs';
import { fake } from './helpers/fake.mjs';

const coded = (code, message = code) => Object.assign(new Error(message), { code });

test('network, timeout, 429 and 5xx open failures retry; sign-in, removal, missing pages and local storage do not', () => {
  for (const error of [
    coded('host_unreachable'), coded('host_timeout'), coded('host_unavailable', 'Host request failed (503)'), coded('rate_limited'),
    coded('BOOT_TIMEOUT'), coded('OWNER_UNREACHABLE'), coded('WORKER_LOAD_FAILED'), new TypeError('Failed to fetch'),
    coded('Failed to load WASM (502)'), Object.assign(new Error('x'), { status: 504 }),
  ]) assert.equal(transientOpenError(error), true, error.message);
  for (const error of [
    coded('session_expired'), coded('disabled', 'This page is unavailable (403)'), coded('not_found', 'No such page (404)'),
    coded('AUTHORITY_CACHE_MISSING'), coded('OWNER_STORAGE_UNSUPPORTED'), coded('QuotaExceededError'), coded('APPLICATION_ID_REQUIRED'),
    Object.assign(new Error('x'), { status: 401 }), new Error('Unexpected token < in JSON'),
  ]) assert.equal(transientOpenError(error), false, error.message);
});

test('retry waits double from about 1 s to 30 s with jitter, and never undercut Retry-After', () => {
  const low = () => 0, high = () => 0.999999;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 12].map(attempt => openRetryDelay(attempt, null, high)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(openRetryDelay(1, null, low), 500);
  assert.equal(openRetryDelay(6, null, low), 15000);
  assert.equal(openRetryDelay(1, Object.assign(coded('rate_limited'), { retryAfterMs: 12_000 }), low), 12000);
  assert.equal(openRetryDelay(1, coded('host_unavailable', 'Host request failed (503) Retry after 9 s.'), low), 9000, 'Retry-After survives the Worker boundary in the message');
  assert.equal(openRetryDelay(6, Object.assign(coded('rate_limited'), { retryAfterMs: 2_000 }), high), 30000);
});

test('the open watchdog gives up only on silence: beats keep it waiting, one silent stretch fails it once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let silent = 0;
  const watchdog = createOpenWatchdog({ silenceMs: 30_000, onSilent: () => silent++ });
  for (let i = 0; i < 20; i++) { t.mock.timers.tick(25_000); watchdog.beat(); }
  assert.equal(silent, 0, 'eight minutes of beats 25 s apart never time out');
  t.mock.timers.tick(30_000);
  assert.equal(silent, 1);
  watchdog.beat(); t.mock.timers.tick(60_000);
  assert.equal(silent, 1, 'a watchdog that fired stays fired');
  const stopped = createOpenWatchdog({ silenceMs: 1_000, onSilent: () => silent++ });
  stopped.stop(); t.mock.timers.tick(5_000);
  assert.equal(silent, 1);
});

test('the Worker heartbeat posts its elapsed time until stopped, and stops by itself at its limit', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 0;
  const posted = [];
  const stop = startOpenHeartbeat(value => posted.push(value), { intervalMs: 5_000, limitMs: 12_000, now: () => clock });
  for (let i = 0; i < 4; i++) { clock += 5_000; t.mock.timers.tick(5_000); }
  assert.deepEqual(posted.map(p => [p.type, p.elapsedMs]), [['alive', 5_000], ['alive', 10_000]]);
  stop();
  const again = [], stopAgain = startOpenHeartbeat(value => again.push(value), { intervalMs: 5_000, now: () => clock });
  stopAgain(); t.mock.timers.tick(20_000);
  assert.deepEqual(again, []);
});

/** A prestarted Worker stand-in: answers `boot` with heartbeats for `aliveMs`, then goes silent; never opens. */
function slowWorker({ beatMs, aliveMs }) {
  const worker = Object.assign(new EventTarget(), {
    posted: /** @type {unknown[]} */ ([]), stop: /** @type {(() => void) | undefined} */ (undefined), terminate: () => {},
    postMessage: (/** @type {{ type?: string, id?: unknown } | undefined} */ _message) => {},
  });
  worker.postMessage = message => {
    worker.posted.push(message?.type);
    if (message?.type === 'retire') { queueMicrotask(() => worker.dispatchEvent(new MessageEvent('message', { data: { protocol: 'tendriller/tab-owner', type: 'retired', id: message.id } }))); return; }
    if (message?.type !== 'boot') return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > aliveMs) { clearInterval(timer); return; }
      worker.dispatchEvent(new MessageEvent('message', { data: { protocol: 'tendriller/tab-owner', type: 'alive', elapsedMs: Date.now() - started } }));
    }, beatMs);
    worker.stop = () => clearInterval(timer);
  };
  worker.terminate = () => worker.stop?.();
  return worker;
}

test('opening waits for a Worker that keeps answering past timeoutMs, and fails with BOOT_TIMEOUT only once it goes silent', async () => {
  const worker = slowWorker({ beatMs: 40, aliveMs: 900 });
  const progress = [];
  const started = Date.now();
  await assert.rejects(openBrowserOwner({
    workerUrl: 'https://page.example/worker.mjs', profileId: 'p', applicationId: 'a'.repeat(64), retry: false,
    timeoutMs: 200, runtime: { takeWorker: () => /** @type {typeof fake<Worker>} */ (fake)(worker) }, onProgress: value => progress.push(value.elapsedMs),
  }), (/** @type {Error & { code?: string }} */ error) => error?.code === 'BOOT_TIMEOUT');
  const elapsed = Date.now() - started;
  worker.stop?.();
  assert.ok(elapsed >= 900, `a Worker still answering was not cut off at timeoutMs (gave up after ${elapsed} ms)`);
  assert.ok(elapsed < 2_000, `a silent Worker was given up about timeoutMs after its last answer (${elapsed} ms)`);
  assert.deepEqual(worker.posted, ['boot', 'retire'], 'the silent Worker was retired, after one boot');
  assert.ok(progress.length >= 10, `each heartbeat reported progress (${progress.length})`);
});

test('a tab without WebRTC tells its Worker so (`rtc: false`): the page session then opens no peer mesh', async () => {
  const boots = async options => {
    const worker = slowWorker({ beatMs: 20, aliveMs: 0 });
    const sent = [];
    const post = worker.postMessage;
    worker.postMessage = message => { if (message?.type === 'boot') sent.push(message); post(message); };
    await openBrowserOwner({ workerUrl: 'https://page.example/worker.mjs', profileId: 'p', applicationId: 'a'.repeat(64), retry: false,
      timeoutMs: 100, runtime: { takeWorker: () => /** @type {typeof fake<Worker>} */ (fake)(worker) }, configuration: { applicationId: 'a'.repeat(64) }, ...options }).catch(() => {});
    worker.stop?.();
    return sent.map(message => message.configuration);
  };
  // Node has no RTCPeerConnection: a tab like that
  assert.equal(typeof globalThis.RTCPeerConnection, 'undefined');
  assert.deepEqual(await boots({}), [{ applicationId: 'a'.repeat(64), rtc: false }]);
  // A tab that can connect peers hands its configuration over unchanged
  assert.deepEqual(await boots({ createPeerConnection: () => ({}) }), [{ applicationId: 'a'.repeat(64) }]);
});
