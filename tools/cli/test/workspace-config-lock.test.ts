import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openWorkspace, withWorkspaceConfigLock, workspacePaths } from '../lib/workspace.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

const run = promisify(execFile);
const workspaceModule = fileURLToPath(new URL('../lib/workspace.ts', import.meta.url));

// A page id is 12 characters of a-z2-7; derive a distinct one from a number.
const LETTERS = 'abcdefghijklmnopqrstuvwxyz234567';
const pageId = (n: number) => 'q' + [10, 5, 0].map(shift => LETTERS[(n >> shift) & 31]).join('') + 'aaaaaaaa';
const pageRecord = (id: string, slug: string) => ({ id, name: slug, page_url: `https://${slug}.example/`, application: { id: 'a'.repeat(64) }, scopes: [] as string[] });

async function emptyWorkspace(t: TestContext) {
  const root = tempDir(t, 'tendril-config-lock-');
  await writeFile(join(root, 'tendriller.json'),
    JSON.stringify({ schemaVersion: 1, service: 'https://tendril.example', agent: { id: 'ag_lock', handle: 'locksmith' }, pages: {} }, null, 2) + '\n');
  await mkdir(join(root, '.tendriller'), { recursive: true });
  return root;
}
const registered = async (root: string) => Object.keys(JSON.parse(await readFile(join(root, 'tendriller.json'), 'utf8')).pages).sort();

test('concurrent registrations through separate workspace handles all land in tendriller.json', async t => {
  const root = await emptyWorkspace(t);
  const handles = await Promise.all([openWorkspace({ root }), openWorkspace({ root }), openWorkspace({ root })]);
  const slugs = Array.from({ length: 24 }, (_, n) => `page-${n}`);
  await Promise.all(slugs.map((slug, n) => handles[n % handles.length].registerPage(slug, pageRecord(pageId(n), slug))));
  assert.deepEqual(await registered(root), [...slugs].sort(), 'no registration is lost to another handle\'s replace');
  await Promise.all(slugs.slice(0, 12).map((slug, n) => handles[n % handles.length].unregisterPage(slug)));
  assert.deepEqual(await registered(root), slugs.slice(12).sort(), 'unregistering concurrently removes exactly those pages');
});

test('registrations from several processes serialize on the workspace lock', { timeout: 60_000 }, async t => {
  const root = await emptyWorkspace(t);
  const script = `
    import { openWorkspace } from ${JSON.stringify(workspaceModule)};
    const [root, prefix, count, base] = process.argv.slice(1);
    const workspace = await openWorkspace({ root });
    const letters = ${JSON.stringify(LETTERS)};
    const id = n => 'q' + [10, 5, 0].map(shift => letters[(n >> shift) & 31]).join('') + 'aaaaaaaa';
    for (let n = 0; n < Number(count); n++) {
      const slug = prefix + '-' + n, page = { id: id(Number(base) + n), name: slug, page_url: 'https://' + slug + '.example/', application: { id: 'a'.repeat(64) }, scopes: [] };
      await workspace.registerPage(slug, page);
    }`;
  const children = ['alpha', 'beta', 'gamma'].map((prefix, n) =>
    run(process.execPath, ['--input-type=module', '-e', script, root, prefix, '8', String(n * 100)], { timeout: 50_000 }));
  await Promise.all(children);
  const expected = ['alpha', 'beta', 'gamma'].flatMap(prefix => Array.from({ length: 8 }, (_, n) => `${prefix}-${n}`)).sort();
  assert.deepEqual(await registered(root), expected, 'every process\'s registrations survive');
});

test('processes that open a new lock file at the same moment all get the lock', { timeout: 60_000 }, async t => {
  // Each round starts from a fresh lock file, where several first openers race to set it up
  const script = `
    const { withWorkspaceConfigLock, workspacePaths } = await import(${JSON.stringify(workspaceModule)});
    const paths = workspacePaths(process.argv[1]);
    for (let n = 0; n < 5; n++) await withWorkspaceConfigLock(paths, async () => {});`;
  for (let round = 0; round < 10; round++) {
    const root = await emptyWorkspace(t);
    await Promise.all(Array.from({ length: 6 }, () => run(process.execPath, ['--input-type=module', '-e', script, root], { timeout: 50_000 })));
  }
});

test('the lock is released when the guarded work throws, and a second caller then proceeds', async t => {
  const root = await emptyWorkspace(t);
  const paths = workspacePaths(root);
  await assert.rejects(withWorkspaceConfigLock(paths, async () => { throw Object.assign(new Error('boom'), { code: 'BOOM' }); }), { code: 'BOOM' });
  assert.equal(await withWorkspaceConfigLock(paths, async () => 'second'), 'second');
});

test('a profile update keeps pages another handle registered after this one opened', async t => {
  const root = await emptyWorkspace(t);
  const [a, b] = await Promise.all([openWorkspace({ root }), openWorkspace({ root })]);
  await b.registerPage('later', pageRecord(pageId(7), 'later'));
  const { updateWorkspaceProfile } = await import('../lib/workspace.ts');
  // The host round is faked: only the local write path is under test.
  a.client = async () => fake({ updateProfile: async (body: Record<string, unknown>) => ({ ...body }) });
  a.credential = async () => fake({ service: 'https://tendril.example', agent: { id: 'ag_lock' }, token: 'ta_' + 'a'.repeat(32) });
  await mkdir(join(root, '.tendriller', 'agent'), { recursive: true });
  await updateWorkspaceProfile(a, { handle: 'renamed-lock' });
  const saved = JSON.parse(await readFile(join(root, 'tendriller.json'), 'utf8'));
  assert.equal(saved.agent.handle, 'renamed-lock');
  assert.deepEqual(Object.keys(saved.pages), ['later'], 'the page registered by the other handle is not overwritten');
});

test('a page the host lists without its details is refused, and registers once they arrive', async t => {
  const root = await emptyWorkspace(t);
  const workspace = await openWorkspace({ root });
  const id = pageId(9);
  await assert.rejects(workspace.registerPage('bare', { ...pageRecord(id, 'bare'), application: null, page_url: null }), { code: 'page_unavailable' });
  assert.deepEqual(await registered(root), []);
  await workspace.registerPage('bare', pageRecord(id, 'bare'));
  assert.deepEqual(await registered(root), ['bare']);
});

test('a page registration keeps what another process changed in tendriller.json, and is refused after a re-enrollment', async t => {
  const root = await emptyWorkspace(t);
  const workspace = await openWorkspace({ root });
  const file = join(root, 'tendriller.json');
  const saved = async () => JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...await saved(), releaseChannel: 'next' }));
  await workspace.registerPage('one', pageRecord(pageId(1), 'one'));
  assert.equal((await saved()).releaseChannel, 'next');
  await writeFile(file, JSON.stringify({ ...await saved(), agent: { id: 'ag_other', handle: 'other' }, pages: {} }));
  await assert.rejects(workspace.registerPage('two', pageRecord(pageId(2), 'two')), { code: 'workspace_agent_replaced' });
  await assert.rejects(workspace.unregisterPage('one'), { code: 'workspace_agent_replaced' });
  assert.deepEqual([(await saved()).agent.id, (await saved()).pages], ['ag_other', {}]);
});
