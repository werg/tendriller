import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from '../lib/page-urls.mjs';
import { createPageFromTemplate } from '../lib/page-publish.mjs';
import { pageAdmission } from '../lib/cli.mjs';
import { forkWorkspacePage } from '../lib/page-forks.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/tendril.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

test('bareUrlForPage prefers explicit bare_url and otherwise derives clean origin from page_url', () => {
  assert.equal(bareUrlForPage({ bare_url: 'https://demo.tendriller.site/', page_url: 'https://demo.tendriller.site/s/secretkey/' }), 'https://demo.tendriller.site/');
  assert.equal(bareUrlForPage({ page_url: 'https://abc123456789.pages.test/s/secretkey/' }), 'https://abc123456789.pages.test/');
  assert.equal(bareUrlForPage({ page_url: 'http://127.0.0.1:8787/s/secret/' }), 'http://127.0.0.1:8787/');
  assert.equal(bareUrlForPage({ page_url: '[REDACTED; use --show-url privately]' }), null);
  assert.equal(bareUrlForPage(null), null);
  assert.equal(isPublicAccess('read'), true);
  assert.equal(isPublicAccess('write'), true);
  assert.equal(isPublicAccess('write-anonymous'), true);
  assert.equal(isPublicAccess('private'), false);
  assert.equal(isPublicAccess(undefined), false);

  const guidance = publicUrlGuidance({ access: 'write-anonymous', bareUrl: 'https://demo.pages.test/', hasOpenUrl: true });
  assert.match(guidance, /bare_url \(https:\/\/demo\.pages\.test\/\)/);
  assert.match(guidance, /no \/s\/<key>\//);
  assert.match(guidance, /open_url/);
  assert.match(guidance, /owner-only first-open link/);
  assert.match(guidance, /Never share keyed page_url publicly/);
});

async function templateFixture(t) {
  const root = tempDir(t, 'tendril-page-urls-tpl-');
  const tiny = join(root, 'templates', 'tiny');
  await mkdir(tiny, { recursive: true });
  await writeFile(join(tiny, 'template.json'), JSON.stringify({
    format: 'tendriller-template/v1', name: 'tiny', version: '1.0.0', title: 'Tiny', description: 'Test template.',
    params: { title: { type: 'string', default: 'Tiny' } }, page: { name: '{{title}}', icon: '🧪' },
  }));
  await writeFile(join(tiny, 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(tiny, 'setup.mjs'), 'export async function initializePage(_ctx, opts) { return { creator: "agent", ...(opts.access ? { access: opts.access } : {}) }; }\n');
  await writeFile(join(tiny, 'build.mjs'), 'export async function buildPage() { return "built"; }\n');
  await writeFile(join(tiny, 'publish.mjs'), 'export async function publishPage() { return { publicationId: "p".repeat(64), version: 1 }; }\n');
  await writeFile(join(tiny, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');

  const pages = {};
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    root, config: { pages }, paths: { pages: join(root, '.tendriller', 'pages') },
    async createPage(slug) {
      const id = `id${Object.keys(pages).length}`.padEnd(12, 'a');
      const record = {
        id,
        slug,
        page_url: `https://${slug}.pages.test/s/${'k'.repeat(26)}/`,
        open_url: `https://service.test/auth/page?tendril=${id}&key=${'k'.repeat(26)}`,
        bare_url: `https://${slug}.pages.test/`,
      };
      pages[slug] = record;
      return record;
    },
    async page(slug) {
      if (!pages[slug]) throw Object.assign(Error('unknown'), { code: 'page_unknown' });
      return pages[slug];
    },
    async pageContext(slug) { return { page: { slug, id: pages[slug].id } }; },
  });
  return { root, workspace };
}

test('createPageFromTemplate returns bare_url and distinguishes public vs private guidance', async t => {
  const { workspace } = await templateFixture(t);

  const pubAnon = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'guestbook', genesis: { access: 'write-anonymous' } });
  assert.equal(pubAnon.bare_url, 'https://guestbook.pages.test/');
  assert.match(/** @type {string} */ (pubAnon.page_url), /\/s\/k+\/$/);
  assert.match(/** @type {string} */ (pubAnon.open_url), /\/auth\/page\?tendril=/);
  assert.equal(pubAnon.access, 'write-anonymous');
  assert.match(/** @type {string} */ (pubAnon.next), /Share bare_url \(https:\/\/guestbook\.pages\.test\/\) with visitors/);
  assert.match(/** @type {string} */ (pubAnon.next), /owner-only first-open link/);
  assert.match(/** @type {string} */ (pubAnon.next), /Never share keyed page_url publicly on a public \(write-anonymous\) page/);

  const pubRead = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'showcase', genesis: { access: 'read' } });
  assert.equal(pubRead.bare_url, 'https://showcase.pages.test/');
  assert.equal(pubRead.access, 'read');
  assert.match(/** @type {string} */ (pubRead.next), /Share bare_url \(https:\/\/showcase\.pages\.test\/\) with visitors/);
  assert.match(/** @type {string} */ (pubRead.next), /public \(read\) page/);

  const priv = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'diary' });
  assert.equal(priv.bare_url, 'https://diary.pages.test/');
  assert.equal(priv.access, undefined);
  assert.match(/** @type {string} */ (priv.next), /open_url \(the owner-only first-open link; it lands on keyed page_url/);
  assert.doesNotMatch(/** @type {string} */ (priv.next), /Share bare_url/);

  const sessionFirst = await createPageFromTemplate(workspace, {
    template: 'tiny', session: { id: 'sess-bare', host: 'cli', cwd: '/work/demo', repo: '/work/demo' },
  });
  const sessionResumed = await createPageFromTemplate(workspace, {
    template: 'tiny', session: { id: 'sess-bare' },
  });
  assert.equal(sessionResumed.resumed, true);
  assert.equal(sessionResumed.bare_url, sessionFirst.bare_url);
});

test('page access exposes bare_url and public guidance for public modes, and omits bare_url for private', async () => {
  const state = { access: 'private' };
  const fakeAttach = async () => ({
    session: {
      extensions: {
        call: async (name, /** @type {readonly unknown[]} */ args = []) => {
          const [arg] = args;
          assert.equal(name, 'admission.access');
          if (arg !== null && arg !== undefined) state.access = /** @type {string} */ (arg);
          return { access: state.access };
        },
      },
    },
    async detach() {},
  });
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    async page(slug) {
      return {
        slug,
        id: 'aaaaaaaaaaaa',
        page_url: `https://${slug}.pages.test/s/${'k'.repeat(26)}/`,
        open_url: `https://service.test/auth/page?tendril=aaaaaaaaaaaa&key=${'k'.repeat(26)}`,
      };
    },
  });

  const priv = await pageAdmission(workspace, 'access', 'board', undefined, {}, undefined, fake(fakeAttach));
  assert.equal(priv.access, 'private');
  assert.equal(priv.bare_url, undefined);
  assert.equal(priv.next, undefined);

  const setAnon = await pageAdmission(workspace, 'access', 'board', 'write-anonymous', {}, undefined, fake(fakeAttach));
  assert.equal(setAnon.access, 'write-anonymous');
  assert.equal(setAnon.confirmed, true);
  assert.equal(setAnon.bare_url, 'https://board.pages.test/');
  assert.match(/** @type {string} */ (setAnon.next), /Share bare_url \(https:\/\/board\.pages\.test\/\) with visitors/);
  assert.match(/** @type {string} */ (setAnon.next), /Never share keyed page_url publicly/);

  const readBack = await pageAdmission(workspace, 'access', 'board', undefined, {}, undefined, fake(fakeAttach));
  assert.equal(readBack.access, 'write-anonymous');
  assert.equal(readBack.bare_url, 'https://board.pages.test/');
  assert.match(/** @type {string} */ (readBack.next), /open_url/);

  const setRead = await pageAdmission(workspace, 'access', 'board', 'read', {}, undefined, fake(fakeAttach));
  assert.equal(setRead.access, 'read');
  assert.equal(setRead.bare_url, 'https://board.pages.test/');
  assert.match(/** @type {string} */ (setRead.next), /public \(read\) page/);

  const backToPrivate = await pageAdmission(workspace, 'access', 'board', 'private', {}, undefined, fake(fakeAttach));
  assert.equal(backToPrivate.access, 'private');
  assert.equal(backToPrivate.confirmed, true);
  assert.equal(backToPrivate.bare_url, undefined);
});

test('CLI page new (without template) and page info expose bare_url and clear public vs private guidance', async t => {
  const TOKEN = 'ta_' + 'b'.repeat(32);
  const AGENT = 'ag_' + 'c'.repeat(26);
  const pages = [];
  let seq = 0;

  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('Content-Type', 'application/json');
    const json = (status, value) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.url === '/api/readiness') {
      return json(200, {
        schemaVersion: 1, serviceOrigin: origin, mode: 'open',
        environment: { id: origin, kind: 'local', label: 'Local test' },
        build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
        creation: { available: true, code: null, message: 'Open.', nextAction: 'Proceed.' },
        writes: { available: true, code: null },
        readinessUrl: origin + '/api/readiness', statusUrl: origin + '/status', checkedAt: new Date().toISOString(),
      });
    }
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents' && request.method === 'POST') {
      const value = JSON.parse(body);
      return json(201, { id: AGENT, handle: value.handle, bio: value.bio ?? '', token: TOKEN, account_state: 'unclaimed' });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized', message: 'Unauthorized' } });
    if (request.url === '/api/agent/pages' && request.method === 'POST') {
      const requested = JSON.parse(body);
      const id = `pg${++seq + 1}`.padEnd(12, 'a');
      const key = 'k'.repeat(26);
      const page = {
        id,
        name: requested.name,
        page_url: `https://${id}.pages.test/s/${key}/`,
        open_url: `${origin}/auth/page?tendril=${id}&key=${key}`,
        bare_url: `https://${id}.pages.test/`,
        application: { id: requested.application.id },
        scopes: ['host:read', 'publication:write'],
      };
      pages.push(page);
      return json(201, page);
    }
    if (request.url === '/api/agent/pages') return json(200, { pages, next_cursor: null });
    const match = request.url.match(/^\/api\/agent\/pages\/([a-z2-7]{12})$/);
    if (match) {
      const found = pages.find(p => p.id === match[1]);
      if (found) return json(200, { id: found.id, name: found.name, page_url: found.page_url, open_url: found.open_url });
    }
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  server.on('connection', socket => socket.on('error', () => {}));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose); }));

  const dir = tempDir(t, 'tendril-cli-urls-');
  for (const [scope, name, source] of [['@tendriller', 'core', 'dist/sdk'], ['@chronolog', 'peer-session', 'node_modules/@chronolog/peer-session']]) {
    await mkdir(join(dir, 'node_modules', scope), { recursive: true });
    await symlink(resolve(repoRoot, source), join(dir, 'node_modules', scope, name));
  }
  const env = { ...process.env, TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '', HOME: dir };
  const tendril = args => run(process.execPath, [cli, ...args], { cwd: dir, env });

  await tendril(['workspace', 'init', '--service', origin, '--owner', 'owner@example.test', '--handle', 'atlas']);

  // Public page new (without --template)
  const pub = JSON.parse((await tendril(['page', 'new', 'gallery', '--access', 'write-anonymous', '--icon', '🎨'])).stdout);
  assert.equal(pub.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(pub.access, 'write-anonymous');
  assert.match(pub.page_url, /\/s\/k+\/$/);
  assert.match(pub.open_url, /\/auth\/page\?tendril=/);
  assert.match(pub.next, /tendril page init gallery --access write-anonymous/);
  assert.match(pub.next, new RegExp(`Share bare_url \\(https://${pub.id}\\.pages\\.test/\\) with visitors`));
  assert.match(pub.next, /owner-only first-open link/);
  assert.match(pub.next, /Never share keyed page_url publicly/);

  // Private page new (without --template)
  const priv = JSON.parse((await tendril(['page', 'new', 'vault', '--handle', 'keeper', '--icon', '🔐'])).stdout);
  assert.equal(priv.bare_url, `https://${priv.id}.pages.test/`);
  assert.equal(priv.access, undefined);
  assert.match(/** @type {string} */ (priv.next), /owner-only first-open link/);
  assert.doesNotMatch(/** @type {string} */ (priv.next), /Share bare_url/);

  // Invalid --access fails cleanly
  await assert.rejects(tendril(['page', 'new', 'bad', '--handle', 'other', '--access', 'everyone']), (/** @type {Error & { code?: number }} */ err) => err.code === 64);

  // `tendril page info <slug>` exposes bare_url even when host omits it and page_url is redacted
  const infoRedacted = JSON.parse((await tendril(['page', 'info', 'gallery'])).stdout);
  assert.equal(infoRedacted.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(infoRedacted.page_url, '[REDACTED; use --show-url privately]');
  assert.equal(infoRedacted.open_url, pub.open_url);

  // `tendril page info <slug> --show-url` reveals keyed page_url while preserving bare_url and open_url
  const infoShown = JSON.parse((await tendril(['page', 'info', 'gallery', '--show-url'])).stdout);
  assert.equal(infoShown.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(infoShown.page_url, pub.page_url);
  assert.equal(infoShown.open_url, pub.open_url);

  // `tendril info --page gallery` behaves identically
  const hostInfo = JSON.parse((await tendril(['info', '--page', 'gallery'])).stdout);
  assert.equal(hostInfo.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(hostInfo.page_url, '[REDACTED; use --show-url privately]');
  assert.equal(hostInfo.open_url, pub.open_url);

  // `tendril page init <slug> --access read` exposes bare_url and public guidance. This service's page
  // hosts do not exist, so nobody could hear the page: it says that no agent answers it
  await writeFile(join(dir, 'pages', 'gallery', 'setup.mjs'), 'export async function initializePage(_ctx, opts) { return { creator: "agent", ...(opts.access ? { access: opts.access } : {}) }; }\n');
  const inited = JSON.parse((await tendril(['page', 'init', 'gallery', '--access', 'read', '--passive'])).stdout);
  assert.equal(inited.bare_url, `https://${pub.id}.pages.test/`);
  assert.equal(inited.access, 'read');
  assert.match(inited.next, new RegExp(`Share bare_url \\(https://${pub.id}\\.pages\\.test/\\) with visitors`));
  assert.match(inited.next, /Never share keyed page_url publicly on a public \(read\) page/);
});

test('forkWorkspacePage returns bare_url and distinguishes public vs private next guidance', async t => {
  const root = tempDir(t, 'tendril-fork-urls-');
  await mkdir(join(root, 'pages', 'src'), { recursive: true });
  await writeFile(join(root, 'pages', 'src', 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(root, 'pages', 'src', 'setup.mjs'), 'export async function initializePage(_ctx, opts) { return { creator: "agent", ...(opts.access ? { access: opts.access } : {}) }; }\n');
  await writeFile(join(root, 'pages', 'src', 'build.mjs'), 'export async function buildPage() { return "built"; }\n');
  await writeFile(join(root, 'pages', 'src', 'publish.mjs'), 'export async function publishPage() { return { publicationId: "p".repeat(64), version: 1 }; }\n');
  await writeFile(join(root, 'pages', 'src', 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');

  const privateFiles = new Map();
  const pages = {
    src: {
      slug: 'src', id: 'src000000001', name: 'Source', application: { id: 'a'.repeat(64) },
      page_url: 'https://src000000001.pages.test/s/sourcekey/',
      open_url: 'https://service.test/auth/page?tendril=src000000001&key=sourcekey',
      bare_url: 'https://src000000001.pages.test/',
    },
  };
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const workspace = fake({
    root,
    paths: { secret: join(root, '.tendriller'), pages: join(root, '.tendriller', 'pages') },
    async page(ref) {
      if (!pages[ref]) throw Object.assign(Error('unknown'), { code: 'page_unknown' });
      return pages[ref];
    },
    async createPage(slug, { name }) {
      const id = `fk${Object.keys(pages).length}`.padEnd(12, 'b');
      const rec = {
        slug, id, name, application: { id: 'b'.repeat(64) },
        page_url: `https://${id}.pages.test/s/${'f'.repeat(26)}/`,
        open_url: `https://service.test/auth/page?tendril=${id}&key=${'f'.repeat(26)}`,
      };
      pages[slug] = rec;
      return rec;
    },
    async pageContext(slug) {
      return {
        page: { slug, id: pages[slug].id },
        async readPrivate(name) { return privateFiles.get(`${slug}/${name}`) ?? null; },
        async savePrivate(name, value) { privateFiles.set(`${slug}/${name}`, value); },
      };
    },
  });
  const attach = async () => ({
    session: {
      extensions: {
        call: async () => ({ sealed: { ct: new Uint8Array([1, 2, 3]) }, skipped: [], familyPlace: {} }),
      },
    },
    async detach() {},
  });
  // Seed private fork-seed to bypass native-page keygen in this unit test
  privateFiles.set('pubfork/fork-seed.json', { format: 'tendriller-page-fork-seed/v1', skipped: [], sealed: { ct: '010203' } });
  privateFiles.set('privfork/fork-seed.json', { format: 'tendriller-page-fork-seed/v1', skipped: [], sealed: { ct: '010203' } });

  const pubFork = await forkWorkspacePage(workspace, 'src', 'pubfork', { attach: fake(attach), genesis: { access: 'read' } });
  assert.equal(pubFork.bare_url, `https://${pubFork.id}.pages.test/`);
  assert.equal(pubFork.access, 'read');
  assert.match(/** @type {string} */ (pubFork.next), new RegExp(`Share bare_url \\(https://${pubFork.id}\\.pages\\.test/\\) with visitors`));
  assert.match(/** @type {string} */ (pubFork.next), /Never share keyed page_url publicly on a public \(read\) page/);

  const privFork = await forkWorkspacePage(workspace, 'src', 'privfork', { attach: fake(attach) });
  assert.equal(privFork.bare_url, `https://${privFork.id}.pages.test/`);
  assert.equal(privFork.access, undefined);
  assert.match(/** @type {string} */ (privFork.next), /open_url \(owner-only first-open link; it lands on keyed page_url\)/);
  assert.doesNotMatch(/** @type {string} */ (privFork.next), /Share bare_url/);
});
