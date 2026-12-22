import assert from 'node:assert/strict';
import { present } from '../../../scripts/test/helpers/present.mjs';
import { test } from 'node:test';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { runSessionCommand, withSession } from '../lib/session.mjs';
import { decodeHistoryEventsCursor, encodeHistoryEventsCursor } from '@tendriller/core/history-events';
import { pack } from '../lib/pack.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

async function directory(t) {
  const path = tempDir(t, 'session-tools-');
  return path;
}


/** What the commands below answer, the members these tests read.
 * @typedef {{ complete: boolean, results: { observation: { stored: boolean, operationId: string } }[], next: string,
 *   identity: { endpoint: { identity: unknown } }, capabilities: unknown, protocol: string, assessment: string }} Answer */
const answered = (/** @type {Promise<unknown>} */ answer) => /** @type {Promise<Answer>} */ (answer);
const facts = id => ({ applicationId: 'app', author: 'author', opId: 'proposal', operationId: id, stored: true, pending: null, materialized: null, finalized: false, excluded: false });
test('batch validates every envelope before storing any command', async () => {
  let calls = 0;
  await assert.rejects(runSessionCommand(fake({ session: { async command() { calls++; return {}; } } }), 'command-batch', [JSON.stringify([{ command: 'add', input: {}, operationId: 'one' }, null])]), /Every batch/);
  assert.equal(calls, 0);
});
test('default command acknowledges local storage without waiting for materialization or peers', async () => {
  const calls = [], observation = facts('stable');
  const operation = { inspect: async () => observation, materialized: () => assert.fail('not an authoring gate') };
  const session = { command: async (...args) => { calls.push(args); return operation; } };
  assert.deepEqual(await runSessionCommand(fake({ session }), 'command', ['post', '{"text":"offline"}'], { operation: 'stable', 'author-time': '1765000000000' }), observation);
  assert.deepEqual(calls, [['post', { text: 'offline' }, { operationId: 'stable', authorTimeMs: 1765000000000 }]]);
  await assert.rejects(runSessionCommand(fake({ session }), 'command', ['post', '{}'], { operation: 'x', 'author-time': '9223372036854775807' }), /safe integer/);
});
test('an explicit materialization wait preserves original stored intent on uncertainty', async () => {
  const failure = Error('wait interrupted'), observation = facts('original'), operation = { inspect: async () => observation, materialized: async () => { throw failure; } };
  const session = { command: async () => operation, operations: { get: async () => operation } };
  await assert.rejects(runSessionCommand(fake({ session }), 'command', ['post', '{}'], { operation: 'original', wait: 'materialized' }), (/** @type {Error & { code?: string, cause?: Error, cleanupError?: Error & { code?: string }, publication?: { operationId: string }, operation?: unknown }} */ error) => error === failure && error.operation === observation);
});
test('retry calls only the existing operation journal, never a replacement command', async () => {
  const observation = facts('original'), ids = [], session = { operations: { retry: async id => { ids.push(id); return { inspect: async () => observation }; } } };
  assert.deepEqual(await runSessionCommand(fake({ session }), 'retry', ['original']), observation); assert.deepEqual(ids, ['original']);
});
test('batch reports independent local facts and stops at an uncertain original', async () => {
  const calls = [], operation = id => ({ inspect: async () => facts(id) });
  const session = { command: async (_name, _input, /** @type {{ operationId?: string }} */ { operationId }) => { calls.push(operationId); if (operationId === 'two') throw Error('uncertain store reply'); return operation(operationId); }, operations: { get: async id => operation(id) } };
  const result = await answered(runSessionCommand(fake({ session }), 'command-batch', [JSON.stringify(['one', 'two', 'three'].map(operationId => ({ operationId, command: 'post', input: {} })))]));
  assert.deepEqual(calls, ['one', 'two']); assert.equal(result.complete, false); assert.equal(result.results[0].observation.stored, true); assert.equal(result.results[1].observation.operationId, 'two');
});

test('missing application setup reports the next step before issuing session work', async () => {
  let called = false;
  await assert.rejects(withSession(undefined, () => { called = true; }), /page attachment/);
  await assert.rejects(withSession(async () => ({ session: {} }), () => { called = true; }), /detach/);
  assert.equal(called, false);
  await assert.rejects(runSessionCommand(fake({ session: {} }), 'reducers', ['inspect']), (/** @type {Error & { code?: string, status?: number }} */ error) => error.code === 'OWNER_UNREACHABLE');
});

test('events read the log\'s commands as they happen from a cursor, by topic and page', async () => {
  const calls = [];
  const session = { history: async params => { calls.push(params); return { commands: [], next: 'n', more: false }; } };
  const start = encodeHistoryEventsCursor({ final: 'c1', pending: new Map() });
  const read = await answered(runSessionCommand(fake({ session }), 'events', [], { cursor: start, topics: '["notes"]', limit: '5' }));
  assert.deepEqual({ ...read, next: decodeHistoryEventsCursor(read.next).final }, { commands: [], next: 'n', more: false });
  // The final commands from the cursor, then (caught up) the provisional ones from the final place
  assert.deepEqual(calls, [{ final: true, topics: ['notes'], limit: 5, cursor: 'c1' }, { topics: ['notes'], limit: 256, cursor: 'n' }]);
  await assert.rejects(runSessionCommand(fake({ session }), 'events', [], { cursor: 'c1' }), { code: 'HISTORY_CURSOR_INVALID' });
});

test('a page attachment detaches on failed actions and cancellation', async () => {
  let detached = 0;
  const open = async () => ({ session: {}, async detach() { detached++; } });
  await assert.rejects(withSession(open, async () => { throw Error('action failed'); }), /action failed/);
  assert.equal(detached, 1);
  const controller = new AbortController();
  await withSession(open, async owned => { assert.equal(owned.mode, 'attach'); controller.abort(); await Promise.resolve(); }, { signal: controller.signal });
  assert.equal(detached, 2, 'cancellation detaches exactly once');
});

test('cancelling an event watch lets the read in flight finish before the attachment detaches', async () => {
  const { watchSession } = await import('../lib/session.mjs');
  const order = [], stop = new AbortController();
  let detached = false;
  const session = { signal: new AbortController().signal, status: { canAuthor: true }, revision: { digest: 'a'.repeat(64) },
    async *changes(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) { await new Promise(resolve => present(signal).addEventListener('abort', resolve, { once: true })); },
    async history() {
      // The deadline lands while a read is in flight; the read completes before detaching.
      queueMicrotask(() => stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })));
      await new Promise(resolve => setTimeout(resolve, 15));
      if (detached) throw Object.assign(Error('OWNER_UNREACHABLE'), { code: 'OWNER_UNREACHABLE' });
      order.push('read');
      return { commands: [], next: 'c', more: false };
    } };
  const result = await withSession(async () => ({ session: /** @type {import('../lib/session.mjs').SessionAttachment['session']} */ (fake(session)), async detach() { order.push('detach'); detached = true; } }),
    owned => watchSession(owned, () => {}, { signal: stop.signal, events: true }), { signal: stop.signal });
  assert.equal(result.reason, 'timeout', 'the deadline is a normal stop for a cooperative watch');
  assert.deepEqual(order, ['read', 'detach']);
});

test('an action that ignores cancellation is detached after the bounded grace, failing its pending owner request', async () => {
  const stop = new AbortController();
  let reject, detached = 0;
  const started = withSession(async () => ({ session: { query: () => new Promise((_, no) => { reject = no; }) }, async detach() { detached++; reject(Error('APPLICATION_SESSION_CLOSED')); } }),
    owned => owned.session.query(), { signal: stop.signal, detachGraceMs: 40 });
  await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' }));
  await assert.rejects(started, (/** @type {Error & { code?: string, cause?: Error, cleanupError?: Error & { code?: string }, publication?: { operationId: string }, operation?: unknown }} */ error) => error.code === 'invocation_timeout' && error.message === 'Invocation timed out' && error.cause?.message === 'APPLICATION_SESSION_CLOSED');
  assert.equal(detached, 1, 'detached exactly once');
});

test('cleanup failure does not overwrite the original action or operation evidence', async () => {
  const open = async () => ({ session: {}, async detach() { throw Object.assign(Error('cleanup failed'), { code: 'CLOSE_FAILED' }); } });
  const original = Object.assign(Error('publication verification failed'), { code: 'PUBLICATION_UNVERIFIED',
    publication: { operationId: 'original-release', outcome: 'committed', version: 1 } });
  await assert.rejects(withSession(open, async () => { throw original; }), (/** @type {Error & { code?: string, cause?: Error, cleanupError?: Error & { code?: string }, publication?: { operationId: string }, operation?: unknown }} */ error) =>
    error === original && error.code === 'PUBLICATION_UNVERIFIED' && error.cleanupError.code === 'CLOSE_FAILED' && error.publication.operationId === 'original-release');
  await assert.rejects(withSession(open, async () => 'successful action'), { code: 'CLOSE_FAILED' });
});

test('deadline remains the primary error when detaching rejects the pending action', async () => {
  const open = async () => ({ session: {}, async detach() { throw Error('secondary cleanup failure'); } });
  const controller = new AbortController();
  await assert.rejects(withSession(open, async () => {
    controller.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' }));
    throw Object.assign(Error('APPLICATION_SESSION_CLOSED'), { publication: { operationId: 'release-1', outcome: 'unknown' } });
  }, { signal: controller.signal }), (/** @type {Error & { code?: string, cause?: Error, cleanupError?: Error & { code?: string }, publication?: { operationId: string }, operation?: unknown }} */ error) => error.code === 'invocation_timeout' && error.message === 'Invocation timed out'
    && error.cause.message === 'APPLICATION_SESSION_CLOSED' && error.publication.operationId === 'release-1'
    && error.cleanupError.message === 'secondary cleanup failure');
});

test('an unreachable agent program is reported and never replaced by a second signer', async () => {
  let opened = 0;
  await assert.rejects(withSession(async () => { opened++; throw Object.assign(Error('owner offline'), { code: 'OWNER_UNREACHABLE' }); }, () => {}),
    (/** @type {Error & { code?: string, status?: number }} */ error) => error.code === 'OWNER_UNREACHABLE');
  assert.equal(opened, 1);
});

test('self and endpoint diagnostics expose the actual attachment provenance', async () => {
  const endpoint = { ownerInstanceId: 'owner', endpointId: 'endpoint', capabilities: ['queries'],
    identity: { agentBindingId: 'agent' }, context: { runId: 'review' } };
  /** @type {import('../lib/session.mjs').SessionAttachment} */
  const owned = fake({ mode: 'attach', session: { applicationId: 'application', identity: { publicKey: 'signer' }, endpoint,
    describe: async () => ({ id: 'definition' }), status: { phase: 'ready' }, endpoints: async () => [endpoint] } });
  assert.deepEqual(await runSessionCommand(owned, 'self', []), { mode: 'attach', page: null, applicationId: 'application',
    identity: { publicKey: 'signer' }, logId: null, endpoint });
  const diagnostic = await answered(runSessionCommand(owned, 'doctor', []));
  assert.deepEqual(diagnostic.identity.endpoint.identity, endpoint.identity); assert.deepEqual(diagnostic.capabilities, ['queries']);
  assert.equal(diagnostic.protocol, 'tendriller.diagnostics.v1'); assert.equal(diagnostic.assessment, 'ready');
  assert.deepEqual(await runSessionCommand(owned, 'endpoints', []), [endpoint]);
});

test('authored graphs retain exact bytes and reject incomplete, oversized or linked sources', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'index.html'), '<title>exact</title>');
  await writeFile(join(root, '.secret'), 'private');
  await mkdir(join(root, 'images')); await writeFile(join(root, 'images', 'pixel.bin'), Buffer.from([0, 255, 127]));
  assert.deepEqual(pack(root).files.map(file => file.path), ['images/pixel.bin', 'index.html']);
  assert.deepEqual(pack(root).files[0].bytes, Buffer.from([0, 255, 127]));
  assert.throws(() => pack(root, { entry: 'missing.html' }), /complete authored graph/);
  assert.throws(() => pack(root, { maxBytes: 4 }), /upload limit|total byte/);
  await symlink(join(root, 'index.html'), join(root, 'linked.html'));
  assert.throws(() => pack(root), /symlink/);
});

