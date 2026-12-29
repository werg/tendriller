// How a page session asks its host (session/page-fetch.ts): an answer that never comes is asked for
// again, and one that nobody gives fails instead of holding the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPageFetch, onServiceWait, type ServiceWait } from '../../session/page-fetch.ts';

const at = (step: string) => `https://page.example/_tendril/log/${step}?protocol=8`;
const timings = { slowMs: 15, againMs: [40, 40], giveUpMs: 60, pauseMs: [5, 5] };
type Asked = { url: string; init: RequestInit };
/** A host whose nth answer is `answers[n]` (the last one from then on); `silent` never comes. */
function host(...answers: ('silent' | 'gone' | number | (() => Response))[]) {
  const asked: Asked[] = [];
  const fetch = ((input: string, init: RequestInit = {}) => {
    asked.push({ url: String(input), init });
    const answer = answers[Math.min(asked.length, answers.length) - 1];
    return new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      if (answer === 'gone') reject(new TypeError('Failed to fetch'));
      else if (typeof answer === 'number') resolve(new Response(`answer ${asked.length}`, { status: answer }));
      else if (typeof answer === 'function') resolve(answer());
    });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}
async function waits<T>(run: () => Promise<T>): Promise<{ result: T; said: string[]; all: ServiceWait[] }> {
  const all: ServiceWait[] = [], stop = onServiceWait(wait => { all.push(wait); });
  try { const result = await run(); return { result, said: all.map(w => `${w.step} ${w.state}${w.code ? ` ${w.code}` : ''}`), all }; } finally { stop(); }
}

test('a question whose answer is lost is asked again, past the HTTP cache, and the page is told', async () => {
  for (const step of ['page', 'attest', 'selfAdmit', 'boot', 'keys', 'lockboxPresence', 'pullAfter', 'getContent']) {
    const { fetch, asked } = host('silent', 200);
    const session = new AbortController();
    const { result, said } = await waits(() => createPageFetch({ fetch, signal: session.signal, timings })(at(step), { method: 'GET', cache: 'default' }));
    assert.equal(await result.text(), 'answer 2', step);
    assert.deepEqual(asked.map(a => a.init.cache), ['default', 'no-store'], 'a browser would hold a second cacheable request back until the first has its answer');
    assert.equal(asked[0]!.init.signal?.aborted, true, 'the lost one is given up once another has the answer');
    assert.deepEqual(said, [`${step} slow`, `${step} answered`]);
  }
});

test('a host that never answers fails with a code the page takes as passing, and is said', async () => {
  const { fetch, asked } = host('silent');
  const { said } = await waits(async () => {
    await assert.rejects(createPageFetch({ fetch, timings })(at('keys')), (error: Error & { code?: string }) => error.code === 'host_timeout');
  });
  assert.equal(asked.length, 3);
  assert.deepEqual(said, ['keys slow', 'keys failed host_timeout']);
});

test('an answer that stops half way is asked for again', async () => {
  const half = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('hal')); } }));
  const { fetch, asked } = host(half, 200);
  assert.equal(await (await createPageFetch({ fetch, timings })(at('getContent'))).text(), 'answer 2');
  assert.equal(asked.length, 2);
});

test('a slow answer that keeps arriving is waited for', async () => {
  const drip = () => new Response(new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 8; i++) { await new Promise(resolve => setTimeout(resolve, 20)); controller.enqueue(new TextEncoder().encode(String(i))); }
      controller.close();
    },
  }));
  const { fetch, asked } = host(drip);
  assert.equal(await (await createPageFetch({ fetch, timings })(at('getContent'))).text(), '01234567');
  assert.equal(asked.length, 1);
});

test('a busy host and a dropped connection are asked again; what the host says for good is not', async () => {
  for (const passing of [502, 503, 504, 522, 'gone'] as const) {
    const { fetch, asked } = host(passing, 200);
    assert.equal((await createPageFetch({ fetch, timings })(at('selfAdmit'))).status, 200);
    assert.equal(asked.length, 2, String(passing));
  }
  for (const final of [200, 401, 403, 404, 429, 500]) {
    const { fetch, asked } = host(final);
    assert.equal((await createPageFetch({ fetch, timings })(at('selfAdmit'))).status, final);
    assert.equal(asked.length, 1, String(final));
  }
  const later = host(() => new Response('later', { status: 503, headers: { 'Retry-After': '30' } }));
  assert.equal((await createPageFetch({ fetch: later.fetch, timings })(at('selfAdmit'))).status, 503);
  assert.equal(later.asked.length, 1, 'whoever asked follows a Retry-After');
  const busy = host(503);
  const { result, said } = await waits(() => createPageFetch({ fetch: busy.fetch, timings })(at('selfAdmit')));
  assert.equal(result.status, 503, 'the last refusal is handed on as it came');
  assert.deepEqual([busy.asked.length, said], [3, ['selfAdmit failed http_503']]);
});

test('a write is sent once, and both the caller’s signal and the session’s end any request', async () => {
  for (const step of ['submitEntries', 'putContent', 'openLog', 'publishCheckpoint', 'getContent']) {
    for (const whose of ['caller', 'session'] as const) {
      const { fetch, asked } = host('silent');
      const ends = { caller: new AbortController(), session: new AbortController() };
      const sent = createPageFetch({ fetch, signal: ends.session.signal, timings: { ...timings, againMs: step === 'getContent' ? [500, 500] : timings.againMs } })(at(step), { method: 'POST', signal: ends.caller.signal });
      setTimeout(() => ends[whose].abort(new Error(`${whose} ended`)), 90);
      // The session's signal used to replace the caller's: a call the log service never answered then never ended
      await assert.rejects(sent, { message: `${whose} ended` }, step);
      assert.equal(asked.length, 1);
    }
  }
});

test('a refusal for good is not asked again while its words are late', async () => {
  const stalled = (status: number, headers: Record<string, string> = {}) => () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }), { status, headers });
  for (const refusal of [stalled(403), stalled(429, { 'Retry-After': '120' }), stalled(503, { 'Retry-After': '120' })]) {
    const { fetch, asked } = host(refusal);
    const answer = await createPageFetch({ fetch, timings })(at('page'));
    assert.equal(answer.status, refusal().status);
    assert.equal(answer.headers.get('Retry-After'), refusal().headers.get('Retry-After'));
    assert.equal(asked.length, 1);
  }
  // Also when the question was already asked twice: the other request is given up
  const { fetch, asked } = host('silent', stalled(403));
  assert.equal((await createPageFetch({ fetch, timings })(at('keys'))).status, 403);
  assert.equal(asked.length, 2);
  assert.equal(asked[0]!.init.signal?.aborted, true);
});
