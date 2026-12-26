import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { budgetsFrom, check } from '../bench/gate.ts';
import { requestSteps, type WaterfallRow } from '../bench/stats.ts';

test('requests one after the other count as steps, those beside each other as one', () => {
  const row = (start: number, duration: number | null, more: Omit<WaterfallRow, 'start' | 'duration'> = {}): WaterfallRow =>
    ({ start, duration: duration as number, ...more });
  assert.equal(requestSteps([]), 0);
  assert.equal(requestSteps([row(0, 10), row(1, 50), row(2, 9)]), 1, 'three at once are one step');
  // A long poll beside them hides none of the steps; the browser's cache and an open socket cost none
  assert.equal(requestSteps([row(0, 10), row(12, 10), row(5, 500), row(30, 10), row(41, 5, { cached: true }), row(60, null)]), 3);
});

test('the phone-sized large page reports its CBOR calls without a budget; other counts and scenarios keep theirs', () => {
  const counters = {
    'cbor.encode': { n: 5, median: 900, max: 900 },
    'cbor.decode': { n: 5, median: 900, max: 900 },
    'fold.rebuild:app': { n: 5, median: 9, max: 9 },
  };
  const failed = (name: string): string[] =>
    check(
      { scenarios: { [name]: { summary: {}, counters } } },
      { newCounterAllowance: 50, scenarios: { [name]: { times: {}, counters: { 'fold.rebuild:app': 2 } } } },
    )
      .filter((row) => row.enforced && !row.ok)
      .map((row) => row.metric);
  assert.deepEqual(failed('large-phone'), ['fold.rebuild:app']);
  assert.deepEqual(failed('large'), ['cbor.encode', 'cbor.decode', 'fold.rebuild:app']);
  const rewritten = budgetsFrom(
    { options: { large: {} }, scenarios: { 'large-phone': { summary: {}, counters } } },
    { scenarios: ['large-phone'] },
  );
  assert.deepEqual(Object.keys(rewritten.scenarios['large-phone']?.counters ?? {}), ['fold.rebuild:app']);
});

test('entries named twice in one opening break no limit, in most of them they do', () => {
  const failed = (median: number): string[] =>
    check(
      { scenarios: { 'solo-join': { summary: {}, counters: { noticeTag: { n: 5, median, max: 76 } } } } },
      { newCounterAllowance: 50, scenarios: { 'solo-join': { times: {}, counters: { noticeTag: 59 } } } },
    )
      .filter((row) => row.enforced && !row.ok)
      .map((row) => row.metric);
  assert.deepEqual(failed(28), []);
  assert.deepEqual(failed(60), ['noticeTag']);
});

test('a lone joining device is held to the requests and pulls it may wait for; the marks it is handed have no limit', () => {
  const budgets = JSON.parse(readFileSync(new URL('../bench/budgets.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  const own = { ...budgets, pinnedCounters: {}, scenarios: { 'solo-join': { times: {}, counters: {} } } };
  const failed = (counts: Record<string, number>): string[] =>
    check(
      {
        scenarios: {
          'solo-join': {
            summary: Object.fromEntries(Object.entries(counts).map(([metric, max]) => [metric, { n: 5, median: max, max: max + 1 }])),
            counters: { 'anchor.statement.hashed': { max: 500 } },
          },
        },
      },
      own,
    )
      .filter((row) => row.enforced && !row.ok)
      .map((row) => row.metric);
  assert.deepEqual(failed({ logRequestsUntilWritable: 15, pullsUntilOpened: 2 }), [], 'the middle run counts, not a later one');
  assert.deepEqual(failed({ logRequestsUntilWritable: 16, pullsUntilOpened: 3 }), ['logRequestsUntilWritable', 'pullsUntilOpened']);
  assert.deepEqual(failed({ logRequestsUntilWritable: 15 }), ['pullsUntilOpened'], 'a count that is missing fails');
});
