// Automatic retry of a failed browser-owner open: which failures retry, and how long to wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openRetryDelay, transientOpenError } from '../../session/browser.mjs';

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
