// SPDX-License-Identifier: MIT
// Inline copy editing: safe rendering, the admin-only copy reducer, and no lost overrides.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INLINE_COPY_FORMAT,
  copyTopicProgramSource,
  renderCopyHtml,
  vfsCopyStorage,
} from '../../docs/tutorial/shared/helpers/inline-copy.ts';

interface CopyState {
  entries: Record<string, string>;
  updatedAtMs: number;
}

interface CopyTx {
  author: string;
  authorTimestampMs: number;
  payload: { command: string; arguments: Record<string, unknown> };
}

interface CopyCtx {
  can: (role: string, author: string) => boolean;
}

interface CopyReduceResult {
  ok: boolean;
  code?: string;
  state?: CopyState;
}

interface CopyProgram {
  reduce: (state: CopyState | null, tx: CopyTx, ctx: CopyCtx) => CopyReduceResult;
  query: (state: CopyState | null, req: { query: string }) => CopyState;
}

interface CopyProgramModule {
  default: CopyProgram;
}

test('renderCopyHtml escapes raw HTML in the copy and in the variables', () => {
  const html = renderCopyHtml('Run **`ls -la`** on <img src=x onerror=alert(1)> for {who}', { who: '<b>Ada</b>' });
  assert.equal(html, 'Run <strong><code>ls -la</code></strong> on &lt;img src=x onerror=alert(1)&gt; for &lt;b&gt;Ada&lt;/b&gt;');
});

test('copyTopicProgramSource enforces administrator authority and handles set, setMany, reset, and resetAll', async () => {
  const source = copyTopicProgramSource({ role: 'administrator', maxKeys: 2, maxValueLength: 32 });
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)) as CopyProgramModule;
  const program = mod.default;

  const adminCtx: CopyCtx = { can: (role: string, author: string) => role === 'administrator' && author === 'owner' };
  const tx = (author: string, command: string, args: Record<string, unknown>, ts = 1000): CopyTx => ({
    author,
    authorTimestampMs: ts,
    payload: { command, arguments: args },
  });

  // Non-admin rejected
  assert.deepEqual(program.reduce(null, tx('guest', 'setCopy', { key: 'hero.title', value: 'Hacked' }), adminCtx), {
    ok: false, code: 'copy:admin_only',
  });

  // Invalid key / oversized value rejected
  assert.deepEqual(program.reduce(null, tx('owner', 'setCopy', { key: 'bad key', value: 'ok' }), adminCtx), {
    ok: false, code: 'copy:invalid_key',
  });
  assert.deepEqual(program.reduce(null, tx('owner', 'setCopy', { key: 'hero.title', value: 'x'.repeat(33) }), adminCtx), {
    ok: false, code: 'copy:invalid_value',
  });

  // Admin writes succeed and enforce maxKeys
  const r1 = program.reduce(null, tx('owner', 'setCopy', { key: 'hero.title', value: 'Hello **world**' }, 10), adminCtx);
  assert.equal(r1.ok, true);
  assert.ok(r1.state);
  const r2 = program.reduce(r1.state, tx('owner', 'setCopy', { key: 'hero.lead', value: 'Shared UNIX' }, 20), adminCtx);
  assert.equal(r2.ok, true);
  assert.ok(r2.state);
  assert.deepEqual(program.reduce(r2.state, tx('owner', 'setCopy', { key: 'hero.extra', value: 'Over cap' }, 30), adminCtx), {
    ok: false, code: 'copy:limit_reached',
  });

  // Query returns current entries
  assert.deepEqual(program.query(r2.state, { query: 'copy' }), {
    entries: { 'hero.title': 'Hello **world**', 'hero.lead': 'Shared UNIX' },
    updatedAtMs: 20,
  });

  // Reset one key and resetAll
  const r3 = program.reduce(r2.state, tx('owner', 'resetCopy', { key: 'hero.lead' }, 30), adminCtx);
  assert.ok(r3.state);
  assert.deepEqual(r3.state.entries, { 'hero.title': 'Hello **world**' });
  const r4 = program.reduce(r3.state, tx('owner', 'resetAllCopy', {}, 40), adminCtx);
  assert.ok(r4.state);
  assert.deepEqual(r4.state.entries, {});
});

test('an unreadable copy file refuses an edit instead of dropping the other overrides', async () => {
  let stored = JSON.stringify({ format: INLINE_COPY_FORMAT, entries: { 'hero.title': 'Kept' } });
  let readable = false;
  const store = vfsCopyStorage({
    file: () => ({
      async readText() { if (!readable) throw new Error('vfs:unreadable_file'); return stored; },
      async writeText(text: string) { stored = text; },
    }),
  });
  await assert.rejects(store.load(), /vfs:unreadable_file/);
  await assert.rejects(store.set('hero.lede', 'New'), /vfs:unreadable_file/);
  await assert.rejects(store.reset('hero.title'), /vfs:unreadable_file/);
  readable = true;
  assert.deepEqual(await store.load(), { 'hero.title': 'Kept' });
});
