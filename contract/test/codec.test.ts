import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToHex, hmacSha256 } from '../codec.ts';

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
