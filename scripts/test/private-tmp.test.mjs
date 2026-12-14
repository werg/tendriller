// Test runs leave nothing in the system's temporary directory: scripts/private-tmp.mjs gives a run
// its own TMPDIR and fails the run on whatever is left in it, and scripts/lib/owned-temp-dir.mjs
// removes a script's directory however the script ends.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sweepStale } from '../lib/owned-temp-dir.mjs';
import { tempDirSync } from './helpers/temp-dir.mjs';

const wrapper = fileURLToPath(new URL('../private-tmp.mjs', import.meta.url));
const ownedModule = new URL('../lib/owned-temp-dir.mjs', import.meta.url).href;

/** Runs `node <args>` with TMPDIR set to `tmp`; resolves its exit code, signal and output. */
function run(tmp, args, { onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const { PLAYWRIGHT_TRANSFORM_CACHE_DIR: _cache, ...env } = process.env;
    const child = spawn(process.execPath, args, { env: { ...env, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; onSpawn?.(child, stdout); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}
const script = body => ['--input-type=module', '-e', body];

test('a run that cleans up passes with its own exit code and leaves nothing behind', async t => {
  const tmp = tempDirSync(t, 'private-tmp-test-');
  const clean = await run(tmp, [wrapper, process.execPath, ...script(`
    import { mkdtempSync, rmSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
    if (!tmpdir().startsWith(${JSON.stringify(tmp)} + '/tendriller-run-')) throw Error('not a private TMPDIR: ' + tmpdir());
    rmSync(mkdtempSync(join(tmpdir(), 'tidy-')), { recursive: true });`)]);
  assert.equal(clean.code, 0, clean.stderr);
  const failing = await run(tmp, [wrapper, process.execPath, ...script('process.exit(3)')]);
  assert.equal(failing.code, 3, 'a failing command keeps its exit code');
  assert.deepEqual(readdirSync(tmp), []);
});

test('a run that passes but leaves a directory fails and names it, and the directory is still removed', async t => {
  const tmp = tempDirSync(t, 'private-tmp-test-');
  const leaky = await run(tmp, [wrapper, process.execPath, ...script(`
    import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
    mkdtempSync(join(tmpdir(), 'templates-'));`)]);
  assert.equal(leaky.code, 1);
  assert.match(leaky.stderr, /left 1 entry in its temporary directory/);
  assert.match(leaky.stderr, /^ {2}templates-\w{6}$/m);
  assert.deepEqual(readdirSync(tmp), []);
});

test("Playwright's transform cache goes to a directory of the run that is removed without failing it", async t => {
  const tmp = tempDirSync(t, 'private-tmp-test-');
  const cached = await run(tmp, [wrapper, process.execPath, ...script(`
    import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    const cache = process.env.PLAYWRIGHT_TRANSFORM_CACHE_DIR;
    if (!cache?.startsWith(${JSON.stringify(tmp)} + '/tendriller-run-cache-')) throw Error('no run cache: ' + cache);
    mkdirSync(join(cache, 'ab'), { recursive: true }); writeFileSync(join(cache, 'ab', 'x.js'), '');`)]);
  assert.equal(cached.code, 0, cached.stderr);
  assert.deepEqual(readdirSync(tmp), []);
});

test('an owned directory goes on a normal exit, on an uncaught error and on SIGTERM; a killed run is swept by the next', async t => {
  const tmp = tempDirSync(t, 'owned-temp-test-');
  const owning = tail => script(`import { ownedTempDir } from ${JSON.stringify(ownedModule)};
    const dir = ownedTempDir('owned-'); console.log(dir); ${tail}`);
  // (each checked before the next run, which would sweep what a gone process left)
  const gone = outcome => assert.equal(existsSync(outcome.stdout.trim()), false, `${outcome.stdout.trim()} is removed`);
  const normal = await run(tmp, owning(''));
  assert.equal(normal.code, 0);
  gone(normal);
  const thrown = await run(tmp, owning(`throw Error('boom');`));
  assert.equal(thrown.code, 1);
  gone(thrown);
  const signalled = await run(tmp, owning('setInterval(() => {}, 1000);'), { onSpawn: child => child.kill('SIGTERM') });
  assert.equal(signalled.code, 143);
  gone(signalled);
  const killed = await run(tmp, owning('setInterval(() => {}, 1000);'), { onSpawn: child => child.kill('SIGKILL') });
  assert.equal(killed.signal, 'SIGKILL');
  // SIGKILL leaves its directory; the next owner of the prefix removes it, and keeps a live process's
  const left = killed.stdout.trim();
  assert.equal(existsSync(left), true);
  mkdirSync(join(tmp, `owned-${process.pid}-alive`));
  assert.deepEqual(sweepStale('owned-', { base: tmp }), [left.slice(tmp.length + 1)]);
  assert.deepEqual(readdirSync(tmp), [`owned-${process.pid}-alive`]);
});
