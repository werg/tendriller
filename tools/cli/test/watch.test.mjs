import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchSession } from '../lib/session.mjs';
import { decodeHistoryEventsCursor } from '@tendriller/core/history-events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { present } from '../../../scripts/test/helpers/present.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./support/run-cli.mjs', import.meta.url));
const revision = {"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","stateRoot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","evidence":"cccccccccccccccccccccccccccccccc"};
const change = { kind: /** @type {const} */ ('materialized'), revision, changedTopics: [] };

const page = (commands, next, more = false) => ({ commands, next, more });
const quiet = (/** @type {AbortSignal | undefined} */ given) => { const signal = present(given); return new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); if (signal.aborted) resolve(); }); };

/** What an event watch emits. @typedef {{ events: { factId: string }[], cursor: string }} Page */

/** A history over `log` (`{ t, factId, final }`), paging by place like Chronolog's: final commands, then provisional ones. */
const fakeHistory = (log, calls = []) => async (/** @type {{ final?: boolean, cursor?: string, limit?: number, topics?: readonly string[] }} */ { final = false, cursor, limit = 50, ...rest } = {}) => {
  calls.push({ final, ...rest });
  const place = c => `${String(c.t).padStart(9, '0')}:${c.factId}`;
  const after = cursor ?? '';
  const listed = log.filter(c => place(c) > after && (!final || c.final)).sort((a, b) => place(a) < place(b) ? -1 : 1);
  const run = final ? listed : [...listed.filter(c => c.final), ...listed.filter(c => !c.final)];
  const taken = run.slice(0, limit);
  const last = final || taken.every(c => c.final) ? taken.at(-1) : taken.filter(c => c.final).at(-1);
  return page(taken.map(c => ({ domain: 'd', factId: c.factId, final: c.final, parts: [{ topic: 'notes', outcome: 'accepted' }] })), last ? place(last) : after, run.length > limit);
};

test('a quiet owner gives its history at once, without waiting for a new write', async () => {
  const stop = new AbortController(); let subscribed = false;
  const history = fakeHistory([{ t: 1, factId: 'settled', final: true }, { t: 2, factId: 'pending', final: false }]);
  const session = { revision,
    async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { subscribed = true; await quiet(signal); },
    async history(params) { assert.equal(subscribed, true, 'listen before reading so a write meanwhile is not lost'); return history(params); },
  };
  const output = [];
  await watchSession(fake({ session }), value => { output.push(value); stop.abort(); }, { signal: stop.signal, events: true });
  assert.equal(output.length, 1);
  assert.deepEqual(output[0].events.map(e => [e.factId, e.final]), [['settled', true], ['pending', false]]);
  assert.deepEqual({ ...output[0], events: undefined, cursor: undefined }, { kind: 'snapshot', revision, events: undefined, cursor: undefined, hasMore: false });
  assert.deepEqual([...decodeHistoryEventsCursor(output[0].cursor).pending.keys()], ['pending']);
});

test('event watches page with backpressure, read on from the last cursor after each change, deliver a provisional write at once and skip empty reads', async () => {
  const stop = new AbortController(), changed = Promise.withResolvers(), calls = [];
  const log = [{ t: 1, factId: 'a', final: true }, { t: 2, factId: 'b', final: true }];
  const history = fakeHistory(log, calls);
  const session = { revision,
    async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { await changed.promise; yield change; log.push({ t: 3, factId: 'c', final: false }); yield change; await quiet(signal); },
    history,
  };
  const output = [];
  const result = await watchSession(fake({ session }), async delivery => {
    const value = /** @type {Page} */ (delivery);
    output.push(value.events.map(e => e.factId));
    if (value.events.some(e => e.factId === 'b')) changed.resolve();
    if (value.events.some(e => e.factId === 'c')) stop.abort();
  }, { signal: stop.signal, events: true, topics: ['notes'], limit: 1 });
  // a, b one page each; the first change finds nothing new (no output); the second brings c, not final
  assert.deepEqual(output, [['a'], ['b'], ['c']]);
  assert.ok(calls.every(call => JSON.stringify(call.topics) === '["notes"]'));
  assert.deepEqual([...decodeHistoryEventsCursor(/** @type {string} */ (result.cursor)).pending.keys()], ['c']);
  assert.equal(result.reason, 'interrupted');
});

test('failed output keeps the cursor of the last page delivered', async () => {
  const failure = Error('stdout closed');
  const session = { revision, async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { await quiet(signal); },
    history: fakeHistory([{ t: 1, factId: 'a', final: true }, { t: 2, factId: 'b', final: true }]) };
  const delivered = [];
  await assert.rejects(watchSession(fake({ session }), value => { delivered.push(/** @type {Page} */ (value).cursor); if (delivered.length === 2) throw failure; }, { events: true, limit: 1 }), (/** @type {Error & { code?: string, status?: number, watch: { cursor: unknown, revision: unknown } }} */ error) => {
    assert.equal(/** @type {Error} */ (error), failure);
    assert.equal(error.watch.cursor, delivered[0]);
    return true;
  });
});

test('a read failure is a failure even when cancellation arrives meanwhile; cancellation alone is a normal stop', async () => {
  const stop = new AbortController(), failure = Object.assign(Error('CURSOR_INVALID'), { code: 'LOG_HISTORY_CURSOR_INVALID' });
  const failing = { revision, async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { await quiet(signal); },
    async history() { stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); throw failure; } };
  await assert.rejects(watchSession(fake({ session: failing }), () => {}, { signal: stop.signal, events: true }), (/** @type {Error & { code?: string, status?: number, watch: { cursor: unknown, revision: unknown } }} */ error) => error === failure && error.watch.cursor === null);
  const later = new AbortController();
  const cancelled = { revision, async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { await quiet(signal); },
    async history() { later.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); const error = Error('aborted'); error.name = 'AbortError'; throw error; } };
  assert.deepEqual(await watchSession(fake({ session: cancelled }), () => {}, { signal: later.signal, events: true }), { mode: 'events', cursor: null, revision: null, reason: 'timeout' });
});

test('change watches preserve their output and reject an unexplained stream end', async () => {
  const output = [];
  await assert.rejects(watchSession(fake({ session: { async *changes() { yield change; } } }), value => output.push(value)), (/** @type {Error & { code?: string, status?: number, watch: { cursor: unknown, revision: unknown } }} */ error) => {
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
  await assert.rejects(watchSession(fake({ mode: 'attach', session }), () => {}), (/** @type {Error & { code?: string, status?: number, watch: { cursor: unknown, revision: unknown } }} */ error) => {
    assert.equal(error.code, cause.code); assert.equal(error.status, 403);
    assert.match(error.message, /Owner connection lost: binding was revoked/);
    assert.equal(error.watch.revision, revision);
    return true;
  });
});

test('watch CLI rejects event options without event mode before importing a bootstrap', async () => {
  for (const flags of [['--cursor', 'old'], ['--topics', '[]'], ['--limit', '2'], ['--events', '--limit', '0'], ['--events', '--topics', '{}']]) {
    await assert.rejects(run(process.execPath, [cli, '--fixture', 'missing.mjs', 'watch', '--page', 'fixture', ...flags]),
      (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && !error.stderr.includes('ERR_MODULE_NOT_FOUND'));
  }
});

test('watch CLI timeout succeeds with progress after cleanup; unexpected end and cleanup errors fail', async t => {
  const directory = ownedTempDir('tendril-watch-'), module = join(directory, 'session.mjs');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(module, `
export async function attach({signal}) {
  return {session:{async *changes(){
    yield {kind:'materialized',revision:{"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","stateRoot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","evidence":"cccccccccccccccccccccccccccccccc"},changedTopics:[]};
    if(process.env.FIXTURE_END)return;
    await new Promise((resolve,reject)=>{if(signal.aborted)reject(signal.reason);else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
  }},detach(){if(process.env.FIXTURE_CLEANUP_FAIL)throw Object.assign(Error('detach failed'),{code:'CLEANUP_FAILED'});}};
}`);
  const args = [cli, '--fixture', module, 'watch', '--page', 'fixture', '--timeout', '1'];
  const result = await run(process.execPath, args);
  assert.deepEqual(JSON.parse(result.stderr), { watch: {
    mode: 'changes', cursor: null, revision: {"digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","stateRoot":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","evidence":"cccccccccccccccccccccccccccccccc"}, reason: 'timeout',
  } });
  assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line).kind), ['status', 'materialized']);
  for (const [env, code] of [[{ FIXTURE_END: '1' }, 'SESSION_WATCH_ENDED'], [{ FIXTURE_CLEANUP_FAIL: '1' }, 'CLEANUP_FAILED']]) {
    await assert.rejects(run(process.execPath, args, { env: { ...process.env, .../** @type {Record<string, string>} */ (env) } }), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => {
      const result = JSON.parse(error.stderr);
      return error.code === 1 && result.error.code === code && result.watch.revision.digest === revision.digest;
    });
  }
});

