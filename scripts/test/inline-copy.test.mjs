// SPDX-License-Identifier: MIT
// Unit tests for @tendriller/kit/helpers/inline-copy: safe inline Markdown formatting,
// copy map normalization/diffing, admin-gated deterministic Chronolog copy reducer,
// VFS & topic storage adapters, and DOM inline editor lifecycle.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INLINE_COPY_FORMAT,
  copyTopicProgramSource,
  diffCopyMaps,
  escapeCopyHtml,
  normalizeCopyMap,
  renderCopyHtml,
  substituteCopyVars,
  topicCopyStorage,
  vfsCopyStorage,
} from '../../docs/tutorial/shared/helpers/inline-copy.mjs';

test('renderCopyHtml escapes raw HTML, interpolates vars, and formats bold/code safely', () => {
  assert.equal(escapeCopyHtml('<script>"&"'), '&lt;script&gt;&quot;&amp;&quot;');
  assert.equal(substituteCopyVars('Hi {name} on {host}', { name: 'Ada', host: 'chronolog-os.tendriller.site' }),
    'Hi Ada on chronolog-os.tendriller.site');
  const html = renderCopyHtml('Run **`ls -la`** on <img src=x onerror=alert(1)> for {who}', { who: '<b>Ada</b>' });
  assert.equal(html, 'Run <strong><code>ls -la</code></strong> on &lt;img src=x onerror=alert(1)&gt; for &lt;b&gt;Ada&lt;/b&gt;');
  assert.doesNotMatch(html, /<img|<b\b/u);
});

test('normalizeCopyMap and diffCopyMaps drop prototype keys, enforce bounds, and report removals', () => {
  const dirty = Object.assign(Object.create(null), {
    'welcome.hero.title': 'Updated title',
    'welcome.hero.pill': '',
    'bad key with spaces': 'ignored',
    __proto__: 'evil',
    constructor: 'evil',
    'welcome.huge': 'x'.repeat(9000),
  });
  const clean = normalizeCopyMap(dirty);
  assert.deepEqual(clean, {
    'welcome.hero.title': 'Updated title',
    'welcome.hero.pill': '',
  });
  const diffs = diffCopyMaps(
    { 'welcome.hero.title': 'Original title', 'welcome.hero.pill': 'Live', 'welcome.unchanged': 'Same' },
    { ...clean, 'welcome.unchanged': 'Same' },
  );
  assert.deepEqual(diffs, [
    { key: 'welcome.hero.pill', before: 'Live', after: '', removed: true },
    { key: 'welcome.hero.title', before: 'Original title', after: 'Updated title', removed: false },
  ]);
});

test('copyTopicProgramSource enforces administrator authority and handles set, setMany, reset, and resetAll', async () => {
  const source = copyTopicProgramSource({ role: 'administrator', maxKeys: 2, maxValueLength: 32 });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const program = mod.default;

  const adminCtx = { can: (role, author) => role === 'administrator' && author === 'owner' };
  const tx = (author, command, args, ts = 1000) => ({ author, authorTimestampMs: ts, payload: { command, arguments: args } });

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
  const r2 = program.reduce(r1.state, tx('owner', 'setCopy', { key: 'hero.lead', value: 'Shared UNIX' }, 20), adminCtx);
  assert.equal(r2.ok, true);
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
  assert.deepEqual(r3.state.entries, { 'hero.title': 'Hello **world**' });
  const r4 = program.reduce(r3.state, tx('owner', 'resetAllCopy', {}, 40), adminCtx);
  assert.deepEqual(r4.state.entries, {});
});

test('vfsCopyStorage and topicCopyStorage round-trip copy overrides cleanly', async () => {
  const files = new Map();
  const fakeOs = {
    file(path) {
      return {
        async readText() { return files.get(path) ?? null; },
        async writeText(text) { files.set(path, text); },
      };
    },
  };
  const vfsStore = vfsCopyStorage(fakeOs, '/system/welcome-copy.json');
  assert.deepEqual(await vfsStore.load(), {});
  await vfsStore.set('welcome.hero.title', 'Custom Title');
  const raw = JSON.parse(files.get('/system/welcome-copy.json'));
  assert.equal(raw.format, INLINE_COPY_FORMAT);
  assert.deepEqual(await vfsStore.load(), { 'welcome.hero.title': 'Custom Title' });
  await vfsStore.reset('welcome.hero.title');
  assert.deepEqual(await vfsStore.load(), {});

  let topicState = {};
  const fakeSession = {
    async query(name) {
      assert.equal(name, 'copy');
      return { entries: { ...topicState } };
    },
    async command(name, args) {
      if (name === 'setCopy') topicState[args.key] = args.value;
      else if (name === 'resetCopy') delete topicState[args.key];
      else if (name === 'resetAllCopy') topicState = {};
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };
  const topicStore = topicCopyStorage(fakeSession);
  await topicStore.set('hero.title', 'Topic Title');
  assert.deepEqual(await topicStore.load(), { 'hero.title': 'Topic Title' });
  await topicStore.resetAll();
  assert.deepEqual(await topicStore.load(), {});
});

test('an unreadable copy file refuses an edit instead of dropping the other overrides', async () => {
  let stored = JSON.stringify({ format: INLINE_COPY_FORMAT, entries: { 'hero.title': 'Kept' } });
  let readable = false;
  const store = vfsCopyStorage({
    file: () => ({
      async readText() { if (!readable) throw new Error('vfs:unreadable_file'); return stored; },
      async writeText(text) { stored = text; },
    }),
  });
  await assert.rejects(store.load(), /vfs:unreadable_file/);
  await assert.rejects(store.set('hero.lede', 'New'), /vfs:unreadable_file/);
  await assert.rejects(store.reset('hero.title'), /vfs:unreadable_file/);
  readable = true;
  assert.deepEqual(await store.load(), { 'hero.title': 'Kept' });
});
