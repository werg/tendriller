// What a private page's document asks for at once (scripts/lib/page-boot.ts): all that its shell, its
// Worker and a first app import, each file once, and no file that is loaded only when it is used.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { pageBootFiles } from '../lib/page-boot.ts';
import { appEntries } from '../lib/page-roots.ts';
import { tempDir } from './helpers/temp-dir.ts';

test('a page asks at once for what its shell, its Worker and its app import', async t => {
  const directory = await tempDir(t, 'page-boot-');
  await mkdir(join(directory, 'chunks'));
  for (const [file, source] of Object.entries({
    'kit-private-shell.mjs': 'import{a}from"./chunks/shared.mjs";import"./chunks/view.mjs";a();const later=()=>import("./chunks/rare.mjs");export{later};',
    'kit-page-worker.mjs': 'import * as log from"./chunks/log.mjs";export{b}from"./chunks/shared.mjs";log.open();',
    'kit-names.mjs': 'import"./chunks/view.mjs";import"./chunks/names.mjs";',
    'chunks/shared.mjs': 'export const a=()=>1,b=2;',
    'chunks/view.mjs': 'import"./shared.mjs";',
    'chunks/log.mjs': 'import"./shared.mjs";export const open=()=>import("./rare.mjs");',
    'chunks/ahead.mjs': 'import"./log.mjs";import"./tree.mjs";',
    'chunks/tree.mjs': '', 'chunks/names.mjs': '', 'chunks/rare.mjs': '',
  })) await writeFile(join(directory, file), source);
  assert.deepEqual(pageBootFiles(directory, { ahead: ['chunks/ahead.mjs'], app: ['kit-names.mjs'] }), {
    shell: ['kit-private-shell.mjs', 'chunks/shared.mjs', 'chunks/view.mjs'],
    worker: ['kit-page-worker.mjs', 'chunks/ahead.mjs', 'chunks/log.mjs', 'chunks/tree.mjs'],
    app: ['kit-names.mjs', 'chunks/names.mjs'],
  });
  assert.throws(() => pageBootFiles(directory, { ahead: ['chunks/gone.mjs'], app: [] }), /produced no chunks\/gone\.mjs/u);
});

test('an app made from the first template imports its page\'s and its programs\' modules', () => {
  const entries = appEntries(fileURLToPath(new URL('../../docs/tutorial/templates', import.meta.url)), 'notes');
  assert.ok(entries.includes('kit-boot-fetch.mjs') && entries.includes('kit-retained-feed.mjs'), entries.join(' '));
  assert.ok(!entries.includes('kit-page-worker.mjs') && !entries.includes('kit-devices-view.mjs'), entries.join(' '));
});
