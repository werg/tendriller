// The two-layer private publication (docs/tutorial/shared/publish.ts `publishEncryptedPage`): what it
// asks the page's host and session for, and in which order.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { tempDir } from './helpers/temp-dir.ts';

registerHooks({
  resolve(specifier, context, next) {
    const core = /^@tendriller\/core\/(.+)$/u.exec(specifier);
    if (!core) return next(specifier, context);
    // The package holds the session modules and the contract's side by side.
    const own = new URL(`../../session/${core[1]}.ts`, import.meta.url);
    return { url: (existsSync(own) ? own : new URL(`../../contract/${core[1]}.ts`, import.meta.url)).href, shortCircuit: true };
  },
});
const { publishEncryptedPage, storePageFiles } = await import('../../docs/tutorial/shared/publish.ts');
const { packageEncryptedPlanBuild } = await import('../../tools/cli/lib/sandbox-build.ts');

const HTML = '<!doctype html><title>shell</title>', bytes = (text: string) => new TextEncoder().encode(text);

async function page(t: TestContext) {
  const root = tempDir(t, 'encrypted-publication-');
  await writeFile(join(root, 'index.html'), HTML);
  const events: string[] = [], held = new Set<string>();
  const context = {
    page: { pageUrl: 'https://page.example/' },
    host: { request: async (path: string, init?: { body?: unknown }) => {
      const { have, assets } = (init?.body ?? {}) as { have?: string[]; assets?: { hash: string }[] };
      events.push(`${path} ${assets ? 'upload' : 'probe'}`);
      for (const { hash } of assets ?? []) held.add(hash);
      return { missing: (have ?? []).filter(hash => !held.has(hash)) };
    } },
  };
  const released = new Map<string, object>();
  const session = {
    logId: 'log',
    extensions: { call: async (name: string) => { events.push(name); return { group: 'default', revision: 1, treeRoot: 'tree:sha256-' + 'a'.repeat(64) }; } },
    publishRelease: async (release: { branch: string }) => { events.push('release'); released.set(release.branch, release); },
    releases: async () => Object.fromEntries(released),
  };
  const publish = (stored?: Awaited<ReturnType<typeof storePageFiles>>) => publishEncryptedPage(context as never, {
    session: session as never, publicRoot: pathToFileURL(root + '/'), encryptedFiles: [{ path: 'app.mjs', bytes: bytes('export {}') }], ...(stored ? { stored } : {}),
  });
  return { context: context as never, events, publish, root, session };
}

test('the private release is in the log before the shell that opens it is released', async t => {
  const { events, publish } = await page(t);
  await publish();
  assert.ok(events.includes('/log/assets upload'));
  assert.deepEqual(events.filter(e => !e.startsWith('/log/assets')), ['privatePub.publish', 'release']);
});

test('a shell whose files went to the host ahead is only released', async t => {
  const { context, events, publish } = await page(t);
  const stored = await storePageFiles(context, new Map([['index.html', bytes(HTML)]]));
  assert.equal(stored.uploaded, 1);
  assert.deepEqual(events.splice(0), ['/log/assets probe', '/log/assets upload']);
  await publish(stored);
  assert.deepEqual(events, ['privatePub.publish', 'release']);
});

test('files stored ahead for another shell stand for nothing', async t => {
  const { context, events, publish } = await page(t);
  const stored = await storePageFiles(context, new Map([['index.html', bytes('<!doctype html><title>other</title>')]]));
  events.length = 0;
  await publish(stored);
  assert.deepEqual(events.filter(e => e.startsWith('/log/assets')), ['/log/assets probe', '/log/assets upload']);
});

test('an update that leaves the shell as it was states only the private release', async t => {
  const { events, publish, root, session } = await page(t);
  assert.equal('publicUnchanged' in await publish(), false);
  events.length = 0;
  const again = await publish();
  assert.deepEqual(events.filter(e => !e.startsWith('/log/assets')), ['privatePub.publish']);
  assert.equal((again as { publicUnchanged?: boolean }).publicUnchanged, true);
  // Another shell, or releases that can't be read, are stated
  await writeFile(join(root, 'index.html'), '<!doctype html><title>new shell</title>');
  events.length = 0;
  await publish();
  assert.ok(events.includes('release'));
  session.releases = async () => { throw new Error('away'); };
  events.length = 0;
  await publish();
  assert.ok(events.includes('release'));
});

test('only the publication of main puts its public assets and branding in front of everybody', async t => {
  const root = tempDir(t, 'encrypted-publication-branch-');
  const plan = { pageDir: root, collect: { rootDir: root }, params: {}, publication: { publicAssets: ['teaser.txt'], publicBranding: { title: 'Launch' } } };
  const built = { ok: true, treeRoot: 'tree', entries: [{ path: 'page.mjs', bytes: bytes('export {}') }, { path: 'teaser.txt', bytes: bytes('unannounced') }] };
  const shown = async (branch?: string) => {
    const { publicFiles, encryptedFiles } = await packageEncryptedPlanBuild(plan as never, built as never, branch ? { branch } : {});
    return [publicFiles.has('teaser.txt'), encryptedFiles.some(file => file.path === 'teaser.txt'), /<title>Launch</u.test(new TextDecoder().decode(publicFiles.get('index.html')))];
  };
  assert.deepEqual(await shown(), [true, false, true]);
  assert.deepEqual(await shown('preview'), [false, true, false]);
});
