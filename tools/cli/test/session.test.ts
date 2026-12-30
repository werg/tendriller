import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { present } from '../../../scripts/test/helpers/present.ts';
import { runSessionCommand, withSession, type SessionAttachment } from '../lib/session.ts';
import { pack } from '../lib/pack.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

const facts = (id: string) => ({ applicationId: 'app', author: 'author', opId: 'proposal', operationId: id, stored: true, pending: null, materialized: null, finalized: false, excluded: false });

test('retry calls only the existing operation journal, never a replacement command', async () => {
  const observation = facts('original'), ids: string[] = [], session = { operations: { retry: async (id: string) => { ids.push(id); return { inspect: async () => observation }; } } };
  assert.deepEqual(await runSessionCommand(fake({ session }), 'retry', ['original']), observation); assert.deepEqual(ids, ['original']);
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
  const { watchSession } = await import('../lib/session.ts');
  const order: string[] = [], stop = new AbortController();
  let detached = false;
  const session = { signal: new AbortController().signal, status: { canAuthor: true }, revision: { digest: 'a'.repeat(64) },
    async *changes({ signal }: { signal?: AbortSignal } = {}) { await new Promise(resolve => present(signal).addEventListener('abort', resolve, { once: true })); },
    async history() {
      // The deadline lands while a read is in flight; the read completes before detaching.
      queueMicrotask(() => stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })));
      await new Promise(resolve => setTimeout(resolve, 15));
      if (detached) throw Object.assign(Error('OWNER_UNREACHABLE'), { code: 'OWNER_UNREACHABLE' });
      order.push('read');
      return { commands: [], next: 'c', more: false };
    } };
  const result = await withSession(async () => ({ session: fake<SessionAttachment['session']>(session), async detach() { order.push('detach'); detached = true; } }),
    owned => watchSession(owned, () => {}, { signal: stop.signal, events: true }), { signal: stop.signal });
  assert.equal(result.reason, 'timeout', 'the deadline is a normal stop for a cooperative watch');
  assert.deepEqual(order, ['read', 'detach']);
});

test('an action that ignores cancellation is detached after the bounded grace, failing its pending owner request', async () => {
  const stop = new AbortController();
  let reject: (reason: Error) => void = () => {}, detached = 0;
  const started = withSession(async () => ({ session: { query: () => new Promise((_, no) => { reject = no; }) }, async detach() { detached++; reject(Error('APPLICATION_SESSION_CLOSED')); } }),
    owned => owned.session.query(), { signal: stop.signal, detachGraceMs: 40 });
  await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' }));
  await assert.rejects(started, (error: Error & { code?: string; cause?: Error }) => error.code === 'invocation_timeout' && error.message === 'Invocation timed out' && error.cause?.message === 'APPLICATION_SESSION_CLOSED');
  assert.equal(detached, 1, 'detached exactly once');
});

test('cleanup failure does not overwrite the original action or operation evidence', async () => {
  const open = async () => ({ session: {}, async detach() { throw Object.assign(Error('cleanup failed'), { code: 'CLOSE_FAILED' }); } });
  const original = Object.assign(Error('publication verification failed'), { code: 'PUBLICATION_UNVERIFIED',
    publication: { operationId: 'original-release', outcome: 'committed', version: 1 } });
  await assert.rejects(withSession(open, async () => { throw original; }), (error: Error & { code?: string; cleanupError?: Error & { code?: string }; publication?: { operationId: string } }) =>
    error === original && error.code === 'PUBLICATION_UNVERIFIED' && error.cleanupError?.code === 'CLOSE_FAILED' && error.publication?.operationId === 'original-release');
  await assert.rejects(withSession(open, async () => 'successful action'), { code: 'CLOSE_FAILED' });
});

test('an unreachable agent program is reported and never replaced by a second signer', async () => {
  let opened = 0;
  await assert.rejects(withSession(async () => { opened++; throw Object.assign(Error('owner offline'), { code: 'OWNER_UNREACHABLE' }); }, () => {}),
    (error: Error & { code?: string; status?: number }) => error.code === 'OWNER_UNREACHABLE');
  assert.equal(opened, 1);
});

test('authored graphs retain exact bytes and reject incomplete, oversized or linked sources', async t => {
  const root = tempDir(t, 'session-tools-');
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
