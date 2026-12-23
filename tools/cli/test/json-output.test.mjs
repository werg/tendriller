import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jsonText } from '../lib/cli.mjs';

test('every command result prints as JSON, including nothing and big integers', () => {
  for (const value of [undefined, null, 0, '', [], {}, { at: 2n ** 70n, nested: [undefined, 1n] }]) {
    assert.doesNotThrow(() => JSON.parse(jsonText(value)), `jsonText(${String(value)})`);
    assert.doesNotThrow(() => JSON.parse(jsonText(value, true)));
  }
  assert.equal(jsonText(undefined), 'null');
});
