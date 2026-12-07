import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { jsonText } from '../lib/cli.mjs';

const cliSource = readFileSync(fileURLToPath(new URL('../lib/cli.mjs', import.meta.url)), 'utf8');

test('every command result prints as JSON, including nothing and big integers', () => {
  for (const value of [undefined, null, 0, '', [], {}, { at: 2n ** 70n, nested: [undefined, 1n] }]) {
    assert.doesNotThrow(() => JSON.parse(jsonText(value)), `jsonText(${String(value)})`);
    assert.doesNotThrow(() => JSON.parse(jsonText(value, true)));
  }
  assert.equal(jsonText(undefined), 'null');
});

test('command results reach stdout only through jsonText', () => {
  const writes = [...cliSource.matchAll(/process\.stdout\.write\(([^\n]*)/g)].map(match => match[1]);
  assert.ok(writes.length >= 1);
  for (const write of writes) assert.match(write, /^jsonText\(/, `stdout write that bypasses jsonText: ${write}`);
  const logs = [...cliSource.matchAll(/console\.log\(([^)\n]*)\)/g)].map(match => match[1]);
  assert.deepEqual(logs.filter(arg => arg !== 'usage'), [], 'console.log may print only the help text');
});

