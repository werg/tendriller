// The release check of scripts/bench/compare.mjs (`--gate`): runs measured in turns, run i of one
// side next to run i of the other. A machine's noise alone is not red; a slower candidate is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gate, gateSummary } from '../bench/compare.ts';

interface SideOptions {
  slower?: number;
  requests?: number;
  scenarios?: string[];
}

interface BenchRun {
  metrics: {
    dataRendered: number;
    usable: number;
    canAuthor: number;
    requests: number;
  };
}

interface BenchScenarioResult {
  runs?: BenchRun[];
  error?: string;
}

interface BenchSide {
  options?: { scenarios: string[] };
  scenarios?: Record<string, BenchScenarioResult>;
}

/** A repeatable stream of numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

/** Result of one side: 30 cold loads whose machine drifts (shared by both sides) and jitters (its own). */
function side(seed: number, { slower = 1, requests = 180, scenarios = ['cold'] }: SideOptions = {}): BenchSide {
  const jitter = random(seed);
  const drift = random(7);
  const runs: BenchRun[] = Array.from({ length: 30 }, () => {
    const ms = (1500 + drift() * 900) * (0.92 + jitter() * 0.16) * slower;
    return { metrics: { dataRendered: ms, usable: ms, canAuthor: ms * 0.95, requests } };
  });
  return {
    options: { scenarios: ['cold'] },
    scenarios: Object.fromEntries(scenarios.map((name) => [name, { runs }])),
  };
}

type GateOutcome = ReturnType<typeof gate>;
type GateRow = GateOutcome['rows'][number];

const row = (outcome: GateOutcome, metric: string): GateRow =>
  outcome.rows.find((item) => item.scenario === 'cold' && item.metric === metric) as GateRow;

test('the same release measured twice is not red, however noisy the machine', () => {
  const outcome = gate([side(1)], [side(2)]);
  assert.equal(outcome.red, false, gateSummary(outcome));
  assert.equal(row(outcome, 'dataRendered').n, 30);
});

test('a candidate 10 percent slower is red on the times, not on the requests', () => {
  const outcome = gate([side(1)], [side(2, { slower: 1.1 })]);
  assert.equal(outcome.red, true);
  assert.equal(row(outcome, 'dataRendered').verdict, 'SLOWER', gateSummary(outcome));
  assert.equal(row(outcome, 'requests').red, false);
});

test('a candidate that sends more requests is red', () => {
  const outcome = gate([side(1)], [side(1, { requests: 200 })]);
  assert.equal(row(outcome, 'requests').red, true);
  assert.equal(row(outcome, 'dataRendered').red, false);
});

test('a scenario only the live release cannot run is reported, one the candidate cannot run is red', () => {
  const nothing = side(2, { scenarios: [] });
  const failed: BenchSide = { ...side(2), scenarios: { cold: { error: 'timed out' } } };
  const old = gate([nothing, side(1)], [side(2), side(2)]);
  assert.equal(old.red, false, gateSummary(old));
  assert.equal(row(gate([nothing], [side(2)]), '-').verdict, 'the live release cannot run it');
  assert.equal(gate([side(1)], [failed]).red, true);
});

test('nothing measured on either side is not a pass', () => {
  assert.equal(gate([{}], [{ options: { scenarios: ['cold'] }, scenarios: {} }]).red, true);
});

test('a download that moves from a Worker to the document is not more bytes; more bytes in all are', () => {
  const measured = (transferBytes: number, requestBytes: number) => ({
    options: { scenarios: ['cold'] },
    scenarios: { cold: { runs: Array.from({ length: 8 }, () => ({ metrics: { transferBytes, requestBytes } })) } },
  });
  assert.equal(gate([measured(1_000_000, 2_000_000)], [measured(1_400_000, 1_900_000)]).red, false);
  assert.equal(gate([measured(1_000_000, 2_000_000)], [measured(1_000_000, 2_400_000)]).red, true);
});
