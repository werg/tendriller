// test-cache: never (its inputs are every runner and test file, which the tracer does not follow)
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { KNOWN_UNRUN, testInventory } from '../lib/test-inventory.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('every test file is run by a CI job: none is left out except the known ones, and those only shrink', () => {
  const { tests, run } = testInventory(root);
  assert.ok(tests.length > 400, `found only ${tests.length} test files`);
  // The suites the shards run, the browser job's own files and a Playwright config's testMatch all count
  for (const file of ['scripts/test/perf-gate.test.mjs', 'scripts/test/browser/release-routing.test.mjs', 'runtime/test/updates.spec.ts', 'server/test/boot-hints.public.test.ts'])
    assert.ok(run.has(file), `${file} should count as run`);
  const unrun = tests.filter(file => !run.has(file));
  const unknown = unrun.filter(file => !KNOWN_UNRUN.includes(file));
  assert.deepEqual(unknown, [], 'No CI job runs these test files: add each to a job (scripts/test-browser.mjs for scripts/test/browser/, a suite glob in scripts/test-cache/suites.mjs, or a workflow step), or delete it');
  const settled = KNOWN_UNRUN.filter(file => !unrun.includes(file));
  assert.deepEqual(settled, [], 'These files are run or gone now: remove them from KNOWN_UNRUN (scripts/lib/test-inventory.mjs)');
});

test('the inventory counts a workflow\'s path filters as no run, and a file no runner names as unrun', () => {
  const { run } = testInventory(root);
  // desktop-peers.yml names scripts/test/browser/desktop-*.test.mjs only in its `paths:` filter
  assert.equal(run.has('scripts/test/browser/desktop-wm-e2e.test.mjs'), true, 'run by scripts/test-desktop-peers.mjs');
  for (const file of KNOWN_UNRUN) assert.equal(run.has(file), false, file);
});
