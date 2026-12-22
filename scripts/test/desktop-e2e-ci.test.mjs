// The Desktop e2e matrix in CI passes a variant only on positive evidence (scripts/desktop-e2e-ci.mjs):
// its summary exists, nothing failed or was skipped, every declared test passed, and the scenario
// that ran is the variant's own. The workflow's matrix is the module's list.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  declaredTests, failedStage, failureOf, parseTap, renderSummary, runEnvironment, runVariant, STAGES, VARIANTS, verdict,
} from '../desktop-e2e-ci.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = path => readFileSync(join(root, path), 'utf8');
const tap = (over = {}) => ({ tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0, passed: ['the scenario'], ...over });
const judge = (over = {}) => verdict({ exit: 0, tap: tap(), declared: 1, scenario: 'the scenario', ...over });

test('a variant passes only when every declared test passed, cleanly, in the scenario it names', () => {
  assert.deepEqual(judge(), { ok: true, reason: '1 of 1 declared tests passed' });
  /** @type {Record<string, [any, RegExp]>} */
  const refused = {
    'a run killed by a signal': [{ signal: 'SIGKILL', exit: null }, /killed by SIGKILL/u],
    'a test file that declares no test': [{ declared: 0 }, /declares no test/u],
    'a run with no TAP summary': [{ tap: null, exit: 0 }, /no TAP summary/u],
    'a skipped test': [{ tap: tap({ skipped: 1, pass: 0 }) }, /1 skipped/u],
    'a todo test': [{ tap: tap({ todo: 1 }) }, /1 todo/u],
    'a cancelled test': [{ tap: tap({ cancelled: 1, pass: 0 }) }, /1 cancelled/u],
    'a failed test': [{ tap: tap({ fail: 1, pass: 0 }), exit: 1 }, /1 fail/u],
    'fewer tests passing than declared': [{ declared: 10, tap: tap({ tests: 9, pass: 9 }) }, /9 passed of 10 declared/u],
    'more tests passing than declared': [{ declared: 1, tap: tap({ tests: 2, pass: 2 }) }, /2 passed of 1 declared/u],
    'another scenario passing in its place': [{ tap: tap({ passed: ['Desktop WM E2E private shell'] }) }, /no passing test named "the scenario"/u],
    'a clean summary of a process that still exited non-zero': [{ exit: 1 }, /exited 1/u],
  };
  for (const [what, [over, reason]] of Object.entries(refused)) {
    const result = judge(over);
    assert.equal(result.ok, false, `${what} is not a pass`);
    assert.match(result.reason, reason, what);
  }
  assert.equal(judge({ scenario: null, tap: tap({ passed: [] }) }).ok, true, 'a file whose tests are not one named scenario needs no name');
});

test("node:test's TAP output is read for its summary and the tests that passed", t => {
  const dir = tempDir(t, 'desktop-e2e-ci-');
  const file = join(dir, 'sample.test.mjs');
  const run = source => {
    writeFileSync(file, `import test from 'node:test';\n${source}`);
    // Run as a test runner of its own, not as a subtest of this one (NODE_TEST_CONTEXT makes a child report to its parent)
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { encoding: 'utf8', env });
    return parseTap(stdout);
  };
  const clean = run("test('first', () => {});\ntest('second: with a colon', () => {});");
  assert.deepEqual(clean, { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0, passed: ['first', 'second: with a colon'] });
  const mixed = /** @type {any} */ (run("test('ok', () => {});\ntest('later', { skip: true }, () => {});\ntest('wip', { todo: true }, () => {});\ntest('bad', () => { throw new Error('no'); });"));
  assert.equal(mixed.fail, 1);
  assert.equal(mixed.skipped, 1);
  assert.equal(mixed.todo, 1);
  assert.equal(verdict({ exit: 1, tap: mixed, declared: 4 }).ok, false, 'a mixed run is not a pass');
  assert.equal(parseTap('TAP version 13\nok 1 - cut off'), null, 'output that ends before its summary has none');
});

test('the matrix lists exactly the variants the workflow runs, each reading a flag its test file reads', () => {
  const workflow = read('.github/workflows/desktop-e2e.yml');
  const listed = /^\s*variant: \[([^\]]+)\]\s*$/mu.exec(workflow)?.[1].split(',').map(name => name.trim());
  assert.deepEqual(listed, Object.keys(VARIANTS), 'the workflow matrix and VARIANTS agree, in order');
  const wm = read('scripts/test/browser/desktop-wm-e2e.test.mjs');
  for (const [name, variant] of Object.entries(VARIANTS)) {
    const source = read(variant.file);
    assert.ok(declaredTests(source) >= 1, `${name}: ${variant.file} declares a test`);
    assert.equal(Object.keys(variant.env).length <= 1, true, `${name}: at most one flag, which is all the test reads`);
    for (const flag of Object.keys(variant.env)) {
      assert.ok(source.includes(`process.env.${flag} === '1'`), `${name}: ${variant.file} reads ${flag} as '1'`);
    }
    if (variant.scenario) assert.ok(wm.replaceAll("\\'", "'").includes(variant.scenario), `${name}: the test file names the scenario "${variant.scenario}"`);
    assert.equal(variant.file === 'scripts/test/browser/desktop-wm-e2e.test.mjs', variant.scenario !== null, `${name}: the e2e file's scenarios are named, the layout file's tests are not`);
  }
  assert.equal(declaredTests(wm), 1, 'one scenario per run: each flag selects one of the file\'s scenarios');
  assert.equal(new Set(Object.values(VARIANTS).map(variant => variant.scenario).filter(Boolean)).size, Object.keys(VARIANTS).length - 1, 'every variant runs a different scenario');
});

test("a job's workflow steps use the ids the report names, in order", () => {
  const workflow = read('.github/workflows/desktop-e2e.yml');
  const ids = [...workflow.matchAll(/^\s+id: ([\w-]+)\s*$/gmu)].map(match => match[1]);
  for (const [id] of STAGES) assert.ok(ids.includes(id), `a step has the id ${id}`);
  assert.deepEqual(ids.filter(id => STAGES.some(([stage]) => stage === id)), STAGES.map(([id]) => id), 'in the order the report searches them');
  assert.match(workflow, /desktop-e2e-ci\.mjs run --variant \$\{\{ matrix\.variant \}\}/u, 'the run step runs the module with the matrix variant');
  assert.match(workflow, /fail-fast: false/u, 'one failing variant does not cancel the others');
});

test('a failure is attributed to the scenario step it stopped in, or to the workflow step that broke', () => {
  const named = '[desktop +61.0 s] start the packed host…\n[desktop +90.2 s] start the packed host: done in 29.2 s\nFailed at step "kick Bob": locator timed out\nagent events:';
  assert.deepEqual(failureOf(named), { step: 'kick Bob', message: 'locator timed out' }, "the scenario's own line");
  const stalled = '[desktop +1.0 s] unpack the engine…\n[desktop +2.0 s] unpack the engine: done in 1.0 s\n[desktop +3.0 s] open the desktop…\n[desktop +33.0 s] … still open the desktop (30 s of at most 60 s)\n✖ Desktop WM E2E (900000ms)';
  assert.deepEqual(failureOf(stalled), { step: 'open the desktop', message: 'test failed: Desktop WM E2E' }, 'the step that began and never ended');
  assert.deepEqual(failureOf('nothing useful'), { step: null, message: '' });

  const steps = { node: { outcome: 'success' }, artifacts: { outcome: 'success' }, install: { outcome: 'failure' }, playwright: { outcome: 'skipped' } };
  assert.deepEqual(failedStage(steps), { id: 'install', label: 'npm ci', outcome: 'failure' });
  assert.equal(failedStage({ node: { outcome: 'success' } }), null);
  assert.deepEqual(failedStage({ node: { outcome: 'success' }, artifacts: { outcome: 'cancelled' } })?.outcome, 'cancelled');
});

test('the matrix summary fails on any variant that failed, never reported, or is not in the matrix', () => {
  const names = Object.keys(VARIANTS);
  const passing = names.map(variant => ({ variant, ok: true, reason: '1 of 1 declared tests passed' }));
  const all = renderSummary(passing);
  assert.equal(all.ok, true);
  assert.match(all.markdown, new RegExp(`All ${names.length} variants passed`, 'u'));

  const missing = renderSummary(passing.slice(1));
  assert.equal(missing.ok, false, 'a variant with no result is a failure, not a gap');
  assert.match(missing.markdown, new RegExp(`\\| ${names[0]} \\| ❌ missing`, 'u'));

  const failed = renderSummary(passing.map((result, i) => i === 2 ? { ...result, ok: false, reason: '1 fail', step: 'kick Bob', message: 'timed out', stage: { label: 'run the scenario' } } : result));
  assert.equal(failed.ok, false);
  assert.match(failed.markdown, /❌ failed \| run the scenario \| kick Bob \| 1 fail: timed out/u, 'which step, and what happened');
  assert.match(failed.failures.join(), new RegExp(`${names[2]}: run the scenario at "kick Bob"`, 'u'));

  assert.equal(renderSummary(passing, names, 'cancelled').ok, false, 'a matrix job that did not succeed fails the summary though its results are clean');
  assert.equal(renderSummary([...passing, { variant: 'extra', ok: true, reason: '' }]).ok, false, 'a result for a variant the matrix does not declare');
  assert.equal(renderSummary([]).ok, false, 'no results at all');
});

test("a run's environment holds its one flag, its evidence directories and no other DESKTOP_ flag", () => {
  const base = { PATH: '/bin', DESKTOP_CHESS: '1', DESKTOP_MOBILE: '1', DESKTOP_E2E_PORT: '9000', DESKTOP_TEST_SESSION: 's', TENDRIL_SANDBOX_ROOT: '/elsewhere', TENDRIL_SANDBOX_WASM_DIR: '/wasm', TENDRIL_SCREENSHOTS: '/old' };
  const env = runEnvironment('notebook', '/out', base);
  assert.deepEqual(Object.keys(env).filter(key => key.startsWith('DESKTOP_')).sort(), ['DESKTOP_E2E_PORT', 'DESKTOP_EVIDENCE', 'DESKTOP_NOTEBOOK', 'DESKTOP_TEST_SESSION']);
  assert.equal(env.DESKTOP_NOTEBOOK, '1');
  assert.equal(env.DESKTOP_EVIDENCE, '/out/evidence');
  assert.equal(env.TENDRIL_SCREENSHOTS, '/out/screenshots');
  assert.equal(env.TENDRIL_SANDBOX_ROOT, undefined, 'the pinned archives, not a checkout');
  assert.equal(env.TENDRIL_SANDBOX_WASM_DIR, undefined);
  assert.equal(Object.keys(runEnvironment('default', '/out', base)).some(key => /^DESKTOP_(CHESS|MOBILE)$/u.test(key)), false, 'the default scenario runs with no flag');
});

test('a variant is run for real: a clean fixture passes; a skipped, failing or empty one does not, and says where it stopped', async t => {
  const dir = tempDir(t, 'desktop-e2e-ci-');
  const fixture = (name, source) => {
    const file = join(dir, `${name}.test.mjs`);
    writeFileSync(file, `import test from 'node:test';\n${source}`);
    return file;
  };
  const run = async (name, source, scenario) => {
    const out = join(dir, `out-${name}`);
    const spec = { file: fixture(name, source), env: { DESKTOP_FIXTURE: '1' }, scenario };
    const result = await runVariant(name, out, { spec, echo: false, base: { PATH: process.env.PATH, DESKTOP_STRAY: '1' } });
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')), JSON.parse(JSON.stringify(result)), 'the result is left for the report and the matrix');
    return result;
  };
  const clean = await run('clean', "test('the scenario', () => { if (process.env.DESKTOP_FIXTURE !== '1' || process.env.DESKTOP_STRAY) throw new Error('the environment'); });", 'the scenario');
  assert.equal(clean.ok, true, clean.reason);
  assert.equal(/** @type {any} */ (clean.tap).pass, 1);

  const skipped = await run('skipped', "test('the scenario', () => {});\ntest('later', { skip: true }, () => {});", 'the scenario');
  assert.equal(skipped.ok, false);
  assert.match(skipped.reason, /1 skipped/u);

  const other = await run('other', "test('another scenario', () => {});", 'the scenario');
  assert.equal(other.ok, false, 'a run of some other scenario is not this variant passing');
  assert.match(other.reason, /no passing test named "the scenario"/u);

  const failing = await run('failing', `test('the scenario', () => {
    console.error('[desktop +1.0 s] kick Bob…');
    console.error('Failed at step "kick Bob": no button');
    throw new Error('no button');
  });`, 'the scenario');
  assert.equal(failing.ok, false);
  assert.equal(failing.step, 'kick Bob', 'the step the scenario named');
  assert.equal(failing.message, 'no button');

  const empty = await run('empty', 'const nothing = 1;', null);
  assert.equal(empty.ok, false, 'a file that runs no test is no evidence');
  assert.match(empty.reason, /declares no test/u);
});
