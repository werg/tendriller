import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { findPlaces, hearAll, rememberSetup, startSessionCommand, takeUpWorkspace } from '../lib/take-up.ts';
import { nameSessionPage, sessionCommand } from '../lib/companion.ts';
import { KEPT_FILE, openWorkspace } from '../lib/workspace.ts';
import { realFolder } from '../lib/kept-copy.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import type { Thrown } from '../../../scripts/test/helpers/present.ts';

const config = (handle: string, pages: Record<string, { id: string }> = {}) =>
  JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: `ag_${handle}`, handle }, pages });

const keep = async (folder: string, text: string, marked = false): Promise<string> => {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'tendriller.json'), text);
  if (marked) await writeFile(join(folder, KEPT_FILE), '{}');
  return folder;
};

/** A cloud session's machine: its own disk, and the folder its project shares. */
function machine(t: TestContext) {
  const home = tempDir(t, 'take-up-home-');
  const shared = tempDir(t, 'take-up-shared-');
  // An empty TENDRIL_WORKSPACE: no workspace of the machine running the test
  return {
    home,
    shared,
    live: join(home, 'store', 'workspace'),
    env: { CLAUDE_CODE_REMOTE: 'true', HOME: home, TENDRIL_HOME: join(home, 'store'), TENDRIL_WORKSPACE: '' },
  };
}

test('the copy goes to the project’s shared folder, and a session with nothing yet finds the one there', async (t) => {
  const { shared, live, env } = machine(t);
  const places = (options: Partial<Parameters<typeof findPlaces>[0]> = {}) => findPlaces({ flags: {}, env, shared, ...options });
  assert.deepEqual(await places(), { live, folder: realFolder(join(shared, 'tendriller')) });
  // One made by hand, under any name
  const kitchen = await keep(join(shared, 'kitchen'), config('cook', { recipes: { id: 'aaaaaaaaaaaa' } }));
  assert.equal((await places()).folder, realFolder(kitchen));
  // Two: the page says which, else the person's agent has to
  const garden = await keep(join(shared, 'garden'), config('gardener', { beds: { id: 'bbbbbbbbbbbb' } }), true);
  assert.equal((await places({ slug: 'beds' })).folder, realFolder(garden));
  await assert.rejects(places(), { code: 'kept_copy_ambiguous', message: /@cook: recipes.*@gardener: beds|@gardener: beds.*@cook: recipes/u });
  await assert.rejects(places({ slug: 'new' }), { code: 'kept_copy_ambiguous' });
  assert.equal((await places({ flags: { folder: join(shared, 'third') } })).folder, realFolder(join(shared, 'third')));
  // The agent at work here keeps to its own
  await keep(live, config('gardener'));
  assert.equal((await places({ workspaceDir: live })).folder, realFolder(garden));
});

test('a folder that holds something else, and a machine that stays, are told apart', async (t) => {
  const { shared, live, env } = machine(t);
  await mkdir(join(shared, 'tendriller'));
  await writeFile(join(shared, 'tendriller', 'notes.txt'), 'mine');
  await assert.rejects(findPlaces({ flags: {}, env, shared }), { code: 'kept_folder_in_use', message: /--folder/u });
  assert.deepEqual(await findPlaces({ flags: {}, env: { ...env, CLAUDE_CODE_REMOTE: undefined }, shared }), { live, folder: null });
  assert.deepEqual(await findPlaces({ flags: {}, env, shared: join(shared, 'none') }), { live, folder: null });
});

test('a workspace where the agent program cannot run is restored from, not worked in', async (t) => {
  const { shared, live, env } = machine(t);
  const mounted = await keep(join(shared, 'kitchen'), config('cook'));
  const isPrivate = async (folder: string) => !folder.startsWith(shared);
  assert.deepEqual(await findPlaces({ flags: {}, workspaceDir: mounted, env, shared, isPrivate }), { live, folder: realFolder(mounted) });
  const copy = await keep(join(shared, 'garden'), config('gardener'), true);
  assert.deepEqual(await findPlaces({ flags: {}, workspaceDir: copy, env, shared }), { live, folder: realFolder(copy) });
  await assert.rejects(findPlaces({ flags: {}, workspaceDir: join(shared, 'new'), env, shared, isPrivate }), { code: 'workspace_not_private', message: /--workspace.*--folder/u });
});

test('the first run says what only the person or the agent can supply, before it makes anything', async (t) => {
  const { shared, env } = machine(t);
  const run = async () => assert.fail('no other command runs');
  await assert.rejects(startSessionCommand({ slug: 'notes', flags: { handle: 'cook' }, run, env, shared }), (error: Thrown) => {
    assert.equal(error.code, 'setup_needed');
    assert.match(error.message, /--service .*--owner with the email/u);
    assert.doesNotMatch(error.message, /--handle/u);
    return true;
  });
  await assert.rejects(startSessionCommand({ slug: 'Not A Slug', flags: {}, run, env, shared }), { code: 'invalid_slug' });
});

test('listening neither registers an agent nor begins a copy of a workspace that had none', async (t) => {
  const { shared, live, env } = machine(t);
  assert.deepEqual([(await takeUpWorkspace({ flags: {}, env, shared })).state, existsSync(join(live, 'tendriller.json'))], ['resumed', false]);
  await keep(live, config('cook'));
  const here = await takeUpWorkspace({ flags: {}, env, shared, workspaceDir: live });
  assert.deepEqual([here.root, here.folder, existsSync(join(shared, 'tendriller'))], [live, null, false]);
  assert.equal((await here.kept()).state, 'this-machine-only');
});

test('ending a conversation leaves a page it only named: no status, no archive', async (t) => {
  const { live } = machine(t);
  await keep(live, config('cook', { notes: { id: 'aaaaaaaaaaaa' } }));
  const workspace = await openWorkspace({ root: live });
  const flags = { 'agent-session': 'conversation-1' };
  assert.equal(await nameSessionPage(workspace, flags, { slug: 'notes', pageUrl: 'https://aaaaaaaaaaaa.pages.test/' }), 'conversation-1');
  assert.deepEqual(await sessionCommand(workspace, ['end'], flags), { slug: 'notes', finalStatus: 'unchanged', leaseReleased: true, action: 'kept' });
});

test('a page that was not finished is made as first asked, also by a run that names only its slug', async (t) => {
  const root = tempDir(t, 'take-up-setup-');
  assert.deepEqual(
    await rememberSetup(root, 'list', { access: 'private', paranoid: true, name: 'List', repo: '/here', 'no-auto-agent': true }, undefined),
    { access: 'private', paranoid: true, name: 'List', repo: '/here', 'no-auto-agent': true },
  );
  assert.deepEqual(await rememberSetup(root, 'list', {}, null), { access: 'private', paranoid: true, name: 'List' });
  assert.deepEqual(await rememberSetup(root, 'list', { 'no-paranoid': true }, null), { access: 'private', name: 'List', 'no-paranoid': true }, 'what is asked now wins');
  assert.deepEqual(await rememberSetup(root, 'list', {}, undefined), {}, 'another page of the same name starts anew');
  // A template's parameters, as its instance has them
  const instance = { template: 'poll', params: { question: 'Lunch?', max: 3 } } as unknown as Parameters<typeof rememberSetup>[3];
  const again = await rememberSetup(root, 'poll', { param: ['max=4'] }, instance);
  assert.deepEqual({ ...again, params: JSON.parse(String(again.params)) }, { template: 'poll', params: { question: 'Lunch?', max: '4' } });
  assert.deepEqual(await rememberSetup(root, 'poll', { template: 'notes' }, instance), { template: 'notes' });
});

test('a page whose log did not answer is not reported as quiet', async (t) => {
  const { live, env } = machine(t);
  const page = (id: string) => ({ schemaVersion: 1, id, name: id, page_url: `https://${id}.pages.test/`, application: { id: 'app' }, scopes: [] });
  const ids = { calm: 'aaaaaaaaaaaa', silent: 'bbbbbbbbbbbb', broken: 'cccccccccccc' };
  await keep(live, config('cook', Object.fromEntries(Object.entries(ids).map(([slug, id]) => [slug, { id }]))));
  for (const id of Object.values(ids)) {
    await mkdir(join(live, '.tendriller/pages', id), { recursive: true, mode: 0o700 });
    await writeFile(join(live, '.tendriller/pages', id, 'page.json'), JSON.stringify(page(id)), { mode: 0o600 });
    await writeFile(join(live, '.tendriller/pages', id, 'initialized.json'), '{}', { mode: 0o600 });
  }
  await mkdir(join(live, '.tendriller/agent'), { recursive: true, mode: 0o700 });
  await writeFile(join(live, '.tendriller/agent/credential.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.test',
    agent: { id: 'ag_cook' },
    token: `ta_${'a'.repeat(32)}`,
  }), { mode: 0o600 });
  const run = async (_command: string, [slug]: string[]) => {
    if (slug === 'broken') throw Object.assign(Error('no answer'), { code: 'OWNER_UNREACHABLE' });
    return { heard: [], ...(slug === 'silent' ? { synced: false } : {}) };
  };
  const all = await hearAll(await openWorkspace({ root: live }), { flags: {}, run, restored: false, env: { ...env, CLAUDE_CODE_REMOTE: undefined } }) as unknown as {
    pages: { slug: string; listening: { state: string } }[];
    next: string;
  };
  assert.deepEqual(all.pages.map((item) => [item.slug, item.listening.state]), [['calm', 'open'], ['silent', 'open'], ['broken', 'unavailable']]);
  assert.match(all.next, /Not known for silent, broken/u);
  assert.doesNotMatch(all.next, /Nobody wrote/u);
});
