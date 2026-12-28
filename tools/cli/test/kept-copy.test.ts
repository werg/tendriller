import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { joinConfigs, holdsPrivateFiles, readKeptCopy, readKeptLink, saveAfterCommand, writeKeptCopy } from '../lib/kept-copy.ts';
import { KEPT_FILE, findWorkspace, openWorkspace, type WorkspaceConfig } from '../lib/workspace.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
const put = async (root: string, files: Record<string, unknown>): Promise<void> => {
  for (const [path, value] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : json(value));
  }
};
const read = (root: string, path: string): Promise<string> => readFile(join(root, path), 'utf8');
const config = (pages: Record<string, { id: string; handle?: string }> = {}, agent = { id: 'ag_one', handle: 'cook' }): WorkspaceConfig =>
  ({ schemaVersion: 1, service: 'https://service.test', agent, pages });
const page = (id: string, handle = id) => ({ id, handle });

/** A workspace as a session leaves it, with what belongs to its machine only. */
async function session(t: TestContext): Promise<string> {
  const root = join(tempDir(t, 'kept-copy-'), 'live');
  await put(root, {
    'tendriller.json': config({ notes: page('p1') }),
    '.gitignore': '.tendriller/\n',
    'pages/notes/page.mjs': 'one\n',
    'pages/notes/node_modules/x/index.js': 'x',
    '.tendriller/agent/signing-key.json': { privateKey: 'k' },
    '.tendriller/agent/wrap-key.json': { privateKey: 'w' },
    '.tendriller/agent/credential.json': { token: 't' },
    '.tendriller/agent/listening/p1.json': { next: '1' },
    '.tendriller/pages/p1/page.json': { id: 'p1' },
    '.tendriller/pages/p1/log.sqlite': 'store',
    '.tendriller/pages/p1/log.sqlite-wal': 'wal',
    '.tendriller/agent/daemon.json': { pid: 1 },
    '.tendriller/agent/attach.json': { token: 'local' },
    '.tendriller/agent/owner/endpoint.json': '{}',
    '.tendriller/agent/on-demand.log': 'log',
    '.tendriller/connections/github.json': { token: 'other service' },
    '.tendriller/sessions/leases/a.json': '{}',
    '.tendriller/bin/tendril': '#!/bin/sh\n',
  });
  return root;
}

test('a replaced machine gets back the agent, its pages and its source, and nothing that was the old machine’s', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  assert.deepEqual((({ written, conflicts, skipped }) => ({ written, conflicts, skipped }))(await writeKeptCopy(one, folder)), { written: 8, conflicts: [], skipped: [] });
  for (const path of [
    'pages/notes/node_modules',
    '.tendriller/pages/p1/log.sqlite',
    '.tendriller/agent/owner',
    '.tendriller/agent/daemon.json',
    '.tendriller/agent/attach.json',
    '.tendriller/agent/on-demand.log',
    '.tendriller/connections',
    '.tendriller/sessions',
    '.tendriller/bin',
    '.tendriller/agent/kept.json',
  ]) {
    assert.equal(existsSync(join(folder, path)), false, path);
  }
  assert.equal((await readKeptCopy(two, folder)).read, 8);
  for (const path of ['tendriller.json', 'pages/notes/page.mjs', '.tendriller/agent/signing-key.json', '.tendriller/agent/listening/p1.json', '.tendriller/pages/p1/page.json']) {
    assert.equal(await read(two, path), await read(one, path), path);
  }
  assert.equal(existsSync(join(two, KEPT_FILE)), false, 'the restored workspace is one to work in');
  if (process.platform !== 'win32') {
    // Whatever modes the folder gave the files
    await chmod(join(folder, '.tendriller/agent/signing-key.json'), 0o644);
    const three = join(tempDir(t, 'kept-copy-'), 'live');
    await readKeptCopy(three, folder);
    assert.equal((await stat(join(three, '.tendriller/agent/signing-key.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(three, '.tendriller/agent'))).mode & 0o777, 0o700);
  }
  assert.equal((await writeKeptCopy(one, folder)).written, 0, 'nothing changed, nothing is written');
});

test('two sessions of one agent keep each other’s pages and edits', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  // Each creates a page; the second to save has not seen the first one's
  await put(one, { 'tendriller.json': config({ notes: page('p1'), list: page('p2') }), 'pages/list/page.mjs': 'list\n', '.tendriller/pages/p2/page.json': { id: 'p2' } });
  await put(two, { 'tendriller.json': config({ notes: page('p1'), plan: page('p3') }), 'pages/plan/page.mjs': 'plan\n' });
  await writeKeptCopy(one, folder);
  await writeKeptCopy(two, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(folder, 'tendriller.json')).pages).sort(), ['list', 'notes', 'plan']);
  await readKeptCopy(one, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(one, 'tendriller.json')).pages).sort(), ['list', 'notes', 'plan']);
  assert.equal(await read(one, 'pages/plan/page.mjs'), 'plan\n');
  await readKeptCopy(two, folder);
  // An edit and a removal on one side reach the other, which touched neither
  await writeFile(join(one, 'pages/notes/page.mjs'), 'two, longer\n');
  await rm(join(one, 'pages/list/page.mjs'));
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  assert.equal(await read(two, 'pages/notes/page.mjs'), 'two, longer\n');
  assert.equal(existsSync(join(two, 'pages/list/page.mjs')), false);
});

test('two sessions that register pages at the same moment both keep them', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  const three = join(tempDir(t, 'kept-copy-'), 'live');
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  await put(one, { 'tendriller.json': config({ notes: page('p1'), list: page('p2') }) });
  await put(two, { 'tendriller.json': config({ notes: page('p1'), plan: page('p3') }) });
  const before = await read(folder, 'tendriller.json');
  await writeKeptCopy(one, folder);
  // The second read the copy before the first one saved, so its list replaces the first one's
  await writeFile(join(folder, 'tendriller.json'), before);
  await writeKeptCopy(two, folder);
  await writeFile(join(folder, 'tendriller.json'), json(config({ notes: page('p1'), plan: page('p3') })));
  await readKeptCopy(three, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(three, 'tendriller.json')).pages), ['list', 'notes', 'plan']);
  assert.equal(existsSync(join(three, '.tendriller/registrations')), false);
  // Neither takes the other's list for a removal of its own page
  await readKeptCopy(one, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(one, 'tendriller.json')).pages).sort(), ['list', 'notes', 'plan']);
  // The next save puts the list right, and a page that one removes stays removed
  await writeKeptCopy(three, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(folder, 'tendriller.json')).pages), ['list', 'notes', 'plan']);
  await put(three, { 'tendriller.json': config({ notes: page('p1'), plan: page('p3') }) });
  await writeKeptCopy(three, folder);
  assert.equal(existsSync(join(folder, '.tendriller/registrations/list.json')), false);
  assert.deepEqual(Object.keys(JSON.parse(await read(folder, 'tendriller.json')).pages), ['notes', 'plan']);
});

test('a file too large to keep is not taken for a removed one, on either side', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  const file = 'pages/notes/data.json';
  await writeFile(join(one, file), 'small');
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  const large = 'x'.repeat(16 * 1024 * 1024 + 1);
  await writeFile(join(two, file), large);
  assert.deepEqual((await writeKeptCopy(two, folder)).skipped, [file]);
  assert.equal(await read(folder, file), 'small', 'the last one that fitted stays');
  await writeFile(join(one, file), 'changed');
  await writeKeptCopy(one, folder);
  assert.deepEqual((await readKeptCopy(two, folder)).skipped, [file]);
  assert.equal(await read(two, file), large);
});

test('an edit made while a save runs reaches the copy with the next one', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const file = join(one, 'pages/notes/page.mjs');
  await writeKeptCopy(one, folder);
  let last = '';
  let stop = false;
  const editing = (async () => {
    for (let i = 0; !stop; i++) {
      last = `edit ${String(i).padStart(9, '0')}\n`;
      await writeFile(file, last);
    }
  })();
  for (let i = 0; i < 25; i++) await saveAfterCommand(one, (value: unknown) => assert.fail(JSON.stringify(value)));
  stop = true;
  await editing;
  await saveAfterCommand(one);
  assert.equal(await read(folder, 'pages/notes/page.mjs'), last);
  // With nothing changed the folder is left alone, unless the copy in it is gone
  const marker = await stat(join(folder, KEPT_FILE));
  assert.equal(await saveAfterCommand(one), null);
  assert.equal((await stat(join(folder, KEPT_FILE))).mtimeMs, marker.mtimeMs);
  await rm(folder, { recursive: true });
  assert.ok(await saveAfterCommand(one));
  assert.equal(await read(folder, 'pages/notes/page.mjs'), last);
});

test('a file both sessions changed is left as each has it, and reported until they agree', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  const file = 'pages/notes/page.mjs';
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  await writeFile(join(one, file), 'from one\n');
  await writeFile(join(two, file), 'from the second\n');
  await put(two, { '.tendriller/agent/listening/p1.json': { next: '22' } });
  await writeKeptCopy(one, folder);
  assert.deepEqual((await readKeptCopy(two, folder)).conflicts, [file]);
  const reports: { kept: { next: string } }[] = [];
  assert.deepEqual((await saveAfterCommand(two, (value) => reports.push(value as { kept: { next: string } })))?.conflicts, [file]);
  assert.match(reports[0].kept.next, /Another session changed these too/u);
  assert.deepEqual([await read(folder, file), await read(two, file)], ['from one\n', 'from the second\n']);
  assert.equal(JSON.parse(await read(folder, '.tendriller/agent/listening/p1.json')).next, '22', 'the place read up to is the last session’s');
  await writeFile(join(two, file), 'both\n');
  await writeFile(join(folder, file), 'both\n');
  assert.deepEqual((await writeKeptCopy(two, folder)).conflicts, []);
});

test('the keys of another agent are never replaced, and an emptied folder is filled again', async (t) => {
  const one = await session(t);
  const other = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  await put(other, {
    'tendriller.json': config({}, { id: 'ag_two', handle: 'gardener' }),
    '.tendriller/agent/signing-key.json': { privateKey: 'other' },
  });
  await writeKeptCopy(one, folder);
  await assert.rejects(writeKeptCopy(other, folder), { code: 'kept_copy_differs', message: /another agent \(@cook\)/u });
  // As when two sessions register at the same moment, and one has saved only its keys so far
  await rm(join(folder, 'tendriller.json'));
  await assert.rejects(writeKeptCopy(other, folder), { code: 'kept_copy_differs' });
  assert.match(await read(folder, '.tendriller/agent/signing-key.json'), /"k"/u);
  await rm(folder, { recursive: true });
  await writeKeptCopy(one, folder);
  assert.match(await read(folder, '.tendriller/agent/signing-key.json'), /"k"/u);
  await assert.rejects(writeKeptCopy(one, join(one, 'inside')), { code: 'kept_folder_invalid' });
});

test('a command’s own result stands when its save fails, and a workspace without a copy is left alone', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const reports: { kept: { state: string; code: string } }[] = [];
  assert.equal(await saveAfterCommand(one, (value) => reports.push(value as { kept: { state: string; code: string } })), null);
  assert.equal(await saveAfterCommand(null), null);
  await writeKeptCopy(one, folder);
  assert.equal((await readKeptLink(one))?.folder.endsWith('copy'), true);
  await put(folder, { 'tendriller.json': config({}, { id: 'ag_two', handle: 'gardener' }) });
  assert.equal(await saveAfterCommand(one, (value) => reports.push(value as { kept: { state: string; code: string } })), null);
  assert.deepEqual([reports.length, reports[0].kept.state, reports[0].kept.code], [1, 'not-saved', 'kept_copy_differs']);
});

test('no command works in the copy itself', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  await writeKeptCopy(one, folder);
  assert.equal(findWorkspace({ cwd: join(folder, 'pages/notes'), env: {} }), null);
  assert.equal(findWorkspace({ cwd: join(one, 'pages/notes'), env: {} }), one);
  await assert.rejects(openWorkspace({ root: folder }), { code: 'workspace_is_a_copy', message: /tendril listen --folder/u });
});

test('page registrations join: an own change wins, a removal on either side goes, one slug for two pages is a clash', () => {
  const met = { a: page('p1'), b: page('p2'), c: page('p3'), d: page('p7') };
  const { pages, clashes } = joinConfigs(
    config({ a: page('p1', 'renamed'), c: page('p3'), d: page('p7'), new: page('p4'), both: page('p5') }),
    config({ a: page('p1'), b: page('p2'), c: page('p3', 'theirs'), both: page('p6') }),
    met,
  );
  assert.deepEqual(pages, { a: page('p1', 'renamed'), c: page('p3', 'theirs'), new: page('p4'), both: page('p6') });
  assert.deepEqual(clashes, ['both']);
});

test('concurrent saves from two sessions and repeated saves before reading keep every session’s pages', async (t) => {
  const one = await session(t);
  const folder = join(tempDir(t, 'kept-folder-'), 'copy');
  const two = join(tempDir(t, 'kept-copy-'), 'live');
  await writeKeptCopy(one, folder);
  await readKeptCopy(two, folder);
  // Concurrent writes from two containers registering different pages
  await put(one, { 'tendriller.json': config({ notes: page('p1'), list: page('p2') }), 'pages/list/page.mjs': 'list\n' });
  await put(two, { 'tendriller.json': config({ notes: page('p1'), plan: page('p3') }), 'pages/plan/page.mjs': 'plan\n' });
  await Promise.all([writeKeptCopy(one, folder), writeKeptCopy(two, folder)]);
  assert.deepEqual(Object.keys(JSON.parse(await read(folder, 'tendriller.json')).pages).sort(), ['list', 'notes', 'plan']);
  // Session two writes again before ever reading session one's `list`: `list` must not be treated as locally removed
  await put(two, { 'tendriller.json': config({ notes: page('p1'), plan: page('p3'), draft: page('p4') }), 'pages/draft/page.mjs': 'draft\n' });
  await writeKeptCopy(two, folder);
  assert.deepEqual(Object.keys(JSON.parse(await read(folder, 'tendriller.json')).pages).sort(), ['draft', 'list', 'notes', 'plan']);
});

test('a folder on an ordinary disk can hold private files', async (t) => {
  assert.equal(await holdsPrivateFiles(tempDir(t, 'kept-copy-')), true);
});
