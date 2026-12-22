import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { attachPageErrorCollector, clearPageErrors, PAGE_ERROR_SIGNAL_TOPIC, readPageErrors } from '../lib/agent.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('attachPageErrorCollector verifies admitted senders, persists bounded page-errors.jsonl, and supports read/clear', async t => {
  const dir = tempDir(t, 'tendril-page-errors-');
  const pageDir = join(dir, 'pages', 'p123');
  const admittedKey = 'a'.repeat(3904);
  const strangerKey = 'b'.repeat(3904);

  const queue = [];
  const wakes = [];
  const push = item => { queue.push(item); wakes.splice(0).forEach(fn => fn()); };
  const session = {
    identity: { publicKey: 'c'.repeat(3904) },
    can(_cap, actor) { return actor === admittedKey; },
    signals: {
      subscribe(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal?.aborted) {
              if (queue.length) { yield queue.shift(); continue; }
              await new Promise(resolve => {
                const wake = () => { signal?.removeEventListener('abort', wake); resolve(); };
                wakes.push(wake);
                signal?.addEventListener('abort', wake, { once: true });
              });
            }
          },
        };
      },
    },
  };

  const reports = [];
  const collector = attachPageErrorCollector(fake(session), {
    directory: pageDir,
    pageId: 'p123',
    slug: 'tendriller-hub',
    handle: 'tendriller-hub',
    report: ev => reports.push(ev),
  });
  t.after(() => collector.close());

  // Stranger signal is ignored; admitted member signal is persisted and reported.
  push({ authorId: strangerKey, topic: PAGE_ERROR_SIGNAL_TOPIC, payload: { message: 'forged error' } });
  push({
    authorId: admittedKey,
    topic: PAGE_ERROR_SIGNAL_TOPIC,
    payload: {
      id: 'err-1',
      at: Date.now(),
      kind: 'report',
      message: 'Preview load failed: ENDPOINT_REQUEST_LIMIT',
      context: 'tool:copy-editor',
      route: '#/tools/copy-editor',
      version: 2,
    },
  });

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].event, 'page_error');
  assert.equal(reports[0].error.message, 'Preview load failed: ENDPOINT_REQUEST_LIMIT');

  const workspace = {
    paths: { pages: join(dir, 'pages') },
    async pages() { return [{ id: 'p123', slug: 'tendriller-hub' }]; },
  };
  const listed = await readPageErrors(fake(workspace), 'tendriller-hub');
  assert.equal(listed.count, 1);
  assert.equal(listed.errors[0].route, '#/tools/copy-editor');

  const cleared = await clearPageErrors(fake(workspace), 'tendriller-hub');
  assert.deepEqual(cleared.cleared, ['tendriller-hub']);
  assert.equal((await readPageErrors(fake(workspace), 'tendriller-hub')).count, 0);
});
