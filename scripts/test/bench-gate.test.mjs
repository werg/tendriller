import test from 'node:test';
import assert from 'node:assert/strict';
import { requestSteps } from '../bench/stats.mjs';

test('requests one after the other count as steps, those beside each other as one', () => {
  const row = (start, duration, more = {}) => ({ start, duration, ...more });
  assert.equal(requestSteps([]), 0);
  assert.equal(requestSteps([row(0, 10), row(1, 50), row(2, 9)]), 1, 'three at once are one step');
  // A long poll beside them hides none of the steps; the browser's cache and an open socket cost none
  assert.equal(requestSteps([row(0, 10), row(12, 10), row(5, 500), row(30, 10), row(41, 5, { cached: true }), row(60, null)]), 3);
});
