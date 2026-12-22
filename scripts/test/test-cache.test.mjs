// The test-result cache reuses a pass only while everything the test could depend on is unchanged.
// Each case traces a small fixture repository (its own root and TMPDIR) with the real tracer, then
// checks what invalidates the stored pass and what makes a test uncacheable.
import { test } from 'node:test';
import { fake } from './helpers/fake.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tempDir } from './helpers/temp-dir.mjs';
import { fileDigest, inputContext, validateInputs } from '../test-cache/inputs.mjs';
import { readTraces, inputsFromTrace } from '../test-cache/traces.mjs';
import { ResultStore, fileKey, runKey } from '../test-cache/store.mjs';
import { fileOutcomes } from '../test-cache/reporter.mjs';
import { decide, planShards, runContext, runNodeSuite } from '../test-cache/run.mjs';
import { verify } from '../test-cache/summary.mjs';

const repoRoot = resolve(import.meta.dirname, '../..');
const TRACER = pathToFileURL(join(repoRoot, 'scripts/test-cache/tracer.mjs')).href;
const TRACE_VARS = ['NODE_TEST_CONTEXT', 'TENDRILLER_TEST_TRACE_DIR', 'TENDRILLER_TEST_TRACE_ROOT', 'TENDRILLER_TEST_TRACE_OWNER', 'TENDRILLER_TEST_TRACE_SPAWN'];
const SUITE = { name: 'fixture', cwd: '.', flags: ['--test-concurrency=1'], files: ['*.test.mjs'] };

/** A fixture repository and a separate TMPDIR (paths under TMPDIR are not inputs). */
function fixture(t, files) {
  const base = tempDir(t, 'test-cache-');
  const root = join(base, 'repo'), tmp = join(base, 'tmp'), traces = join(base, 'traces');
  for (const dir of [root, tmp, traces]) mkdirSync(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const write = (path, text) => writeFileSync(join(root, path), text);
  return { base, root, tmp, traces, write };
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const name of TRACE_VARS) if (!(name in extra)) delete env[name];
  return env;
}

/** Run `entry` in the fixture as the process of test file `owner` under the tracer; returns its input set. */
function trace(fx, entry, { owner = entry, head = null } = {}) {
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
const revalidate = (fx, inputs, head) => validateInputs(inputContext(fx.root, { normalize: head ? [head] : [] }), inputs);

test('a stored pass is invalidated by an edited imported module, an edited fixture it read, and a new file in a directory it listed', t => {
  const fx = fixture(t, {
    'lib/dep.mjs': 'export const value = 1;\n',
    'data/fixture.txt': 'one\n',
    'main.mjs': "import { readFileSync, readdirSync } from 'node:fs';\nimport { value } from './lib/dep.mjs';\n" +
      "readFileSync('data/fixture.txt', 'utf8'); readdirSync('data'); if (value !== 1) process.exit(1);\n",
  });
  const { traced } = trace(fx, 'main.mjs');
  assert.equal(traced.cacheable, true, traced.reasons.join('; '));
  assert.ok(traced.inputs.f['lib/dep.mjs'] && traced.inputs.f['data/fixture.txt'] && traced.inputs.f['main.mjs']);
  assert.ok(traced.inputs.d.data);
  assert.deepEqual(revalidate(fx, traced.inputs), { valid: true });

  fx.write('lib/dep.mjs', 'export const value = 1; // edited\n');
  assert.deepEqual(revalidate(fx, traced.inputs).mismatch?.path, 'lib/dep.mjs');
  fx.write('lib/dep.mjs', 'export const value = 1;\n');
  assert.equal(revalidate(fx, traced.inputs).valid, true, 'restoring the bytes restores validity');

  fx.write('data/fixture.txt', 'two\n');
  const edited = revalidate(fx, traced.inputs).mismatch;
  assert.deepEqual([edited.kind, edited.path, edited.recorded], ['file', 'data/fixture.txt', traced.inputs.f['data/fixture.txt']]);
  assert.notEqual(edited.now, edited.recorded);
  fx.write('data/fixture.txt', 'one\n');

  fx.write('data/new.txt', 'appeared\n');
  const mismatch = revalidate(fx, traced.inputs).mismatch;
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
  assert.ok(traced.inputs.f['data/child.txt'], 'the child read is an input of the test');
  fx.write('data/child.txt', 'edited\n');
  assert.equal(revalidate(fx, traced.inputs).mismatch.path, 'data/child.txt');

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

test('esbuild inputs are traced through its metafile, with the files that decided resolution', t => {
  const esbuild = pathToFileURL(join(repoRoot, 'node_modules/esbuild/lib/main.js')).href;
  const fx = fixture(t, {
    'src/entry.ts': "import { y } from './y';\nexport const x: number = y;\n",
    'src/y.ts': 'export const y = 2;\n',
    'bundle.mjs': `import { build } from ${JSON.stringify(esbuild)};\nconst result = await build({ entryPoints: ['src/entry.ts'], bundle: true, write: false, logLevel: 'silent' });\nif (result.metafile) process.exit(3);\n`,
  });
  const traced = trace(fx, 'bundle.mjs').traced;
  assert.equal(traced.cacheable, true, traced.reasons.join('; '));
  assert.ok(traced.inputs.f['src/y.ts'], 'a bundled file read by the esbuild service is an input');
  assert.equal(traced.inputs.p['src/tsconfig.json'], 'missing', 'a tsconfig.json that would change the transform must stay absent');
  fx.write('src/y.tsx', 'export const y = 3;\n');
  assert.equal(revalidate(fx, traced.inputs).mismatch.path, 'src', 'a new sibling that could shadow an import invalidates');
});

test('stamped source IDs are normalized: a commit change alone does not invalidate, other content does', t => {
  const [oldHead, newHead] = ['a'.repeat(40), 'b'.repeat(40)];
  const fx = fixture(t, {
    'stamped.json': JSON.stringify({ sourceCommit: oldHead }),
    'main.mjs': "import { readFileSync } from 'node:fs'; readFileSync('stamped.json');\n",
  });
  const { traced } = trace(fx, 'main.mjs', { head: oldHead });
  fx.write('stamped.json', JSON.stringify({ sourceCommit: newHead }));
  assert.equal(revalidate(fx, traced.inputs, newHead).valid, true);
  assert.equal(revalidate(fx, traced.inputs, oldHead).valid, false, 'without the new commit named, the stamp is ordinary content');
  fx.write('stamped.json', JSON.stringify({ sourceCommit: newHead, extra: 1 }));
  assert.equal(revalidate(fx, traced.inputs, newHead).valid, false);
});

test('a changed Node version, lockfile, suite flag or allowed environment variable changes the key', t => {
  const fx = fixture(t, { 'package-lock.json': '{}' });
  const base = fileKey(runKey(fx.root, { env: {} }), SUITE, 'a.test.mjs').keyDigest;
  assert.equal(fileKey(runKey(fx.root, { env: {} }), SUITE, 'a.test.mjs').keyDigest, base);
  assert.notEqual(fileKey(runKey(fx.root, { env: {}, nodeVersion: 'v0.0.0' }), SUITE, 'a.test.mjs').keyDigest, base);
  assert.notEqual(fileKey(runKey(fx.root, { env: { TENDRILLER_FLAG: '1' } }), SUITE, 'a.test.mjs').keyDigest, base);
  assert.equal(fileKey(runKey(fx.root, { env: { HOME: '/elsewhere' } }), SUITE, 'a.test.mjs').keyDigest, base, 'HOME is not part of the key');
  assert.notEqual(fileKey(runKey(fx.root, { env: {} }), { ...SUITE, flags: [] }, 'a.test.mjs').keyDigest, base);
  fx.write('package-lock.json', '{"changed":true}');
  assert.notEqual(fileKey(runKey(fx.root, { env: {} }), SUITE, 'a.test.mjs').keyDigest, base);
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
  assert.equal(second.rows['pass.test.mjs'].reusedFrom.digest, first.rows['pass.test.mjs'].digest);
  assert.equal(second.rows['fail.test.mjs'].status, 'failed', 'a failure always reruns');
  assert.equal(second.rows['never.test.mjs'].status, 'passed', 'an opted-out file always reruns');

  fx.write('lib/value.mjs', 'export const value = 2;\n');
  const third = await runOnce();
  assert.equal(third.rows['pass.test.mjs'].status, 'failed', 'the edited import invalidated the pass, and the rerun fails');
  const decision = decide(third.context, units[2], /** @type {typeof fake<Parameters<typeof decide>[2]>} */ (fake)(SUITE));
  assert.equal(decision.reuse, null);
  assert.match(decision.why, /file lib\/value\.mjs changed/);
});

test('the reporter counts a crashed or empty file as no pass', () => {
  const event = (type, name, extra = {}) => JSON.stringify({ type, file: '/r/a.test.mjs', nesting: 0, name, skip: false, todo: false, ms: 5, ...extra });
  assert.equal(fileOutcomes([event('test:pass', 'works'), event('test:complete', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs').status, 'passed');
  assert.equal(fileOutcomes([event('test:pass', 'a.test.mjs'), event('test:complete', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs').status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'skipped', { skip: true })].join('\n')).get('/r/a.test.mjs').status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'works'), event('test:fail', 'a.test.mjs')].join('\n')).get('/r/a.test.mjs').status, 'failed');
  // a describe() whose tests were all skipped passes as a suite, which is not a test that ran
  assert.equal(fileOutcomes([event('test:pass', 'skipped', { skip: true, nesting: 1 }), event('test:pass', 'group', { suite: true })].join('\n')).get('/r/a.test.mjs').status, 'no-tests');
  assert.equal(fileOutcomes([event('test:pass', 'works', { nesting: 1 }), event('test:pass', 'group', { suite: true })].join('\n')).get('/r/a.test.mjs').status, 'passed');
});

test('a stored pass with an unreadable date or a non-numeric maximum age is stale, not fresh', t => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  for (const [passedAt, options] of /** @type {[string, { maxAgeDays?: number }][]} */ ([['not a date', {}], ['2026-12-19T00:00:00Z', { maxAgeDays: Number.NaN }]])) {
    const store = new ResultStore(tempDir(t, 'test-cache-age-'), { now, .../** @type {object} */ (options) });
    store.byKey = new Map([['k', [{ digest: 'd', passedAt, inputs: {}, commit: 'abcdef0123456789' }]]]);
    const found = store.lookup('k', {});
    assert.equal(found.entry, null, passedAt);
    assert.match(found.why, /older than/);
  }
  const store = new ResultStore(tempDir(t, 'test-cache-age-'), { now });
  assert.equal(store.fresh({ passedAt: '2026-12-19T00:00:00Z' }), true);
});

test('shards cover every unit exactly once, deterministically, and the summary rejects a missing, duplicated or unproven unit', () => {
  const units = Array.from({ length: 9 }, (_, index) => ({ id: `s:f${index}`, suite: 's', file: `f${index}` }));
  const estimate = unit => Number(unit.id.slice(3)) + 1;
  const first = planShards(units, { shards: 3, estimate });
  assert.deepEqual(planShards(units, { shards: 3, estimate }), first);
  assert.deepEqual(first.units.map(unit => unit.id).sort(), units.map(unit => unit.id).sort());
  assert.ok(Math.max(...first.loads) - Math.min(...first.loads) <= 9);

  const plan = { commit: 'c', units: first.units };
  const expected = units.map(unit => unit.id);
  const report = (shard, rows) => ({ commit: 'c', shard, units: rows });
  const passed = id => ({ id, status: 'passed' });
  const all = [report(1, expected.slice(0, 5).map(passed)), report(2, expected.slice(5).map(passed))];
  assert.deepEqual(verify({ expected, plan, reports: all }).problems, []);
  assert.match(verify({ expected, plan, reports: [all[0]] }).problems.join('\n'), /s:f5 was neither run nor reused/);
  assert.match(verify({ expected, plan, reports: [...all, report(3, [passed('s:f0')])] }).problems.join('\n'), /s:f0 was reported by shard 1 and shard 3/);
  const unproven = [report(1, [{ id: 's:f0', status: 'reused', reusedFrom: {} }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: unproven }).problems.join('\n'), /claims reuse without naming the stored pass/);
  const skipped = [report(1, [{ id: 's:f0', status: 'not-run' }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: skipped }).problems.join('\n'), /s:f0: not-run/);
  // A file whose tests were all skipped, or that registered none, passes node:test but proves nothing
  const noTests = [report(1, [{ id: 's:f0', status: 'no-tests' }, ...expected.slice(1, 5).map(passed)]), all[1]];
  assert.match(verify({ expected, plan, reports: noTests }).problems.join('\n'), /s:f0: no test passed/);
});

test('the store ignores results past the maximum age and prunes them', t => {
  const fx = fixture(t, { 'a.txt': 'a' });
  const ctx = inputContext(fx.root);
  const inputs = { f: { 'a.txt': fileDigest(ctx, join(fx.root, 'a.txt')) }, d: {}, p: {}, r: {}, g: [] };
  const old = new ResultStore(join(fx.base, 'store'), { now: Date.parse('2026-01-01T00:00:00Z') }).load();
  old.add({ suite: SUITE, file: 'a.test.mjs', key: {}, keyDigest: 'k', inputs, commit: 'c'.repeat(40), durationMs: 1, tests: null });
  assert.ok(new ResultStore(join(fx.base, 'store'), { now: Date.parse('2026-01-02T00:00:00Z') }).load().lookup('k', ctx).entry);
  const later = new ResultStore(join(fx.base, 'store'), { now: Date.parse('2026-02-01T00:00:00Z') }).load();
  assert.equal(later.lookup('k', ctx).entry, null);
  assert.match(later.lookup('k', ctx).why, /older than 7 days/);
  assert.equal(later.prune(), 1);
  assert.equal(new ResultStore(join(fx.base, 'store')).load().byKey.size, 0);
});
