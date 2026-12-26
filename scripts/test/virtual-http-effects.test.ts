import assert from 'node:assert/strict';
import { test } from 'node:test';
import { virtualHttpEffect, matchesVirtualHttpEffect, virtualReceipt } from '../../docs/tutorial/shared/helpers/virtual-http-effects.ts';
import { fake } from './helpers/fake.ts';

const proc = (request: Record<string, unknown>) => fake<Parameters<typeof virtualHttpEffect>[0]>({
  pid: '7', incarnation: 1, status: 'running',
  frame: { format: 'chronolog-virtual-http/v1', request },
});
const request = (body: string) => ({ id: 'req-1', method: 'POST', url: 'http://llm.local/v1/chat/completions', body });

// `canonicalJson`'s second argument is the byte cap, not a limits object. The helper passed its
// `{ maxBytes, maxNodes, maxDepth }` record, which no byte count is ever greater than, so the
// 32 KiB cap on a request and on a receipt's response was never applied.
test('a virtual HTTP request within 32 KiB is an effect, and a larger one is not', async () => {
  const effect = await virtualHttpEffect(proc(request('x'.repeat(30 * 1024))));
  assert.ok(effect);
  assert.equal(effect.pid, '7');
  assert.equal(effect.request.id, 'req-1');
  assert.equal(matchesVirtualHttpEffect(proc(request('x'.repeat(30 * 1024))), effect), true);

  assert.equal(await virtualHttpEffect(proc(request('x'.repeat(40 * 1024)))), null);
});

test('a receipt for a response over 32 KiB is refused, one within it is digested', async () => {
  const effect = await virtualHttpEffect(proc(request('hello')));
  assert.ok(effect);
  const small = await virtualReceipt(effect, { type: 'http_response', id: 'req-1', status: 200, body: 'ok' }, 'claim-1');
  assert.match(small.receiptDigest, /^[0-9a-f]{64}$/u);
  await assert.rejects(virtualReceipt(effect, { type: 'http_response', id: 'req-1', status: 200, body: 'x'.repeat(40 * 1024) }, 'claim-1'), /PAYLOAD_TOO_LARGE/u);
});
