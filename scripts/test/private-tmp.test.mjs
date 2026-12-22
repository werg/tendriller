// Test runs leave nothing in the system's temporary directory: scripts/lib/owned-temp-dir.mjs
// removes a process's directories however it ends (and sweeps those of processes killed outright),
// scripts/test/helpers/temp-dir.mjs builds a test's directories on it, and scripts/private-tmp.mjs
// gives a run its own TMPDIR, removed with the run, whatever the tools it runs leave there.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sweepStale } from '../lib/owned-temp-dir.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const wrapper = fileURLToPath(new URL('../private-tmp.mjs', import.meta.url));
const ownedModule = new URL('../lib/owned-temp-dir.mjs', import.meta.url).href;
const helperModule = new URL('./helpers/temp-dir.mjs', import.meta.url).href;

/** Runs `node <args>` with TMPDIR set to `tmp` (and no run around it); resolves its exit code, signal and output. */
function run(tmp, args, /** @type {{ onOutput?: (child: import('node:child_process').ChildProcess, stdout: string) => unknown }} */ { onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const { PLAYWRIGHT_TRANSFORM_CACHE_DIR: _cache, NODE_COMPILE_CACHE: _compile, OUTER_TMPDIR: _outer, NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const child = spawn(process.execPath, args, { env: { ...env, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; onOutput?.(child, stdout); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
const script = body => ['--input-type=module', '-e', body];
/** What is in `tmp`, but Node's compile cache, which a run turns on there for every process it starts. */
const entries = tmp => readdirSync(tmp).filter(name => name !== 'node-compile-cache');
const rawDir = prefix => `import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
  const raw = mkdtempSync(join(tmpdir(), ${JSON.stringify(prefix)}));`;

test('a run that cleans up passes with its own exit code and leaves nothing behind', async t => {
  const tmp = tempDir(t, 'private-tmp-test-');
  const clean = await run(tmp, [wrapper, '--strict', process.execPath, ...script(`
    import { tmpdir } from 'node:os'; import { ownedTempDir } from ${JSON.stringify(ownedModule)};
    if (!tmpdir().startsWith(${JSON.stringify(tmp)} + '/tendriller-run-')) throw Error('not a private TMPDIR: ' + tmpdir());
    ownedTempDir('tidy-');`)]);
  assert.equal(clean.code, 0, clean.stderr);
  const failing = await run(tmp, [wrapper, '--strict', process.execPath, ...script('process.exit(3)')]);
  assert.equal(failing.code, 3, 'a failing command keeps its exit code');
  assert.deepEqual(entries(tmp), []);
});

test('a strict run that passes but leaves a directory fails and names it, and the directory is still removed', async t => {
  const tmp = tempDir(t, 'private-tmp-test-');
  const leaky = await run(tmp, [wrapper, '--strict', process.execPath, ...script(rawDir('templates-'))]);
  assert.equal(leaky.code, 1);
  assert.match(leaky.stderr, /left 1 entry in its temporary directory/);
  assert.match(leaky.stderr, /^ {2}templates-\w{6}$/m);
  assert.deepEqual(entries(tmp), []);
});

test('what a killed command left in its TMPDIR goes with the run; a run killed outright is swept by the next', async t => {
  const tmp = tempDir(t, 'private-tmp-test-');
  // (as Miniflare, Chrome or workerd leave their directories when killed)
  const killed = await run(tmp, [wrapper, process.execPath, ...script(`${rawDir('miniflare-')} process.kill(process.pid, 'SIGKILL');`)]);
  assert.equal(killed.code, 128);
  assert.deepEqual(entries(tmp), []);
  // The runner itself killed outright (with its command): its directory stays until the next run
  let commandPid;
  const gone = await run(tmp, [wrapper, process.execPath, ...script(`${rawDir('chrome-')} console.log(process.pid); setInterval(() => {}, 1000);`)], {
    onOutput: (child, stdout) => { if (commandPid || !stdout.includes('\n')) return; commandPid = Number(stdout); process.kill(commandPid, 'SIGKILL'); child.kill('SIGKILL'); },
  });
  assert.equal(gone.signal, 'SIGKILL');
  const [left] = entries(tmp);
  assert.match(left, /^tendriller-run-\d+-\w{6}$/);
  assert.match(readdirSync(join(tmp, left))[0], /^chrome-/);
  const next = await run(tmp, [wrapper, process.execPath, ...script('')]);
  assert.equal(next.code, 0, next.stderr);
  assert.deepEqual(entries(tmp), []);
});

test("caches meant to outlive a run (Node's compile cache, Playwright's transform cache) stay outside it", async t => {
  const tmp = tempDir(t, 'private-tmp-test-');
  const cached = await run(tmp, [wrapper, '--strict', process.execPath, ...script(`
    import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    const { NODE_COMPILE_CACHE: compile, PLAYWRIGHT_TRANSFORM_CACHE_DIR: transform, OUTER_TMPDIR: outer } = process.env;
    if (outer !== ${JSON.stringify(tmp)} || compile !== join(outer, 'node-compile-cache') || !transform?.startsWith(join(outer, 'playwright-transform-cache-')))
      throw Error('caches inside the run: ' + JSON.stringify({ compile, transform, outer }));
    for (const cache of [compile, transform]) { mkdirSync(cache, { recursive: true }); writeFileSync(join(cache, 'x'), ''); }`)]);
  assert.equal(cached.code, 0, cached.stderr);
  assert.deepEqual(readdirSync(tmp).sort(), ['node-compile-cache', `playwright-transform-cache-${process.geteuid()}`]);
});

test('an owned directory goes on a normal exit, on an uncaught error and on SIGTERM; a killed one is swept by the next owner', async t => {
  const tmp = tempDir(t, 'owned-temp-test-');
  const owning = tail => script(`import { ownedTempDir } from ${JSON.stringify(ownedModule)};
    const dir = ownedTempDir('owned-'); console.log(dir); ${tail}`);
  // (each checked before the next run, which would sweep what a gone process left)
  const gone = outcome => assert.equal(existsSync(outcome.stdout.trim()), false, `${outcome.stdout.trim()} is removed`);
  const normal = await run(tmp, owning(''));
  assert.equal(normal.code, 0);
  gone(normal);
  const thrown = await run(tmp, owning(`setTimeout(() => { throw Error('boom'); });`));
  assert.equal(thrown.code, 1);
  gone(thrown);
  const signalled = await run(tmp, owning('setInterval(() => {}, 1000);'), { onOutput: child => child.kill('SIGTERM') });
  assert.equal(signalled.code, 143);
  gone(signalled);
  const killed = await run(tmp, owning('setInterval(() => {}, 1000);'), { onOutput: child => child.kill('SIGKILL') });
  assert.equal(killed.signal, 'SIGKILL');
  // SIGKILL leaves its directory; the next owner of the prefix removes it, and keeps a live process's
  const left = killed.stdout.trim();
  assert.equal(existsSync(left), true);
  mkdirSync(join(tmp, `owned-${process.pid}-alive`));
  assert.deepEqual(sweepStale('owned-', { base: tmp }), [left.slice(tmp.length + 1)]);
  assert.deepEqual(readdirSync(tmp), [`owned-${process.pid}-alive`]);
});

test('many owned directories share one set of handlers; a kept one is named for no process and outlives it', async t => {
  const tmp = tempDir(t, 'owned-temp-test-');
  const many = await run(tmp, script(`import { ownedTempDir } from ${JSON.stringify(ownedModule)};
    for (let i = 0; i < 40; i++) ownedTempDir('many-');
    console.log(ownedTempDir('kept-', { keep: true }));`));
  assert.equal(many.code, 0);
  assert.equal(many.stderr, '', 'no MaxListenersExceededWarning');
  const kept = many.stdout.trim();
  assert.match(kept, /\/kept-\w{6}$/);
  assert.deepEqual(readdirSync(tmp), [kept.slice(tmp.length + 1)]);
  assert.deepEqual(sweepStale('kept-', { base: tmp, isAlive: () => false }), []);
});

test("a test's directory goes when the test ends, and with its process on SIGTERM", async t => {
  const tmp = tempDir(t, 'owned-temp-test-');
  const testing = body => script(`import { test } from 'node:test'; import { tempDir } from ${JSON.stringify(helperModule)};
    test('uses a directory', t => { const dir = tempDir(t, 'case-'); console.log(dir); ${body} });`);
  const passed = await run(tmp, testing(''));
  assert.equal(passed.code, 0, passed.stdout + passed.stderr);
  assert.deepEqual(entries(tmp), []);
  const stopped = await run(tmp, testing('return new Promise(resolve => setInterval(() => {}, 1000));'), { onOutput: (child, stdout) => { if (/case-/.test(stdout)) child.kill('SIGTERM'); } });
  assert.notEqual(stopped.code, 0);
  assert.deepEqual(entries(tmp), []);
});
