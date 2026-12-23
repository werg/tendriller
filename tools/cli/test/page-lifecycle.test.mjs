import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { join } from 'node:path';
import { changePageLifecycle, listPages, purgeTransitoryRooms, reseedPublication } from '../lib/page-lifecycle.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// A deleted host copy: the running agent re-seeds it (the whole log's content, then the release),
// here becoming active after 40 s on a clock the test moves
function restoringWorkspace({ activeAfterMs, agentRunning = true, awaiting = ['log', 'publication'] }) {
  let clock = 0;
  const host = {
    restore: async () => ({ lifecycle: /** @type {const} */ ('restoring'), reseed: /** @type {const} */ ('required') }),
    info: async () => ({ lifecycle: { lifecycle: clock >= activeAfterMs ? /** @type {const} */ ('active') : /** @type {const} */ ('restoring'), awaiting } }),
  };
  return {
    workspace: /** @type {import('../lib/workspace.mjs').Workspace} */ (fake({ page: async () => ({ id: 'p1', slug: 'notes', page_url: 'https://notes.test/' }), client: async () => ({ page: () => host }),
      attachBinding: async () => agentRunning ? { id: 'local-terminal', token: 't' } : null })),
    now: () => clock, pause: async ms => { clock += ms; },
  };
}

test('page restore waits for the running agent to re-seed a page that takes 40 s, and reports one it does not finish', async () => {
  const slow = restoringWorkspace({ activeAfterMs: 40_000 });
  assert.deepEqual(await changePageLifecycle(slow.workspace, 'restore', 'notes', { now: slow.now, pause: slow.pause }),
    { slug: 'notes', lifecycle: 'active', reseed: 'complete' });
  // Past the wait: still restoring, with what to check next
  const stuck = restoringWorkspace({ activeAfterMs: Infinity });
  const pending = await changePageLifecycle(stuck.workspace, 'restore', 'notes', { now: stuck.now, pause: stuck.pause });
  assert.equal(pending.lifecycle, 'restoring');
  assert.match(/** @type {{ next: string }} */ (pending).next, /re-seeding/);
  // The agent sent the files and may not give the log back: it names who can, and waits no longer
  const owners = restoringWorkspace({ activeAfterMs: Infinity, awaiting: ['log'] });
  const waiting = await changePageLifecycle(owners.workspace, 'restore', 'notes', { now: owners.now, pause: owners.pause });
  assert.equal(owners.now(), 1000);
  assert.deepEqual([waiting.lifecycle, /** @type {{ awaiting: string }} */ (waiting).awaiting], ['restoring', 'log']);
  assert.match(/** @type {{ next: string }} */ (waiting).next, /once an owner of the page opens it \(https:\/\/notes\.test\/\)/);
  // No agent program: nothing to wait for
  const idle = restoringWorkspace({ activeAfterMs: 0, agentRunning: false });
  const unattended = await changePageLifecycle(idle.workspace, 'restore', 'notes', { now: idle.now, pause: idle.pause });
  assert.equal(unattended.lifecycle, 'restoring');
  assert.match(/** @type {{ next: string }} */ (unattended).next, /Start tendril agent run/);
});

// `tendril page publish` uploads from pages/<slug>/dist/, so a page published that way has no
// retained blobs: the re-seed must find its release's files in the output.
test('re-seeding re-sends the page log release from the verified build output', async t => {
  const output = tempDir(t, 'reseed-output-');
  const html = Buffer.from('<!doctype html><title>Kept</title>'), script = Buffer.from('export const kept = true;\n');
  await writeFile(join(output, 'index.html'), html);
  await mkdir(join(output, 'assets'));
  await writeFile(join(output, 'assets', 'page.mjs'), script);
  const files = [
    { path: 'index.html', type: 'text/html; charset=utf-8', size: html.length, hash: sha256(html) },
    { path: 'assets/page.mjs', type: 'text/javascript', size: script.length, hash: sha256(script) },
  ];
  const treeRoot = `cas:sha256-${'a'.repeat(64)}`;
  const session = { content: { get: async () => null } };
  // The page log's main release keys its files by path
  const app = { releases: () => ({ main: { treeRoot, entry: 'index.html', author: 'b'.repeat(64),
    files: Object.fromEntries(files.map(({ path, ...f }) => [path, f])) } }) };
  const published = [];
  const control = {
    preparePublication: async request => ({ request }),
    publish: async (publication, assets) => { published.push({ publication, assets }); return { treeRoot }; },
  };
  const result = await reseedPublication({ session, app, control }, { output });
  assert.equal(result.republished, true);
  assert.equal(published[0].publication.request.treeRoot, treeRoot);
  assert.deepEqual(published[0].publication.request.files, files);
  assert.deepEqual(published[0].assets.map(asset => [asset.hash, Buffer.from(asset.bytes, 'base64').toString()]).sort(),
    [[sha256(html), html.toString()], [sha256(script), script.toString()]].sort());

  // A file rebuilt since the last publish no longer matches its signed hash and is never sent.
  await writeFile(join(output, 'assets', 'page.mjs'), 'export const kept = false;\n');
  await assert.rejects(reseedPublication({ session, app, control }, { output }), { code: 'reseed_assets_missing', missing: ['assets/page.mjs'] });
  assert.equal(published.length, 1);
});

test('listPages passes scope=account with --all and purgeTransitoryRooms invokes page.purge_transitory_rooms', async () => {
  const calls = [];
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    pages: async () => [{ id: 'aaaaaaaaaaaa', slug: 'demo' }],
    page: async ref => {
      if (ref === 'demo') return { id: 'aaaaaaaaaaaa', slug: 'demo' };
      throw Object.assign(Error('unknown'), { code: 'page_unknown' });
    },
    client: async () => ({
      pages: {
        list: async opts => {
          calls.push(['list', opts]);
          return {
            pages: [
              { id: 'aaaaaaaaaaaa', slug: 'demo', name: 'Demo', subdomain: 'demo', granted: true },
              { id: 'bbbbbbbbbbbb', slug: null, name: 'My Home', subdomain: 'home-bbbb', granted: false },
            ],
            total: 2,
            next_cursor: null,
          };
        },
      },
      self: async () => ({ account: { pages: { active: 2 } } }),
      actions: {
        run: async (action, params) => {
          calls.push(['action', action, params]);
          return { state: 'completed', result: { parentId: params.pageId, deleted: ['cccccccccccc'], failed: [] } };
        },
      },
    }),
  });

  const listed = await listPages(workspace, { all: true });
  assert.equal(calls[0][0], 'list');
  assert.equal(calls[0][1].scope, 'account');
  assert.equal(listed.scope, 'account');
  assert.deepEqual(listed.pages.map(p => [p.id, p.subdomain, p.granted]), [
    ['aaaaaaaaaaaa', 'demo', true],
    ['bbbbbbbbbbbb', 'home-bbbb', false],
  ]);

  const purgedBySlug = await purgeTransitoryRooms(workspace, 'demo');
  assert.deepEqual(calls[1], ['action', 'page.purge_transitory_rooms', { pageId: 'aaaaaaaaaaaa' }]);
  assert.equal(purgedBySlug.slug, 'demo');
  assert.deepEqual(/** @type {{ result: { deleted: string[] } }} */ (/** @type {unknown} */ (purgedBySlug)).result.deleted, ['cccccccccccc']);

  const purgedById = await purgeTransitoryRooms(workspace, 'bbbbbbbbbbbb');
  assert.deepEqual(calls[2], ['action', 'page.purge_transitory_rooms', { pageId: 'bbbbbbbbbbbb' }]);
  assert.equal(purgedById.pageId, 'bbbbbbbbbbbb');
});
