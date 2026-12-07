import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchSession } from '../lib/session.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./support/run-cli.mjs', import.meta.url));
const revision = {"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","view":"local","executionManifestDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","policyDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"};
const change = { kind: 'materialized', revision, revisedOpIds: [] };

const page = (commands, next, more = false) => ({ commands, next, more });
const quiet = signal => new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); if (signal.aborted) resolve(); });

test('a quiet owner gives its settled history at once, without waiting for a new write', async () => {
  const stop = new AbortController(); let subscribed = false;
  const session = { revision,
    async *changes({ signal }) { subscribed = true; await quiet(signal); },
    async history() { assert.equal(subscribed, true, 'listen before reading so a write meanwhile is not lost'); return page([{ opId: 'settled' }], 'c1'); },
  };
  const output = [];
  await watchSession({ session }, value => { output.push(value); stop.abort(); }, { signal: stop.signal, events: true });
  assert.deepEqual(output, [{ kind: 'snapshot', revision, events: [{ opId: 'settled' }], cursor: 'c1', hasMore: false }]);
});

test('event watches page through the history with backpressure, read on from the last cursor after each change, and skip empty pages', async () => {
  const stop = new AbortController(), changed = Promise.withResolvers(), calls = [];
  const pages = [page([{ opId: 'a' }], 'c1', true), page([{ opId: 'b' }], 'c2'), page([], 'c2'), page([{ opId: 'c' }], 'c3')];
  const session = { revision,
    async *changes({ signal }) { await changed.promise; yield change; yield change; await quiet(signal); },
    async history(params) { calls.push(params); return pages.shift(); },
  };
  const output = [];
  const result = await watchSession({ session }, async value => {
    output.push(value.events.map(e => e.opId));
    if (value.cursor === 'c2') changed.resolve();
    if (value.cursor === 'c3') stop.abort();
  }, { signal: stop.signal, events: true, topics: ['notes'], limit: 1 });
  assert.deepEqual(output, [['a'], ['b'], ['c']]);
  assert.deepEqual(calls, [{ topics: ['notes'], limit: 1 }, { cursor: 'c1', topics: ['notes'], limit: 1 }, { cursor: 'c2', topics: ['notes'], limit: 1 }, { cursor: 'c2', topics: ['notes'], limit: 1 }]);
  assert.equal(result.cursor, 'c3');
  assert.equal(result.reason, 'interrupted');
});

test('failed output keeps the cursor of the last page delivered', async () => {
  const failure = Error('stdout closed');
  const session = { revision, async *changes({ signal }) { await quiet(signal); },
    history: async ({ cursor }) => (cursor === undefined ? page([{ opId: 'a' }], 'c1', true) : page([{ opId: 'b' }], 'c2')) };
  let n = 0;
  await assert.rejects(watchSession({ session }, () => { if (++n === 2) throw failure; }, { events: true, cursor: undefined }), error => {
    assert.equal(error, failure);
    assert.equal(error.watch.cursor, 'c1');
    return true;
  });
});

test('a read failure is a failure even when cancellation arrives meanwhile; cancellation alone is a normal stop', async () => {
  const stop = new AbortController(), failure = Object.assign(Error('CURSOR_INVALID'), { code: 'LOG_HISTORY_CURSOR_INVALID' });
  const failing = { revision, async *changes({ signal }) { await quiet(signal); },
    async history() { stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); throw failure; } };
  await assert.rejects(watchSession({ session: failing }, () => {}, { signal: stop.signal, events: true, cursor: 'bad' }), error => error === failure && error.watch.cursor === 'bad');
  const later = new AbortController();
  const cancelled = { revision, async *changes({ signal }) { await quiet(signal); },
    async history() { later.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); const error = Error('aborted'); error.name = 'AbortError'; throw error; } };
  assert.deepEqual(await watchSession({ session: cancelled }, () => {}, { signal: later.signal, events: true }), { mode: 'events', cursor: null, revision: null, reason: 'timeout' });
});

test('change watches preserve their output and reject an unexplained stream end', async () => {
  const output = [];
  await assert.rejects(watchSession({ session: { async *changes() { yield change; } } }, value => output.push(value)), error => {
    assert.equal(error.code, 'SESSION_WATCH_ENDED');
    assert.deepEqual(error.watch, { mode: 'changes', cursor: null, revision });
    return true;
  });
  assert.deepEqual(output, [{ kind: 'status', status: undefined }, change]);
});

test('owner termination retains the exact cause without reporting normal completion', async () => {
  const owner = new AbortController();
  const cause = Object.assign(Error('binding was revoked'), { code: 'SUPERVISOR_BINDING_REVOKED', status: 403 });
  const session = { signal: owner.signal, async *changes() { yield change; owner.abort(cause); } };
  await assert.rejects(watchSession({ mode: 'attach', session }, () => {}), error => {
    assert.equal(error.code, cause.code); assert.equal(error.status, 403);
    assert.match(error.message, /Owner connection lost: binding was revoked/);
    assert.equal(error.watch.revision, revision);
    return true;
  });
});

test('watch CLI rejects event options without event mode before importing a bootstrap', async () => {
  for (const flags of [['--cursor', 'old'], ['--topics', '[]'], ['--limit', '2'], ['--events', '--limit', '0'], ['--events', '--topics', '{}']]) {
    await assert.rejects(run(process.execPath, [cli, '--fixture', 'missing.mjs', 'watch', '--page', 'fixture', ...flags]),
      error => error.code === 64 && !error.stderr.includes('ERR_MODULE_NOT_FOUND'));
  }
});

test('watch CLI timeout succeeds with progress after cleanup; unexpected end and cleanup errors fail', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tendril-watch-')), module = join(directory, 'session.mjs');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(module, `
export async function attach({signal}) {
  return {session:{async *changes(){
    yield {kind:'materialized',revision:{"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","view":"local","executionManifestDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","policyDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},revisedOpIds:[]};
    if(process.env.FIXTURE_END)return;
    await new Promise((resolve,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
  }},detach(){if(process.env.FIXTURE_CLEANUP_FAIL)throw Object.assign(Error('detach failed'),{code:'CLEANUP_FAILED'});}};
}`);
  const args = [cli, '--fixture', module, 'watch', '--page', 'fixture', '--timeout', '1'];
  const result = await run(process.execPath, args);
  assert.deepEqual(JSON.parse(result.stderr), { watch: {
    mode: 'changes', cursor: null, revision: {"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","view":"local","executionManifestDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","policyDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}, reason: 'timeout',
  } });
  assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line).kind), ['status', 'materialized']);
  for (const [env, code] of [[{ FIXTURE_END: '1' }, 'SESSION_WATCH_ENDED'], [{ FIXTURE_CLEANUP_FAIL: '1' }, 'CLEANUP_FAILED']]) {
    await assert.rejects(run(process.execPath, args, { env: { ...process.env, ...env } }), error => {
      const result = JSON.parse(error.stderr);
      return error.code === 1 && result.error.code === code && result.watch.revision.digest === revision.digest;
    });
  }
});

