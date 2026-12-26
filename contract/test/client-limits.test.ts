// The agent client goes on by itself when the host refuses a request for coming too soon, and only
// then: nothing else is sent twice.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentClient } from '../client.ts';

const page = 'abcdefghijkl';
const refused = (code: string, retryAfter: number): Response =>
  new Response(JSON.stringify({ error: { code, message: code } }), {
    status: 429,
    headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) },
  });
const ok = (): Response => Response.json({ ok: true });

/** A page client whose host gives `answers` in turn; `sent` lists what reached it. */
function host(...answers: (Response | Error)[]) {
  const sent: { url: string; body: BodyInit | null | undefined }[] = [];
  const client = createAgentClient({ service: 'https://tendriller.example', token: `ta_${'a'.repeat(32)}` }, {
    fetch: async (url, init) => {
      sent.push({ url: String(url), body: init?.body });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer!;
    },
  });
  return { sent, page: client.page(page) };
}

test('a refused request is sent again once its Retry-After has passed', async () => {
  const { sent, page: client } = host(refused('read_budget_exhausted', 1), ok());
  const started = Date.now();
  assert.deepEqual(await client.request('/log/assets', { method: 'POST', body: { have: [] } }), { ok: true });
  assert.ok(Date.now() - started >= 990);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
});

test('a long wait, another kind of refusal and a failed connection go to the caller', async () => {
  for (const [answer, code] of [[refused('read_budget_exhausted', 600), 'read_budget_exhausted'], [refused('link_limit', 1), 'link_limit']] as const) {
    const { sent, page: client } = host(answer, ok());
    await assert.rejects(client.request('/log/assets', { method: 'POST', body: {} }), { code });
    assert.equal(sent.length, 1);
  }
  const { sent, page: client } = host(new TypeError('fetch failed'), ok());
  await assert.rejects(client.request('/log/assets', { method: 'POST', body: {} }), /fetch failed/);
  assert.equal(sent.length, 1);
});

test('a caller that stops waiting sends nothing more', async () => {
  const { sent, page: client } = host(refused('write_budget_exhausted', 30), ok());
  const stop = new AbortController();
  const waiting = client.request('/log/assets', { method: 'POST', body: {}, signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(sent.length, 1);
});
