// test-cache: never (its inputs are every runner and test file, which the tracer does not follow)
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { KNOWN_UNRUN, testInventory } from '../lib/test-inventory.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('every test file is run by a CI job: none is left out except the known ones', () => {
  const { tests, run } = testInventory(root);
  // The suites the shards run, the browser job's own files and a Playwright config's testMatch all count
  for (const file of ['scripts/test/perf-gate.test.mjs', 'scripts/test/browser/release-routing.test.mjs', 'runtime/test/updates.spec.ts', 'server/test/boot-hints.public.test.ts'])
    assert.ok(run.has(file), `${file} should count as run`);
  const unrun = tests.filter(file => !run.has(file));
  const unknown = unrun.filter(file => !KNOWN_UNRUN.includes(file));
  assert.deepEqual(unknown, [], 'No CI job runs these test files: add each to a job (scripts/test-browser.mjs for scripts/test/browser/, a suite glob in scripts/test-cache/suites.mjs, or a workflow step), or delete it');
});
