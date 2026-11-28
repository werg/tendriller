// Boot downloads (docs/tutorial/shared/helpers/boot-fetch.mjs): transient failures retry, 404 is final.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBootJson, fetchBootJsonOnce, fetchBootResponse } from '../../docs/tutorial/shared/helpers/boot-fetch.mjs';

const answers = list => { const calls = []; return { calls, fetch: async (url, init) => { calls.push(init); const next = list.shift(); if (next instanceof Error) throw next; return next; } }; };
const json = body => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

test('a network error, a 5xx and a truncated body are retried until the configuration arrives', async () => {
  const { calls, fetch } = answers([new TypeError('Failed to fetch'), new Response('down', { status: 503 }), json('{"applicationId":"ab'), json('{"applicationId":"ab"}')]);
  const retries = [];
  const value = await fetchBootJson('https://page.example/configuration.json', { fetch, notice: null, random: () => 0, onRetry: r => retries.push(r.error.code) });
  assert.deepEqual(value, { applicationId: 'ab' });
  assert.deepEqual(retries, ['host_unreachable', 'host_unavailable', 'host_unavailable']);
  assert.equal(calls[0].cache, undefined, 'the first attempt can use the preload');
  assert.ok(calls.slice(1).every(init => init.cache === 'reload'), 'retries bypass the HTTP cache');
});

test('a 404 is final and other 4xx are not retried', async () => {
  await assert.rejects(fetchBootJson('https://page.example/configuration.json', { fetch: answers([new Response('', { status: 404 })]).fetch, notice: null }), { code: 'boot_resource_missing', transient: false });
  await assert.rejects(fetchBootResponse('https://page.example/x', {}, { fetch: answers([new Response('', { status: 403 })]).fetch }), { code: 'boot_resource_refused', transient: false });
});

test('the Worker attempt fails transiently with a host code the owner retries', async () => {
  await assert.rejects(fetchBootJsonOnce('https://page.example/configuration.json', {}, { fetch: answers([new Response('', { status: 502 })]).fetch }), { code: 'host_unavailable', transient: true, status: 502 });
});
