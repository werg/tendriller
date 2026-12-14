import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';

// Actual Knowledge page, domain query and live view in Chromium. The owner boundary
// controls availability and delayed coherent reads; cryptographic isolation remains
// qualified by declared-groups-and-privacy.spec.ts and knowledge-private-rows.test.mjs.
const root = resolve(import.meta.dirname, '../../..');
const peer = resolve(root, 'node_modules/@chronolog/peer-session');
const sdk = JSON.parse(await readFile(resolve(root, 'dist/sdk/package.json'), 'utf8'));
const mockOwner = `
  export async function openBrowserOwner() {
    const listeners = new Set(), statusListeners = new Set();
    const key = 'a'.repeat(3904), applicationId = 'c'.repeat(64);
    let version = 0, personal = true, held = false, release;
    let gate = Promise.resolve(), sealGate = Promise.resolve(), releaseSeal;
    const sealed = { format: 'chronolog-group-box/v1', group: 'fixture-circle', ciphertext: 'opaque-fixture-box' };
    const values = { memory: null, personal: null }, reads = [], commands = [];
    let sealsStarted = 0, sealsFinished = 0, holdLive = false;
    const heldLive = [];
    const revision = () => ({ digest: String(version).padStart(64, '0'), view: 'local',
      executionManifestDigest: 'e'.repeat(64), policyDigest: 'f'.repeat(64) });
    const changed = () => { version++; for (const fn of listeners) fn({ kind: 'materialized', revision: revision(), revisedOpIds: [] }); };
    const status = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0,
      pendingOperations: 0, extensions: { history: sessionStorage.getItem('fixture-history') || 'current' } };
    const session = {
      applicationId, historyId: 'history', identity: { publicKey: key }, status,
      signal: new AbortController().signal,
      onStatus(fn) { statusListeners.add(fn); fn(status); return () => statusListeners.delete(fn); },
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      extensions: {
        subscribe() { return () => {}; },
        async call(name) {
          if (name !== 'admission.state') return {};
          return { phase: 'admitted', publicKey: key, canWrite: true, administrator: true,
            canAdmit: true, members: [], pending: [], invites: [], notices: [] };
        },
      },
      groups: {
        async list() { return ['fixture-circle']; },
        async hasKey() { return true; },
        async get() { return { members: [key] }; },
        async seal() { sealsStarted++; await sealGate; sealsFinished++; return sealed; },
        async unsealRows(rows) { return rows.map(row => ({ ...row, body: null })); },
        async visibility(topic) { return { canRead: topic !== 'personal' || personal,
          everyone: topic !== 'personal', members: [{ publicKey: key, self: true }] }; },
      },
      async readView() {
        const captured = structuredClone(values), rev = revision();
        // A held live-view read has already captured its coherent revision and value; its reply is still crossing the Worker port.
        // (A page log's readView has one mode and takes no options: the live view's reads are these.)
        if (holdLive) await new Promise(resolve => heldLive.push(resolve));
        return { applicationId, revision: rev, release() {}, async query(topic) {
          reads.push(topic);
          if (topic === 'personal' && held) await gate;
          return captured[topic] ?? null;
        } };
      },
      async command(name) { commands.push(name); throw Error('Readiness fixture must not author operations'); },
    };
    window.knowledgeFixture = {
      reads, commands, sealedBody: JSON.stringify(sealed),
      get sealsStarted() { return sealsStarted; }, get sealsFinished() { return sealsFinished; },
      value(topic, value) { values[topic] = value; changed(); },
      holdPersonal() { held = true; gate = new Promise(resolve => { release = resolve; }); },
      releasePersonal() { held = false; release?.(); },
      access(value) { personal = value; changed(); },
      history(value) { status.extensions = { history: value }; for (const fn of [...statusListeners]) fn({ ...status }); },
      holdLive(value) { holdLive = value; }, get heldLive() { return heldLive.length; }, releaseLive(index) { heldLive[index](); }, refresh() { changed(); },
      holdSeal() { sealGate = new Promise(resolve => { releaseSeal = resolve; }); },
      releaseSeal() { releaseSeal?.(); },
    };
    return { session, detach: async () => {} };
  }
`;

const bundle = await build({
  entryPoints: [resolve(root, 'test/fixtures/templates/knowledge/page.mjs')],
  bundle: true, write: false, format: 'esm', platform: 'browser',
  plugins: [{ name: 'knowledge-owner-boundary', setup(builder) {
    builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, () => ({ path: 'owner', namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: mockOwner, loader: 'js' }));
    builder.onResolve({ filter: /^@tendriller\/core\/authority$/ }, () => ({ path: resolve(root, 'contract/authority.mjs') }));
    builder.onResolve({ filter: /^@tendriller\/core\// }, args => {
      const target = sdk.exports['./' + args.path.slice('@tendriller/core/'.length)];
      return { path: resolve(root, 'dist/sdk', typeof target === 'string' ? target : target.import) };
    });
    builder.onResolve({ filter: /^@tendriller\/kit\// }, args => ({ path: resolve(root, 'docs/tutorial/shared', args.path.slice('@tendriller/kit/'.length) + '.mjs') }));
    builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'real-session' }));
    builder.onLoad({ filter: /.*/, namespace: 'real-session' }, () => ({ resolveDir: root, contents:
      `export * from ${JSON.stringify(resolve(peer, 'index.mjs'))};
       export const createApplicationBackend = () => ({});
       export { createIndexedDbSnapshotStorage, persistentStorageState } from ${JSON.stringify(resolve(peer, 'browser.mjs'))};` }));
  } }],
});
const html = (await readFile(resolve(root, 'test/fixtures/templates/knowledge/index.html'), 'utf8')).replaceAll('{{title}}', 'Knowledge');
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://fixture').pathname;
  if (path === '/page.mjs') { res.setHeader('content-type', 'text/javascript'); res.end(bundle.outputFiles[0].text); }
  else if (path === '/configuration.json') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ applicationId: 'c'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}/` })); }
  else { res.setHeader('content-type', 'text/html'); res.end(html); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

async function open(t, { history = null } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage(), errors = [];
  if (history) await page.addInitScript(value => sessionStorage.setItem('fixture-history', value), history);
  t.after(async () => {
    if (!t.passed) console.error({ errors, body: await page.locator('body').innerText().catch(() => '') });
    await context.close();
  });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.knowledgeFixture);
  return { page, errors };
}
const snapshot = (id, title, body, tag = 'shared') => ({ initialized: true, total: 1,
  items: [{ id, title, body, tags: [tag], author: 'a'.repeat(3904), createdAt: '2026-01-01 10:00:00' }],
  tags: [{ name: tag, count: 1 }] });
async function setValue(page, topic, value) { await page.evaluate(({ topic, value }) => window.knowledgeFixture.value(topic, value), { topic, value }); }
async function chooseScope(page, topic) { await page.locator(`input[name="kn-scope"][value="${topic}"]`).check(); }

test('Knowledge treats an unavailable view as loading and blocks direct editor routes until a coherent view exists', async t => {
  const { page, errors } = await open(t);
  await page.waitForFunction(() => window.knowledgeFixture.reads.includes('memory'));
  assert.equal(await page.locator('#new-memory').isDisabled(), true);
  assert.doesNotMatch(await page.locator('#results').innerText(), /Nothing remembered yet/);
  await page.evaluate(() => { location.hash = '#/edit/new'; });
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#mem-form').count(), 0);
  await setValue(page, 'memory', { initialized: false, items: [], tags: [], total: 0 });
  await page.locator('#mem-form').waitFor({ state: 'visible' });
  await page.getByLabel('Title', { exact: true }).fill('Now the view is ready');
  assert.deepEqual(errors, []);
});

test('Knowledge fences delayed personal reads and clears personal detail and tag caches on scope changes and access loss', async t => {
  const { page, errors } = await open(t);
  await setValue(page, 'memory', snapshot('shared', 'Shared handbook', 'Shared body'));
  await setValue(page, 'personal', snapshot('personal', 'Private diary', 'PERSONAL_BODY_SECRET', 'PERSONAL_TAG_SECRET'));
  await page.getByText('Shared handbook', { exact: true }).waitFor();
  await page.evaluate(() => window.knowledgeFixture.holdPersonal());
  await chooseScope(page, 'personal');
  await page.waitForFunction(() => window.knowledgeFixture.reads.includes('personal'));
  await chooseScope(page, 'memory');
  await page.getByText('Shared handbook', { exact: true }).waitFor();
  await page.evaluate(() => window.knowledgeFixture.releasePersonal());
  // A subsequent Shared read is a deterministic fence after the delayed read settles.
  await setValue(page, 'memory', snapshot('shared', 'Shared handbook updated', 'Shared body'));
  await page.getByText('Shared handbook updated', { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /Private diary|PERSONAL_BODY_SECRET|PERSONAL_TAG_SECRET/);
  await page.evaluate(() => { location.hash = '#/memory/personal'; });
  await page.getByRole('dialog').waitFor({ state: 'visible' });
  assert.doesNotMatch(await page.getByRole('dialog').innerText(), /Private diary|PERSONAL_BODY_SECRET|PERSONAL_TAG_SECRET/);
  await page.keyboard.press('Escape');
  await chooseScope(page, 'personal');
  await page.getByText('Private diary', { exact: true }).waitFor();
  await page.getByText('Private diary', { exact: true }).click();
  await page.locator('#detail-text').waitFor();
  assert.equal(await page.locator('#detail-text').innerText(), 'PERSONAL_BODY_SECRET');
  await page.evaluate(() => window.knowledgeFixture.access(false));
  await page.waitForFunction(() => document.querySelector('#scope-visibility').textContent.includes('Not shared with you'));
  assert.equal(await page.locator('#new-memory').isDisabled(), true);
  assert.doesNotMatch(await page.locator('body').innerText(), /Private diary|PERSONAL_BODY_SECRET|PERSONAL_TAG_SECRET/);
  assert.deepEqual(errors, []);
});

test('a late seal completion cannot restore cleared plaintext or author into another scope', async t => {
  const { page, errors } = await open(t);
  await setValue(page, 'memory', { initialized: true, items: [], tags: [], total: 0 });
  await setValue(page, 'personal', { initialized: true, items: [], tags: [], total: 0 });
  await page.locator('#new-memory').click();
  await page.getByLabel('Title', { exact: true }).fill('Unsubmitted private draft');
  await page.getByLabel('Details', { exact: true }).fill('LATE_SEAL_PLAINTEXT_SECRET');
  await page.getByRole('radiogroup', { name: 'Who can read the details' }).locator('input[value="fixture-circle"]').check();
  await page.evaluate(() => window.knowledgeFixture.holdSeal());
  await page.getByRole('button', { name: 'Remember it', exact: true }).click();
  await page.waitForFunction(() => window.knowledgeFixture.sealsStarted === 1);
  await page.keyboard.press('Escape');
  await chooseScope(page, 'personal');
  await page.waitForFunction(() => !document.querySelector('#new-memory').disabled);
  await page.evaluate(() => window.knowledgeFixture.releaseSeal());
  await page.waitForFunction(() => window.knowledgeFixture.sealsFinished === 1);
  const sealedBody = await page.evaluate(() => window.knowledgeFixture.sealedBody);
  await setValue(page, 'personal', snapshot('sealed', 'A sealed memory', sealedBody));
  await page.getByText('A sealed memory', { exact: true }).click();
  await page.getByRole('dialog').getByText('Shared with a private circle', { exact: false }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /LATE_SEAL_PLAINTEXT_SECRET/);
  assert.deepEqual(await page.evaluate(() => window.knowledgeFixture.commands), []);
  assert.deepEqual(errors, []);
});

for (const existing of [false, true]) {
  test(`a held pre-current empty read never claims nothing remembered; the post-current ${existing ? 'nonempty' : 'unchanged empty'} view settles`, async t => {
    const { page, errors } = await open(t, { history: 'catching-up' });
    const empty = { initialized: true, total: 0, items: [], tags: [] };
    await setValue(page, 'memory', empty);
    await page.waitForFunction(() => document.querySelector('#summary')?.dataset.sync === 'syncing');
    assert.doesNotMatch(await page.locator('main').innerText(), /Nothing remembered yet/, 'nothing claims an empty vault while it syncs');
    await page.evaluate(() => { window.knowledgeFixture.holdLive(true); window.knowledgeFixture.refresh(); });
    await page.waitForFunction(() => window.knowledgeFixture.heldLive === 1);
    await page.evaluate(existing => {
      // The first read already captured the older empty state. A later host round can be
      // current while its reply is still crossing the Worker port.
      if (existing) window.knowledgeFixture.value('memory', { initialized: true, total: 1, items: [{ id: 'held', title: 'Held by the host', body: 'Already there', tags: ['shared'], author: 'a'.repeat(3904), createdAt: '2026-01-01 10:00:00' }], tags: [{ name: 'shared', count: 1 }] });
      window.knowledgeFixture.history('current');
      window.knowledgeFixture.releaseLive(0);
    }, existing);
    await page.waitForFunction(() => window.knowledgeFixture.heldLive === 2);
    assert.doesNotMatch(await page.locator('main').innerText(), /Nothing remembered yet/, 'the pre-current read cannot claim an empty vault');
    await page.evaluate(() => { window.knowledgeFixture.holdLive(false); window.knowledgeFixture.releaseLive(1); });
    if (existing) await page.waitForFunction(() => document.querySelector('#results')?.innerText.includes('Held by the host'));
    else await page.waitForFunction(() => /Nothing remembered yet/.test(document.querySelector('main').innerText));
    assert.deepEqual(errors, []);
  });
}
