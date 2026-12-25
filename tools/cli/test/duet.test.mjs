import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { duetCommand, findPlaces } from '../lib/duet.mjs';
import { KEPT_FILE } from '../lib/workspace.mjs';
import { realFolder } from '../lib/kept-copy.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const config = (handle, pages = {}) => JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: `ag_${handle}`, handle }, pages });
const keep = async (folder, text, marked = false) => { await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'tendriller.json'), text); if (marked) await writeFile(join(folder, KEPT_FILE), '{}'); return folder; };
/** A cloud session's machine: its own disk, and the folder its project shares. */
function machine(t) {
  const home = tempDir(t, 'duet-home-'), shared = tempDir(t, 'duet-shared-');
  // An empty TENDRIL_WORKSPACE: no workspace of the machine running the test
  return { home, shared, live: join(home, 'store', 'workspace'), env: { CLAUDE_CODE_REMOTE: 'true', HOME: home, TENDRIL_HOME: join(home, 'store'), TENDRIL_WORKSPACE: '' } };
}

test('the copy goes to the project’s shared folder, and a session with nothing yet finds the one there', async t => {
  const { shared, live, env } = machine(t), places = (options = {}) => findPlaces({ flags: {}, env, shared, ...options });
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

test('a folder that holds something else, and a machine that stays, are told apart', async t => {
  const { shared, live, env } = machine(t);
  await mkdir(join(shared, 'tendriller'));
  await writeFile(join(shared, 'tendriller', 'notes.txt'), 'mine');
  await assert.rejects(findPlaces({ flags: {}, env, shared }), { code: 'kept_folder_in_use', message: /--folder/u });
  assert.deepEqual(await findPlaces({ flags: {}, env: { ...env, CLAUDE_CODE_REMOTE: undefined }, shared }), { live, folder: null });
  assert.deepEqual(await findPlaces({ flags: {}, env, shared: join(shared, 'none') }), { live, folder: null });
});

test('a workspace where the agent program cannot run is restored from, not worked in', async t => {
  const { shared, live, env } = machine(t), mounted = await keep(join(shared, 'kitchen'), config('cook'));
  const isPrivate = async folder => !folder.startsWith(shared);
  assert.deepEqual(await findPlaces({ flags: {}, workspaceDir: mounted, env, shared, isPrivate }), { live, folder: realFolder(mounted) });
  const copy = await keep(join(shared, 'garden'), config('gardener'), true);
  assert.deepEqual(await findPlaces({ flags: {}, workspaceDir: copy, env, shared }), { live, folder: realFolder(copy) });
  await assert.rejects(findPlaces({ flags: {}, workspaceDir: join(shared, 'new'), env, shared, isPrivate }), { code: 'workspace_not_private', message: /--workspace.*--folder/u });
});

test('the first run says what only the person or the agent can supply, before it makes anything', async t => {
  const { shared, env } = machine(t), run = () => async () => assert.fail('no other command runs');
  await assert.rejects(duetCommand({ args: ['notes'], flags: { handle: 'cook' }, run, env, shared }), error => {
    assert.equal(/** @type {any} */ (error).code, 'duet_setup_needed');
    assert.match(/** @type {any} */ (error).message, /--service .*--owner with the email/u);
    assert.doesNotMatch(/** @type {any} */ (error).message, /--handle/u);
    return true;
  });
  await assert.rejects(duetCommand({ args: ['Not A Slug'], flags: {}, run, env, shared }), { code: 'invalid_slug' });
});
