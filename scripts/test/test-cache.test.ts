// The test-result cache reuses a pass only while everything the test could depend on is unchanged.
// Each case traces a small fixture repository (its own root and TMPDIR) with the real tracer, then
// checks what invalidates the stored pass and what makes a test uncacheable.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fake } from './helpers/fake.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tempDir } from './helpers/temp-dir.ts';
import { inputContext, validateInputs } from '../test-cache/inputs.ts';
import { readTraces, inputsFromTrace } from '../test-cache/traces.ts';
import { fileOutcomes } from '../test-cache/reporter.ts';
import { decide, planShards, runContext, runNodeSuite } from '../test-cache/run.ts';
import { verify } from '../test-cache/summary.ts';
import type { ReportRow, ShardReport, PlanFile } from '../test-cache/summary.ts';
import type { NodeSuiteSpec } from '../test-cache/suites.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const TRACER = pathToFileURL(join(repoRoot, 'scripts/test-cache/tracer.ts')).href;
const TRACE_VARS = ['NODE_TEST_CONTEXT', 'TENDRILLER_TEST_TRACE_DIR', 'TENDRILLER_TEST_TRACE_ROOT', 'TENDRILLER_TEST_TRACE_OWNER', 'TENDRILLER_TEST_TRACE_SPAWN'];
const SUITE: NodeSuiteSpec = { name: 'fixture', script: 'test:fixture', cwd: '.', flags: ['--test-concurrency=1'], files: ['*.test.mjs'], defaultSeconds: 1 };

/** A fixture repository and a separate TMPDIR (paths under TMPDIR are not inputs). */
function fixture(t: TestContext, files: Record<string, string>) {
  const base = tempDir(t, 'test-cache-');
  const root = join(base, 'repo'), tmp = join(base, 'tmp'), traces = join(base, 'traces');
  for (const dir of [root, tmp, traces]) mkdirSync(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const write = (path: string, text: string): void => writeFileSync(join(root, path), text);
  return { base, root, tmp, traces, write };
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of TRACE_VARS) if (!(name in extra)) delete env[name];
  return env;
}

/** Run `entry` in the fixture as the process of test file `owner` under the tracer; returns its input set. */
function trace(fx: ReturnType<typeof fixture>, entry: string, { owner = entry, head = null }: { owner?: string; head?: string | null } = {}) {
  rmSync(fx.traces, { recursive: true, force: true });
  mkdirSync(fx.traces);
  const result = spawnSync(process.execPath, [entry], { cwd: fx.root, encoding: 'utf8', env: cleanEnv({
    TMPDIR: fx.tmp, NODE_OPTIONS: `--import=${TRACER}`, TENDRILLER_TEST_TRACE_DIR: fx.traces,
    TENDRILLER_TEST_TRACE_ROOT: fx.root, TENDRILLER_TEST_TRACE_OWNER: owner,
  }) });
  assert.equal(result.status, 0, result.stderr);
  const ctx = inputContext(fx.root, { normalize: head ? [head] : [] });
  return { ctx, traced: inputsFromTrace(ctx, readTraces(fx.traces).get(owner)) };
}
const revalidate = (fx: ReturnType<typeof fixture>, inputs: Parameters<typeof validateInputs>[1], head?: string | null) =>
  validateInputs(inputContext(fx.root, { normalize: head ? [head] : [] }), inputs);

test('a stored pass is invalidated by an edited imported module, an edited fixture it read, and a new file in a directory it listed', t => {
  const fx = fixture(t, {
    'lib/dep.mjs': 'export const value = 1;\n',
    'data/fixture.txt': 'one\n',
    'main.mjs': "import { readFileSync, readdirSync } from 'node:fs';\nimport { value } from './lib/dep.mjs';\n" +
      "readFileSync('data/fixture.txt', 'utf8'); readdirSync('data'); if (value !== 1) process.exit(1);\n",
  });
  const { traced } = trace(fx, 'main.mjs');
  assert.equal(traced.cacheable, true, traced.reasons.join('; '));
  assert.ok(traced.inputs);
  assert.ok(traced.inputs.f['lib/dep.mjs'] && traced.inputs.f['data/fixture.txt'] && traced.inputs.f['main.mjs']);
  assert.ok(traced.inputs.d.data);
  assert.deepEqual(revalidate(fx, traced.inputs), { valid: true });

  fx.write('lib/dep.mjs', 'export const value = 1; // edited\n');
  const depCheck = revalidate(fx, traced.inputs);
  assert.equal(depCheck.valid, false);
  assert.equal(depCheck.mismatch.path, 'lib/dep.mjs');
  fx.write('lib/dep.mjs', 'export const value = 1;\n');
  assert.equal(revalidate(fx, traced.inputs).valid, true, 'restoring the bytes restores validity');

  fx.write('data/fixture.txt', 'two\n');
  const fixtureCheck = revalidate(fx, traced.inputs);
  assert.equal(fixtureCheck.valid, false);
  const edited = fixtureCheck.mismatch;
  assert.deepEqual([edited.kind, edited.path, edited.recorded], ['file', 'data/fixture.txt', traced.inputs.f['data/fixture.txt']]);
  assert.notEqual(edited.now, edited.recorded);
  fx.write('data/fixture.txt', 'one\n');

  fx.write('data/new.txt', 'appeared\n');
  const listingCheck = revalidate(fx, traced.inputs);
  assert.equal(listingCheck.valid, false);
  const mismatch = listingCheck.mismatch;
  assert.equal(mismatch.kind, 'listing');
  assert.equal(mismatch.path, 'data');
});

test('a Node child is traced into its parent test; a program the tracer cannot follow makes the test uncacheable', t => {
  const fx = fixture(t, {
    'child.mjs': "import { readFileSync } from 'node:fs'; readFileSync('data/child.txt');\n",
    'data/child.txt': 'read by the child\n',
    'traced.mjs': "import { spawnSync } from 'node:child_process';\nif (spawnSync(process.execPath, ['child.mjs']).status !== 0) process.exit(1);\n",
    'untraced.mjs': "import { spawnSync } from 'node:child_process';\nspawnSync('true');\n",
    'shell.mjs': "import { execSync } from 'node:child_process';\nexecSync('true');\n",
  });
  const traced = trace(fx, 'traced.mjs').traced;
  assert.equal(traced.cacheable, true, traced.reasons.join('; '));
  assert.ok(traced.inputs);
  assert.ok(traced.inputs.f['data/child.txt'], 'the child read is an input of the test');
  fx.write('data/child.txt', 'edited\n');
  const childCheck = revalidate(fx, traced.inputs);
  assert.equal(childCheck.valid, false);
  assert.equal(childCheck.mismatch.path, 'data/child.txt');

  const untraced = trace(fx, 'untraced.mjs').traced;
  assert.equal(untraced.cacheable, false);
  assert.match(untraced.reasons.join('\n'), /started a process the tracer cannot follow: true/);

  const shell = trace(fx, 'shell.mjs').traced;
  assert.equal(shell.cacheable, false);
  assert.match(shell.reasons.join('\n'), /runs a shell/);
});

test('network beyond loopback and writes inside the repository make a test uncacheable', t => {
  const fx = fixture(t, {
    'remote.mjs': "import net from 'node:net';\nconst socket = net.connect({ host: 'example.invalid', port: 443, lookup: (host, options, callback) => callback(new Error('offline')) });\nsocket.on('error', () => {});\n",
    'local.mjs': "import net from 'node:net';\nconst socket = net.connect({ host: '127.0.0.1', port: 9, lookup: (host, options, callback) => callback(new Error('offline')) });\nsocket.on('error', () => {});\n",
    'writes.mjs': "import { writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nwriteFileSync(tmpdir() + '/scratch', 'fine');\nwriteFileSync('out.txt', 'not fine');\n",
  });
  const remote = trace(fx, 'remote.mjs').traced;
  assert.equal(remote.cacheable, false);
  assert.match(remote.reasons.join('\n'), /connects to example\.invalid:443/);
  assert.equal(trace(fx, 'local.mjs').traced.cacheable, true);
  const writes = trace(fx, 'writes.mjs').traced;
  assert.deepEqual(writes.reasons, ['writes inside the repository: out.txt']);
});

test('the runner stores only passes, reruns failures, reuses an unchanged pass and reruns it after an edit', async t => {
  const fx = fixture(t, {
    'lib/value.mjs': 'export const value = 1;\n',
    'pass.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { value } from './lib/value.mjs';\ntest('passes', () => assert.equal(value, 1));\n",
    'fail.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('fails', () => assert.equal(1, 2));\n",
    'never.test.mjs': "// test-cache: never\nimport { test } from 'node:test';\ntest('opted out', () => {});\n",
  });
  const settings = { enabled: true, full: false, dir: join(fx.base, 'store'), maxAgeDays: 7 };
  const units = ['fail.test.mjs', 'never.test.mjs', 'pass.test.mjs'].map(file => ({ id: `fixture:${file}`, suite: 'fixture', file }));
  const runOnce = async () => {
    const context = runContext(settings, { at: fx.root, head: 'c'.repeat(40), tree: null });
    const { rows, code } = await runNodeSuite(context, SUITE, units, { stdio: 'ignore' });
    return { rows: Object.fromEntries(rows.map(row => [row.file, row])), code, context };
  };
  const first = await runOnce();
  assert.notEqual(first.code, 0, 'the failing file fails the suite');
  assert.equal(first.rows['pass.test.mjs'].status, 'passed');
  assert.equal(first.rows['pass.test.mjs'].cache, 'stored', JSON.stringify(first.rows['pass.test.mjs']));
  assert.equal(first.rows['fail.test.mjs'].status, 'failed');
  assert.equal(first.rows['fail.test.mjs'].cache, 'not stored (did not pass)');
  assert.equal(first.rows['never.test.mjs'].cache, 'never');

  const second = await runOnce();
  assert.equal(second.rows['pass.test.mjs'].status, 'reused');
  assert.equal(second.rows['pass.test.mjs'].reusedFrom?.digest, first.rows['pass.test.mjs'].digest);
  assert.equal(second.rows['fail.test.mjs'].status, 'failed', 'a failure always reruns');
  assert.equal(second.rows['never.test.mjs'].status, 'passed', 'an opted-out file always reruns');

  fx.write('lib/value.mjs', 'export const value = 2;\n');
  const third = await runOnce();
  assert.equal(third.rows['pass.test.mjs'].status, 'failed', 'the edited import invalidated the pass, and the rerun fails');
  const decision = decide(third.context, units[2], fake<Parameters<typeof decide>[2]>(SUITE));
  assert.equal(decision.reuse, null);
  assert.match(decision.why ?? '', /file lib\/value\.mjs changed/);
});

test('the reporter counts a crashed or empty file as no pass', () => {
  const event = (type: string, name: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ type, file: '/r/a.test.mjs', nesting: 0, name, skip: false, todo: false, ms: 5, ...extra });
  assert.equal(fileOutcomes([event('test:pass', 'works'), event('test:complete', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs')?.status, 'passed');
  assert.equal(fileOutcomes([event('test:pass', 'a.test.mjs'), event('test:complete', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs')?.status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'skipped', { skip: true })].join('\n')).get('/r/a.test.mjs')?.status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'works'), event('test:fail', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs')?.status, 'failed');
  // a describe() whose tests were all skipped passes as a suite, which is not a test that ran
  assert.equal(fileOutcomes([event('test:pass', 'skipped', { skip: true, nesting: 1 }), event('test:pass', 'group', { suite: true })].join('\n')).get('/r/a.test.mjs')?.status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'works', { nesting: 1 }), event('test:pass', 'group', { suite: true })].join('\n')).get('/r/a.test.mjs')?.status, 'passed');
});

test('shards cover every unit exactly once, deterministically, and the summary rejects a missing, duplicated or unproven unit', () => {
  const units = Array.from({ length: 9 }, (_, index) => ({ id: `s:f${index}`, suite: 's', file: `f${index}` }));
  const estimate = (unit: { id: string }): number => Number(unit.id.slice(3)) + 1;
  const first = planShards(units, { shards: 3, estimate });
  assert.deepEqual(planShards(units, { shards: 3, estimate }), first);
  assert.deepEqual(first.units.map(unit => unit.id).sort(), units.map(unit => unit.id).sort());
  assert.ok(Math.max(...first.loads) - Math.min(...first.loads) <= 9);

  const plan: PlanFile = { commit: 'c', shards: 3, units: first.units };
  const expected = units.map(unit => unit.id);
  const report = (shard: number, rows: ReportRow[]): ShardReport => ({ commit: 'c', shard, units: rows });
  const passed = (id: string): ReportRow => ({ id, status: 'passed' });
  const all = [report(1, expected.slice(0, 5).map(passed)), report(2, expected.slice(5).map(passed))];
  assert.deepEqual(verify({ expected, plan, reports: all }).problems, []);
  assert.match(verify({ expected, plan, reports: [all[0]] }).problems.join('\n'), /s:f5 was neither run nor reused/);
  assert.match(verify({ expected, plan, reports: [...all, report(3, [passed('s:f0')])] }).problems.join('\n'), /s:f0 was reported by shard 1 and shard 3/);
  const unproven = [report(1, [{ id: 's:f0', status: 'reused', reusedFrom: {} as ReportRow['reusedFrom'] }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: unproven }).problems.join('\n'), /claims reuse without naming the stored pass/);
  const skipped = [report(1, [{ id: 's:f0', status: 'not-run' }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: skipped }).problems.join('\n'), /s:f0: not-run/);
  // A file whose tests were all skipped, or that registered none, passes node:test but proves nothing
  const noTests = [report(1, [{ id: 's:f0', status: 'no-tests' }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: noTests }).problems.join('\n'), /s:f0: no test passed/);
});
