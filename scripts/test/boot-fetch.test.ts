// Boot downloads (docs/tutorial/shared/helpers/boot-fetch.ts): transient failures retry, 404 is final.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBootJson, fetchBootJsonOnce, fetchBootResponse } from '../../docs/tutorial/shared/helpers/boot-fetch.ts';

interface AnswersResult {
  calls: Array<RequestInit | undefined>;
  fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

const answers = (list: Array<Response | Error>): AnswersResult => {
  const calls: Array<RequestInit | undefined> = [];
  return {
    calls,
    fetch: async (_url, init) => {
      calls.push(init);
      const next = list.shift();
      if (next instanceof Error) throw next;
      if (!next) throw new Error('unexpected extra fetch');
      return next;
    },
  };
};

const json = (body: string): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

test('a network error, a 5xx and a truncated body are retried until the configuration arrives', async () => {
  const { calls, fetch } = answers([
    new TypeError('Failed to fetch'),
    new Response('down', { status: 503 }),
    json('{"applicationId":"ab'),
    json('{"applicationId":"ab"}'),
  ]);
  const retries: Array<string | undefined> = [];
  const value = await fetchBootJson('https://page.example/configuration.json', {
    fetch,
    notice: null,
    random: () => 0,
    onRetry: (r: { error: unknown }) => retries.push((r.error as { code?: string }).code),
  });
  assert.deepEqual(value, { applicationId: 'ab' });
  assert.deepEqual(retries, ['host_unreachable', 'host_unavailable', 'host_unavailable']);
  assert.equal(calls[0]?.cache, undefined, 'the first attempt can use the preload');
  assert.ok(calls.slice(1).every((init) => init?.cache === 'reload'), 'retries bypass the HTTP cache');
});

test('a 404 is final and other 4xx are not retried', async () => {
  await assert.rejects(
    fetchBootJson('https://page.example/configuration.json', { fetch: answers([new Response('', { status: 404 })]).fetch, notice: null }),
    { code: 'boot_resource_missing', transient: false },
  );
  await assert.rejects(
    fetchBootResponse('https://page.example/x', {}, { fetch: answers([new Response('', { status: 403 })]).fetch }),
    { code: 'boot_resource_refused', transient: false },
  );
});

test('the Worker attempt fails transiently with a host code the owner retries', async () => {
  await assert.rejects(
    fetchBootJsonOnce('https://page.example/configuration.json', {}, { fetch: answers([new Response('', { status: 502 })]).fetch }),
    { code: 'host_unavailable', transient: true, status: 502 },
  );
});

test('overlap one opening lookup with compilation and refresh the identity on the next call', async () => {
  const { startPageLookup } = await import('../../docs/tutorial/shared/helpers/boot-fetch.ts');
  let calls = 0;
  const lookup = startPageLookup(async () => ++calls);
  assert.equal(calls, 1);
  assert.equal(await lookup(), 1);
  assert.equal(await lookup(), 2);
  const retry = startPageLookup(async () => {
    if (++calls === 3) throw Error('offline');
    return calls;
  });
  await assert.rejects(retry(), /offline/);
  assert.equal(await retry(), 4);
});

test('only same-log unsigned immutable content GETs may reuse the HTTP cache', async () => {
  const { pageRequestCache } = await import('../../docs/tutorial/shared/helpers/boot-fetch.ts');
  const base = 'https://page.test/s/path/';
  const content = base + '_tendril/log/getContent?a=data';
  assert.equal(pageRequestCache(base, content, 'GET'), 'default');
  const cases: ReadonlyArray<readonly [string, string]> = [
    [content, 'POST'],
    [content.replace('/path/', '/other/'), 'GET'],
    [content.replace('page.test', 'example.com'), 'GET'],
    [content.replace('getContent', 'pullAfter'), 'GET'],
  ];
  for (const [url, method] of cases) {
    assert.equal(pageRequestCache(base, url, method), 'no-store');
  }
});

test('repeat public pulls can advance finality without a new notice', async () => {
  const { pageRequestUrl } = await import('../../docs/tutorial/shared/helpers/boot-fetch.ts');
  const base = 'https://room.example/';
  const pull = base + '_tendril/log/pullAfter?a=wire&s=notice.1';
  const route = (url: string, now: number, method = 'GET'): string => pageRequestUrl(base, url, method, now);
  assert.equal(route(pull, 1000), route(pull, 1200), 'peers in one wave share the response');
  assert.notEqual(route(pull, 1000), route(pull, 6000), 'an earlier pull cannot mask the next anchor');
  assert.equal(new URL(route(pull, 6000)).searchParams.get('a'), 'wire');
  for (const url of [pull.split('&')[0], pull.replace('room', 'elsewhere'), pull.replace('pullAfter', 'getContent')]) {
    assert.equal(route(url, 6000), url);
  }
  assert.equal(route(pull, 6000, 'POST'), pull);
});
