import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex, hmacSha256, serverSentEventParser, serverSentEvents } from '../codec.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);

test('hmacSha256 gives the code of RFC 4231, test case 2', async () => {
  assert.equal(
    bytesToHex(await hmacSha256(utf8('Jefe'), utf8('what do ya want for nothing?'))),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );
});

test('hmacSha256 refuses a text, whose letters would all count as 0', async () => {
  for (const [key, message] of [[utf8('key'), 'session-a'], ['key', utf8('session-a')]] as const) {
    await assert.rejects(hmacSha256(key as unknown as Uint8Array, message as unknown as Uint8Array), /takes bytes/u);
  }
});

test('server-sent events come out whole however the bytes are cut', () => {
  const text = ': hello\n\nevent: delta\r\ndata: {"text":"Grüße"}\r\n\r\ndata: one\ndata:two\n\nid: 7\nevent: done\ndata: {}\n\nevent: done\ndata: cut off';
  const expected = [{ event: 'delta', data: '{"text":"Grüße"}' }, { event: 'message', data: 'one\ntwo' }, { event: 'done', data: '{}' }];
  const bytes = utf8(text);
  for (const size of [1, 2, 3, 7, bytes.length]) {
    const parse = serverSentEventParser(), events = [];
    for (let at = 0; at < bytes.length; at += size) events.push(...parse(bytes.subarray(at, at + size)));
    assert.deepEqual(events, expected, `chunks of ${size}`);
  }
});

test('a reader that stops early cancels the event stream', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(utf8('data: more\n\n')); },
    cancel() { cancelled = true; },
  });
  for await (const { data } of serverSentEvents(body)) { assert.equal(data, 'more'); break; }
  assert.equal(cancelled, true);
});
