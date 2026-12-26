import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchSession } from '../lib/session.ts';
import { decodeHistoryEventsCursor } from '@tendriller/core/history-events';
import { execFile, type ExecFileException } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { present } from '../../../scripts/test/helpers/present.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./support/run-cli.ts', import.meta.url));
const revision = { digest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', stateRoot: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', evidence: 'cccccccccccccccccccccccccccccccc' };
const change = { kind: 'materialized' as const, revision, changedTopics: [] };

interface LogEntry { t: number; factId: string; final: boolean }
interface HistoryParams { final?: boolean; cursor?: string; limit?: number; topics?: readonly string[] }

const page = (commands: { domain?: string; factId?: string; final?: boolean; parts?: { topic: string; command: string; outcome?: 'accepted' | 'rejected' | 'fuel_exhausted' | 'yielded' }[] }[], next: string, more = false) => ({ commands, next, more });
const quiet = (given: AbortSignal | undefined) => {
  const signal = present(given);
  return new Promise<void>(resolve => {
    signal.addEventListener('abort', () => resolve(), { once: true });
    if (signal.aborted) resolve();
  });
};

/** What an event watch emits. */
interface Page { events: { factId: string; final?: boolean }[]; cursor: string }

/** A history over `log` (`{ t, factId, final }`), paging by place like Chronolog's: final commands, then provisional ones. */
const fakeHistory = (log: LogEntry[], calls: HistoryParams[] = []) => async ({ final = false, cursor, limit = 50, ...rest }: HistoryParams = {}) => {
  calls.push({ final, ...rest });
  const place = (c: LogEntry) => `${String(c.t).padStart(9, '0')}:${c.factId}`;
  const after = cursor ?? '';
  const listed = log.filter(c => place(c) > after && (!final || c.final)).sort((a, b) => place(a) < place(b) ? -1 : 1);
  const items = final ? listed : [...listed.filter(c => c.final), ...listed.filter(c => !c.final)];
  const taken = items.slice(0, limit);
  const last = final || taken.every(c => c.final) ? taken.at(-1) : taken.filter(c => c.final).at(-1);
  return page(taken.map(c => ({ domain: 'd', factId: c.factId, final: c.final, parts: [{ topic: 'notes', command: 'add', outcome: 'accepted' }] })), last ? place(last) : after, items.length > limit);
};

test('a quiet owner gives its history at once, without waiting for a new write', async () => {
  const stop = new AbortController(); let subscribed = false;
  const history = fakeHistory([{ t: 1, factId: 'settled', final: true }, { t: 2, factId: 'pending', final: false }]);
  const session = { revision,
    async *changes({ signal }: { signal?: AbortSignal } = {}) { subscribed = true; await quiet(signal); },
    async history(params?: HistoryParams) { assert.equal(subscribed, true, 'listen before reading so a write meanwhile is not lost'); return history(params); },
  };
  const output: Page[] = [];
  await watchSession(fake({ session }), value => { output.push(value as Page); stop.abort(); }, { signal: stop.signal, events: true });
  assert.equal(output.length, 1);
  assert.deepEqual(output[0].events.map(e => [e.factId, e.final]), [['settled', true], ['pending', false]]);
  assert.deepEqual({ ...output[0], events: undefined, cursor: undefined }, { kind: 'snapshot', revision, events: undefined, cursor: undefined, hasMore: false });
  assert.deepEqual([...decodeHistoryEventsCursor(output[0].cursor).pending.keys()], ['pending']);
});

test('event watches page with backpressure, read on from the last cursor after each change, deliver a provisional write at once and skip empty reads', async () => {
  const stop = new AbortController(), changed = Promise.withResolvers(), calls: HistoryParams[] = [];
  const log: LogEntry[] = [{ t: 1, factId: 'a', final: true }, { t: 2, factId: 'b', final: true }];
  const history = fakeHistory(log, calls);
  const session = { revision,
    async *changes({ signal }: { signal?: AbortSignal } = {}) { await changed.promise; yield change; log.push({ t: 3, factId: 'c', final: false }); yield change; await quiet(signal); },
    history,
  };
  const output: string[][] = [];
  const result = await watchSession(fake({ session }), async delivery => {
    const value = delivery as Page;
    output.push(value.events.map(e => e.factId));
    if (value.events.some(e => e.factId === 'b')) changed.resolve();
    if (value.events.some(e => e.factId === 'c')) stop.abort();
  }, { signal: stop.signal, events: true, topics: ['notes'], limit: 1 });
  // a, b one page each; the first change finds nothing new (no output); the second brings c, not final
  assert.deepEqual(output, [['a'], ['b'], ['c']]);
  assert.ok(calls.every(call => JSON.stringify(call.topics) === '["notes"]'));
  assert.deepEqual([...decodeHistoryEventsCursor(result.cursor as string).pending.keys()], ['c']);
  assert.equal(result.reason, 'interrupted');
});

test('failed output keeps the cursor of the last page delivered', async () => {
  const failure = Error('stdout closed');
  const session = { revision, async *changes({ signal }: { signal?: AbortSignal } = {}) { await quiet(signal); },
    history: fakeHistory([{ t: 1, factId: 'a', final: true }, { t: 2, factId: 'b', final: true }]) };
  const delivered: string[] = [];
  await assert.rejects(watchSession(fake({ session }), value => { delivered.push((value as Page).cursor); if (delivered.length === 2) throw failure; }, { events: true, limit: 1 }), (error: Error & { watch: { cursor: unknown; revision: unknown } }) => {
    assert.equal(error, failure);
    assert.equal(error.watch.cursor, delivered[0]);
    return true;
  });
});

test('a read failure is a failure even when cancellation arrives meanwhile; cancellation alone is a normal stop', async () => {
  const stop = new AbortController(), failure = Object.assign(Error('CURSOR_INVALID'), { code: 'LOG_HISTORY_CURSOR_INVALID' });
  const failing = { revision, async *changes({ signal }: { signal?: AbortSignal } = {}) { await quiet(signal); },
    async history() { stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); throw failure; } };
  await assert.rejects(watchSession(fake({ session: failing }), () => {}, { signal: stop.signal, events: true }), (error: Error & { code?: string; watch: { cursor: unknown } }) => error === failure && error.watch.cursor === null);
  const later = new AbortController();
  const cancelled = { revision, async *changes({ signal }: { signal?: AbortSignal } = {}) { await quiet(signal); },
    async history() { later.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })); const error = Error('aborted'); error.name = 'AbortError'; throw error; } };
  assert.deepEqual(await watchSession(fake({ session: cancelled }), () => {}, { signal: later.signal, events: true }), { mode: 'events', cursor: null, revision: null, reason: 'timeout' });
});

test('change watches preserve their output and reject an unexplained stream end', async () => {
  const output: unknown[] = [];
  await assert.rejects(watchSession(fake({ session: { async *changes() { yield change; } } }), value => output.push(value)), (error: Error & { code?: string; watch: { cursor: unknown; revision: unknown } }) => {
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
  await assert.rejects(watchSession(fake({ mode: 'attach', session }), () => {}), (error: Error & { code?: string; status?: number; watch: { revision: unknown } }) => {
    assert.equal(error.code, cause.code); assert.equal(error.status, 403);
    assert.match(error.message, /Owner connection lost: binding was revoked/);
    assert.equal(error.watch.revision, revision);
    return true;
  });
});

test('watch CLI rejects event options without event mode before importing a bootstrap', async () => {
  for (const flags of [['--cursor', 'old'], ['--topics', '[]'], ['--limit', '2'], ['--events', '--limit', '0'], ['--events', '--topics', '{}']]) {
    await assert.rejects(run(process.execPath, [cli, '--fixture', 'missing.mjs', 'watch', '--page', 'fixture', ...flags]),
      (error: ExecFileException & { stdout: string; stderr: string }) => error.code === 64 && !error.stderr.includes('ERR_MODULE_NOT_FOUND'));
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
    mode: 'changes', cursor: null, revision: { digest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', stateRoot: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', evidence: 'cccccccccccccccccccccccccccccccc' }, reason: 'timeout',
  } });
  assert.deepEqual(result.stdout.trim().split('\n').map(line => JSON.parse(line).kind), ['status', 'materialized']);
  const cases: [Record<string, string>, string][] = [[{ FIXTURE_END: '1' }, 'SESSION_WATCH_ENDED'], [{ FIXTURE_CLEANUP_FAIL: '1' }, 'CLEANUP_FAILED']];
  for (const [env, code] of cases) {
    await assert.rejects(run(process.execPath, args, { env: { ...process.env, ...env } }), (error: ExecFileException & { stdout: string; stderr: string }) => {
      const parsed = JSON.parse(error.stderr);
      return error.code === 1 && parsed.error.code === code && parsed.watch.revision.digest === revision.digest;
    });
  }
});
