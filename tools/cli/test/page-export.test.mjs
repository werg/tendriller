import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PAGE_EXPORT_FORMAT,
  defaultQueryInput,
  describeQueries,
  exportPageData,
  exportWorkspaceData,
  summarizeExportValue,
} from '../lib/page-export.mjs';
import { runSessionCommand } from '../lib/session.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('defaultQueryInput and summarizeExportValue classify query schemas and shapes without leaking text', () => {
  assert.equal(defaultQueryInput({ type: 'null' }), null);
  assert.equal(defaultQueryInput({ type: ['null', 'string'] }), null);
  assert.deepEqual(defaultQueryInput({ type: 'object', properties: { limit: { type: 'number' } } }), {});
  assert.equal(defaultQueryInput({ type: 'object', required: ['threadId'], properties: { threadId: { type: 'string' } } }), undefined);
  assert.deepEqual(describeQueries({ queries: [{ name: 'dashboard', inputSchema: { type: 'null' } }] }), [
    { name: 'dashboard', inputSchema: { type: 'null' } },
  ]);

  const summary = summarizeExportValue({
    secretNote: 'TOP_SECRET_TEXT',
    items: [{ body: 'PRIVATE' }, { body: 'PRIVATE_2' }],
    counts: { a: 1, b: 2 },
    enabled: true,
  });
  assert.equal(summary.kind, 'object');
  assert.equal(summary.fields.items, 2);
  assert.equal(summary.fields.secretNote, 'string');
  assert.equal(JSON.stringify(summary).includes('TOP_SECRET_TEXT'), false);
  assert.equal(JSON.stringify(summary).includes('PRIVATE'), false);
});

test('exportPageData writes 0600 JSON snapshot, skips parameterized & unreadable queries, and returns counts only', async t => {
  const dir = tempDir(t, 'tendril-page-export-');

  const fakeSession = {
    applicationId: 'app-test-1',
    describe: () => ({
      id: 'daily-anchor',
      version: '6',
      queries: [
        { name: 'checkinsAll', inputSchema: { type: 'null' } },
        { name: 'settings', inputSchema: { type: 'null' } },
        { name: 'privateJournal', inputSchema: { type: 'null' } },
        { name: 'checkinsRange', inputSchema: { type: 'object', required: ['from', 'to'] } },
      ],
    }),
    extensions: {
      call: async name => (name === 'groups.status' ? [{ id: 'default', held: true }] : null),
    },
    query: async (name, arg) => {
      if (name === 'checkinsAll') {
        assert.equal(arg, null);
        return { revision: { digest: 'r1' }, value: [{ id: 'c1', note: 'PERSONAL_SECRET' }] };
      }
      if (name === 'settings') {
        assert.equal(arg, null);
        return { revision: { digest: 'r1' }, value: { reminders: { med: { enabled: true } }, preferences: { voiceLanguage: 'en-US' } } };
      }
      if (name === 'privateJournal') {
        throw Object.assign(Error('GROUP_KEY_MISSING'), { code: 'GROUP_KEY_MISSING' });
      }
      throw Error(`unexpected query ${name}`);
    },
  };

  const fakeWorkspace = {
    root: dir,
    paths: { secret: join(dir, '.tendriller') },
    page: async slug => ({ slug, id: 'g6yo5tvge7w6', name: 'Daily Anchor', application: { id: 'app-test-1' } }),
    pages: async () => [
      { slug: 'recovery', id: 'g6yo5tvge7w6', name: 'Daily Anchor', initialized: true, application: { id: 'app-test-1' } },
      { slug: 'draft-uninit', id: 'zzzzzzzzzzzz', name: 'Draft', initialized: false, application: { id: 'app-draft' } },
    ],
  };

  const outFile = join(dir, 'backup.json');
  const res = await exportPageData(fake(fakeWorkspace), 'recovery', {
    outPath: outFile,
    attach: async () => ({ session: fakeSession, detach: async () => {} }),
  });

  assert.equal(res.format, PAGE_EXPORT_FORMAT);
  assert.equal(res.queryCount, 2);
  assert.equal(res.skippedCount, 2);
  assert.equal(res.summary.checkinsAll.count, 1);
  assert.equal(res.skipped.checkinsRange.reason, 'requires_input');
  assert.equal(res.skipped.privateJournal.code, 'GROUP_KEY_MISSING');
  assert.equal(JSON.stringify(res).includes('PERSONAL_SECRET'), false, 'stdout summary must never expose private content');

  const st = await stat(outFile);
  assert.equal(st.mode & 0o777, 0o600);
  const disk = JSON.parse(await readFile(outFile, 'utf8'));
  assert.equal(disk.queries.checkinsAll.value[0].note, 'PERSONAL_SECRET');

  const wsRes = await exportWorkspaceData(fake(fakeWorkspace), {
    outDir: join(dir, 'ws-export'),
    attach: async () => ({ session: fakeSession, detach: async () => {} }),
  });
  assert.equal(wsRes.exportedCount, 1);
  assert.equal(wsRes.failedCount, 0);
  assert.equal(wsRes.exported[0].slug, 'recovery');
});

/** A query answered by the fake below: its name and input echoed. @typedef {{ value: { input: unknown } }} Answer */
test('runSessionCommand query infers null for zero-arg null-schema queries and retries on expected null', async () => {
  const calls = [];
  const owned = {
    session: {
      describe: async () => ({
        queries: [
          { name: 'dashboard', inputSchema: { type: 'null' } },
          { name: 'search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
        ],
      }),
      query: async (name, input) => {
        calls.push({ name, input });
        if (name === 'legacyNull' && input !== null) {
          throw Object.assign(Error('APPLICATION_INPUT_INVALID:$ expected null, got object'), { code: 'APPLICATION_INPUT_INVALID' });
        }
        return { value: { ok: true, name, input } };
      },
    },
  };

  const r1 = /** @type {Answer} */ (await runSessionCommand(fake(owned), 'query', ['dashboard']));
  assert.equal(r1.value.input, null);

  const r2 = /** @type {Answer} */ (await runSessionCommand(fake(owned), 'query', ['search']));
  assert.deepEqual(r2.value.input, {});

  const r3 = /** @type {Answer} */ (await runSessionCommand(fake(owned), 'query', ['legacyNull']));
  assert.equal(r3.value.input, null);
  assert.equal(calls.filter(c => c.name === 'legacyNull').length, 2);
});
