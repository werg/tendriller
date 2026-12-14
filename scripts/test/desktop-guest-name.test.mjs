import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guestName } from '../../docs/tutorial/templates/desktop/guest-name.mjs';

test('a visitor without an account gets a stable adjective-animal name from its key alias', () => {
  assert.equal(guestName('003f'), 'Calm Otter 3f');
  assert.equal(guestName('ffA0'), 'Witty Moose a0');
  assert.equal(guestName('7b12'), guestName('7B12'), 'the same key gives the same name');
  // One-to-one with the alias: all 65,536 aliases get distinct names
  const names = new Set();
  for (let n = 0; n < 0x10000; n++) names.add(guestName(n.toString(16).padStart(4, '0')));
  assert.equal(names.size, 0x10000);
  for (const name of names) assert.ok(name.length <= 16, name);
  for (const bad of [undefined, '', 'abc', 'abcde', 'zz12']) assert.equal(guestName(bad), null);
});
