import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertNoOwnerLinks, buildPageDirectory, pageConfiguration } from '../../tools/cli/lib/page-derivation.mjs';
import { pageLinkKey, refuseLinkKey } from '../../docs/tutorial/shared/helpers/public-links.mjs';
import { pageApiBase } from '../../docs/tutorial/shared/helpers/page-api.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

// The agent holds the page's owner link; a published release is public to every visitor.
const KEY = 'sm52ockeh7tliyqt3ohmtdbxx7';
const OWNER_LINK = `https://ensrzcalrhz7.pages.example/s/${KEY}/`;
const BARE = 'https://ensrzcalrhz7.pages.example/';

// A deliberately partial command context: what configuring and publishing a release read
const context = (pageUrl = OWNER_LINK) => /** @type {Parameters<typeof pageConfiguration>[0]} */ ({
  readPrivate: async name => ({ 'prepared.json': { applicationId: 'app', publisherKey: 'publisher' } })[name] ?? null,
  signer: { publicKey: 'publisher' },
  service: 'https://service.example',
  page: { applicationId: 'app', id: 'ensrzcalrhz7', pageUrl, slug: 'notes' },
});

async function files(dir, prefix = '') {
  const out = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) out.push(...await files(join(dir, item.name), `${prefix}${item.name}/`));
    else out.push({ path: prefix + item.name, bytes: new Uint8Array(await readFile(join(dir, item.name))) });
  }
  return out;
}

test('a built release names only the bare page address: no public artifact carries the owner link or its key', async t => {
  const configuration = await pageConfiguration(context(), { template: { name: 'notes', version: '1.0.0' }, params: { title: 'Notes' } });
  assert.equal(configuration.page_url, BARE);

  const directory = tempDir(t, 'public-links-');
  const page = join(directory, 'page'), output = join(directory, 'dist');
  await mkdir(page);
  await writeFile(join(page, 'index.html'), '<html>Notes</html>');
  await writeFile(join(page, 'page.mjs'), 'document.title = "Notes";\n');
  await writeFile(join(page, 'worker.mjs'), 'self.ready = true;\n');
  await buildPageDirectory(({ workspaceRoot: directory, pageDir: page, output, label: 'notes',
    params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration } }));

  const published = await files(output);
  assert.ok(published.some(file => file.path === 'configuration.json'));
  for (const { path, bytes } of published) {
    const text = new TextDecoder('latin1').decode(bytes);
    assert.equal(text.includes(KEY), false, `${path} carries the owner link key`);
    assert.doesNotMatch(text, /\/s\/[A-Za-z0-9_-]{8,}\//u, `${path} names a keyed page link`);
  }
  assert.doesNotThrow(() => refuseLinkKey(published, OWNER_LINK));

  // The owner's browser, opened at its own link, still addresses the page through that link.
  assert.equal(pageApiBase(configuration, ({ href: `${OWNER_LINK}#notes` })), OWNER_LINK);
  assert.equal(pageApiBase(configuration, ({ href: `${BARE}notes` })), BARE);
});

test('a configuration or release that would name a keyed page link is refused before publishing', async () => {
  await assert.rejects(pageConfiguration(context(), { configuration: { upstreamUrl: `https://other.pages.example/s/${'a'.repeat(26)}/` } }),
    { code: 'public_owner_link' });
  await assert.rejects(pageConfiguration(context(), { params: { notes: [`share ${KEY}`] } }), { code: 'public_owner_link' });
  assert.throws(() => assertNoOwnerLinks({ [OWNER_LINK]: true }), { code: 'public_owner_link' });

  assert.equal(pageLinkKey(OWNER_LINK), KEY);
  assert.equal(pageLinkKey(BARE), null);
  const leaking = [{ path: 'index.html', bytes: new TextEncoder().encode('<html></html>') },
    { path: 'assets/page.js', bytes: new TextEncoder().encode(`const self = "${OWNER_LINK}";`) }];
  assert.throws(() => refuseLinkKey(leaking, OWNER_LINK), { code: 'public_owner_link', path: 'assets/page.js' });
  // A page addressed without a link (a bare-only page) has no key to leak.
  assert.doesNotThrow(() => refuseLinkKey(leaking, BARE));
});

test('building a release in memory checks the owner link and waits for setup before any upload', async t => {
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({ resolve(name, ctx, next) {
    return name === '@tendriller/core/publication'
      ? { shortCircuit: true, url: new URL('../../session/publication.mjs', import.meta.url).href }
      : next(name, ctx);
  } });
  t.after(() => hooks.deregister());
  const { preparePagePublisher } = await import('../../docs/tutorial/shared/publish.mjs');
  const events = [];
  const page = { ...context(), host: { async request(path, /** @type {any} the publisher's probe always has a body */ { body }) {
    assert.equal(path, '/log/assets');
    events.push(body.have ? 'probe' : 'upload');
    return { missing: body.have };
  } } };
  const entry = text => new Map([['index.html', new TextEncoder().encode(text)]]);
  await assert.rejects(preparePagePublisher(page, entry(OWNER_LINK)), { code: 'public_owner_link' });
  const publish = await preparePagePublisher(page, entry('hello'));
  assert.deepEqual(events, []);
  const result = await publish({ logId: 'page', async publishRelease(data) {
    events.push('release');
    assert.equal(data.files['index.html'].size, 5);
  } });
  assert.equal(result.uploaded, 1);
  assert.deepEqual(events, ['probe', 'upload', 'release']);
});
