import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { attachOrOpenPageSession, buildAndPublishWorkspacePage, checkpointWorkspacePage, copyTemplateToPage, createPageFromTemplate, describeTemplate, ejectInstance, findSessionInstance, hasPageModule, initializeWorkspacePage, listTemplates, loadTemplate, pageSource, publishFromCommit, publishFromSource, rawParams, resolveParams, scaffoldTemplate, sessionIdentity, syncTemplateInstances } from '../lib/page-publish.mjs';
import { parseArgs } from '../lib/args.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { copyStarterTemplates } from './support/starter-templates.mjs';
import { carrying } from '../../../scripts/test/helpers/present.mjs';

/** A synced instance's account of its reducers. @typedef {{ action: string, reason?: string, imports?: string[], topics?: string[], notOnLog?: string[] }} Reducers */

/** A workspace folder with the starter's real templates/ and a scripted page module set for `tiny`, removed with `t`. */
async function workspaceFolder(t) {
  const root = tempDir(t, 'templates-');
  await copyStarterTemplates(join(root, 'templates'));
  const tiny = join(root, 'templates', 'tiny');
  await mkdir(tiny);
  await writeFile(join(tiny, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'tiny', version: '1.0.0', title: 'Tiny', description: 'A test template.',
    params: { title: { type: 'string', default: 'Tiny page' }, size: { type: 'number', default: 2 } }, page: { name: '{{title}} ({{size}})', icon: '🧪' } }));
  // Scripted page modules record what the pipeline passes them.
  await writeFile(join(tiny, 'agent.mjs'), 'export const openPage = () => ({});\n');
  await writeFile(join(tiny, 'setup.mjs'), 'export async function initializePage(context, options) { globalThis.calls.push(["init", context.page.slug, options]); return { creator: "agent" }; }\n');
  await writeFile(join(tiny, 'build.mjs'), 'export async function buildPage(context, options) { globalThis.calls.push(["build", context.page.slug, options.params, options.template?.name, String(options.output), String(options.root)]); return "built"; }\n');
  await writeFile(join(tiny, 'publish.mjs'), 'export async function publishPage(context, options) { globalThis.calls.push(["publish", context.page.slug, String(options.root)]); return { publicationId: "p".repeat(64), version: 1 }; }\n');
  await writeFile(join(tiny, 'domain.mjs'), 'export const imports = {}; export const topics = {};\n');
  await mkdir(join(root, 'node_modules', 'esbuild'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'esbuild', 'package.json'), JSON.stringify({ name: 'esbuild', main: 'index.js' }));
  await writeFile(join(root, 'node_modules', 'esbuild', 'index.js'), 'exports.build = () => {};\n');
  await writeFile(join(root, 'package.json'), '{"name":"ws","type":"module"}');
  return root;
}
function stubWorkspace(root) {
  const pages = {}, created = [];
  /** @type {import('../lib/workspace.mjs').Workspace} A partial fake: page records and creation. */
  const workspace = fake({
    root, config: { pages }, paths: { pages: join(root, '.tendriller', 'pages') },
    async createPage(slug, body) { created.push({ slug, ...body }); pages[slug] = { id: `id${Object.keys(pages).length}`.padEnd(12, 'a') }; return { id: pages[slug].id, page_url: `https://${slug}.pages.example/` }; },
    async page(slug) { if (!pages[slug]) throw Object.assign(Error('unknown'), { code: 'page_unknown' }); return { slug, id: pages[slug].id, page_url: `https://${slug}.pages.example/` }; },
    async pageContext(slug) { return { page: { slug, id: pages[slug].id } }; },
  });
  return { workspace, created };
}

test('historical custom publication runs the selected commit scripts and rejects encrypted custom builds', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  await workspace.createPage('demo', {});
  const pageDir = join(root, 'pages', 'demo');
  await mkdir(pageDir, { recursive: true });
  await writeFile(join(pageDir, 'build.mjs'), 'export function buildPage() { throw new Error("live checkout build"); }');
  await writeFile(join(pageDir, 'publish.mjs'), 'export function publishPage() { throw new Error("live checkout publisher"); }');
  const sha = 'a'.repeat(40);
  const files = new Map(Object.entries({
    'build.mjs': `import { mkdir, writeFile } from 'node:fs/promises';
      export async function buildPage(_page, { output }) {
        await mkdir(output, { recursive: true });
        await writeFile(new URL('index.html', output), 'historical build');
      }`,
    'publish.mjs': `import { readFile } from 'node:fs/promises';
      export async function publishPage(_page, { root, derivation }) {
        return { derivation, pageBytes: await readFile(new URL('index.html', root), 'utf8') };
      }`,
  }).map(([name, text]) => [name, { mode: '100644', bytes: Buffer.from(text) }]));
  /** @type {import('@tendriller/core/source').SourceRepo} A partial fake: the reads a publication makes. */
  const repo = fake({
    summary: async () => ({ defaultBranch: 'main' }),
    readAllFiles: async () => ({ commit: { sha }, files }),
    // A release on the page log names no derivation
    derivation: async ({ ref } = {}) => { assert.equal(ref, sha); return { derivation: null }; },
  });
  await assert.rejects(() => publishFromCommit(workspace, 'demo', { repo, publicationMode: 'encrypted' }),
    { code: 'encrypted_publication_unsupported' });
  const published = await publishFromCommit(workspace, 'demo', { repo, session: fake({}) });
  assert.equal(published.pageBytes, 'historical build');
  assert.equal(published.derivation, undefined, 'the publisher is handed no derivation');

  const staticDir = join(root, 'static');
  await mkdir(staticDir);
  await writeFile(join(staticDir, 'index.html'), 'static page');
  await assert.rejects(() => publishFromSource(workspace, 'demo', { pageDir: staticDir, repo, session: fake({}), group: 'restricted' }),
    { code: 'encrypted_publication_unsupported' });
});

test('workspace publication honors branch groups and rejects attempts to publish them on a public log', async t => {
  const root = await workspaceFolder(t);
  const pageDir = join(root, 'pages', 'demo');
  await mkdir(pageDir, { recursive: true });
  await writeFile(join(pageDir, 'tendril.json'), JSON.stringify({
    format: 'tendriller-page/v1', name: 'Demo', publication: { mode: 'auto', genericWorker: true, branchGroups: { review: 'reviewers' } },
  }));
  /** @type {import('../lib/workspace.mjs').Workspace} A partial fake: one page's context. */
  const workspace = fake({
    root, pageContext: async () => ({
      page: { applicationId: 'app', slug: 'demo' },
      signer: { publicKey: 'key' },
      readPrivate: async name => name === 'prepared.json' ? { applicationId: 'app', publisherKey: 'key' } : null,
    }),
  });
  await assert.rejects(() => buildAndPublishWorkspacePage(workspace, 'demo', { branch: 'review', mode: 'public' }),
    { code: 'publication_mode_conflict' });
  await assert.rejects(() => buildAndPublishWorkspacePage(workspace, 'demo', { mode: 'public-typo' }),
    { code: 'publication_mode_invalid' });
  let detached = false;
  const attach = async () => ({
    session: { extensions: { call: async name => name === 'privatePub.meta' ? { privateLog: false, paranoid: false } : null } },
    detach: async () => { detached = true; },
  });
  await assert.rejects(() => buildAndPublishWorkspacePage(workspace, 'demo', { branch: 'review', attach: fake(attach) }),
    { code: 'encrypted_publication_unsupported' });
  assert.equal(detached, true);
  detached = false;
  const unknown = async () => ({
    session: { extensions: { call: async () => { throw Error('offline'); } } },
    detach: async () => { detached = true; },
  });
  await assert.rejects(() => buildAndPublishWorkspacePage(workspace, 'demo', { attach: fake(unknown) }),
    { code: 'publication_privacy_unknown' });
  assert.equal(detached, true);
  const privateOwner = async () => ({
    session: { extensions: { call: async () => ({ privateLog: true, paranoid: false }) } },
    detach: async () => {},
  });
  await assert.rejects(() => buildAndPublishWorkspacePage(workspace, 'demo', { attach: fake(privateOwner), sandbox: true }),
    { code: 'sandbox_session_required' });
  assert.equal(existsSync(join(pageDir, 'dist')), false);
});

test('the desktop demo preset starts a page anonymous-writable; a preset with an unknown access is invalid', async t => {
  const root = await workspaceFolder(t);
  const demo = await loadTemplate(root, 'desktop', { preset: 'demo' });
  assert.deepEqual(demo.chain, ['desktop-demo', 'desktop']);
  assert.equal(demo.manifest.access, 'write-anonymous');
  assert.equal(demo.manifest.params.demoMode.default, true);
  assert.equal((await loadTemplate(root, 'desktop')).manifest.access, undefined, 'a plain desktop keeps the default access');
  const folder = join(root, 'templates', 'open-anything');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'open-anything', version: '1.0.0',
    title: 'Open', description: 'Bad preset', extends: 'desktop', presets: { wide: { access: 'everyone' } } }));
  await assert.rejects(loadTemplate(root, 'open-anything'), { code: 'template_invalid', message: /preset "wide" access is one of/ });
});

test('the starter ships manifests for the 4 core templates; session presets resolve via --preset and legacy <base>-<preset> aliases', async t => {
  const root = await workspaceFolder(t);
  const names = (await listTemplates(root)).map(item => item.name);
  for (const name of ['home', 'notes', 'project-hub', 'session', 'tiny']) assert.ok(names.includes(name), name);
  for (const removed of ['session-brief', 'session-chat', 'session-monitor', 'session-review']) assert.equal(names.includes(removed), false, `${removed} should be an inline preset, not a separate folder`);
  const monitorByPreset = await loadTemplate(root, 'session', { preset: 'monitor' });
  const monitor = await loadTemplate(root, 'session-monitor');
  assert.deepEqual(monitor.chain, ['session-monitor', 'session']);
  assert.deepEqual(monitorByPreset.chain, ['session-monitor', 'session']);
  assert.equal(monitor.codeName, 'session');
  assert.ok(/** @type {string[]} */ (monitor.manifest.params.layout.default).includes('metrics'));
  assert.ok(monitor.manifest.params.goal, 'base params are inherited');
  assert.equal(monitor.manifest.page.icon, '📈');
  assert.equal(monitor.manifest.page.name, '{{title}}', 'base page defaults are inherited');
  const sessions = (await listTemplates(root)).filter(item => item.session);
  assert.deepEqual(sessions.map(item => item.name), ['session']);
  assert.deepEqual(Object.keys(sessions[0].presets).sort(), ['brief', 'chat', 'monitor', 'review']);
  // A variant's layout default is validated against the base's enum when resolved.
  assert.throws(() => resolveParams(monitor, { layout: 'now,teleport' }), { code: 'template_param_invalid' });
  assert.deepEqual(resolveParams(monitor, { layout: 'now,chat' }).layout, ['now', 'chat']);
});

test('params: defaults, coercion, unknown names and repeatable --param flags', async t => {
  const root = await workspaceFolder(t);
  const tiny = await loadTemplate(root, 'tiny');
  assert.deepEqual(resolveParams(tiny, {}), { title: 'Tiny page', size: 2 });
  assert.deepEqual(resolveParams(tiny, { size: '5' }), { title: 'Tiny page', size: 5 });
  assert.throws(() => resolveParams(tiny, { colour: 'red' }), { code: 'template_param_unknown' });
  assert.throws(() => resolveParams(tiny, { size: 'many' }), { code: 'template_param_invalid' });
  const { flags } = parseArgs(['page', 'new', '--param', 'title=Hello=World', '--param', 'size=3', '--params', '{"size":4}']);
  assert.deepEqual(rawParams(flags), { size: '3', title: 'Hello=World' });
});

test('a session names its page: stable slug from the session id, title from the repository and day', () => {
  const a = sessionIdentity(fake({ id: 'abc-123', repo: '/work/shop-api', startedAt: new Date('2026-11-28T10:00:00Z') }));
  assert.equal(a.title, 'shop-api · 2026-11-28');
  assert.match(a.slug, /^shop-api-[a-f0-9]{6}$/);
  assert.equal(sessionIdentity(fake({ id: 'abc-123', repo: '/elsewhere/shop-api' })).slug, a.slug);
  assert.notEqual(sessionIdentity(fake({ id: 'abc-124', repo: '/work/shop-api' })).slug, a.slug);
  const titled = sessionIdentity(fake({ id: 'abc-123', title: 'Fix the flaky login test, again!' }));
  assert.match(titled.slug, /^fix-the-flaky-login-test-again-[a-f0-9]{6}$/);
  assert.ok(titled.slug.length <= 48);
  assert.throws(() => sessionIdentity(fake({ id: 'bad id with spaces' })), { code: 'session_id_invalid' });
});

test('page new --template creates, initializes, builds and publishes a thin instance; the same session resumes it', async t => {
  const root = await workspaceFolder(t);
  const { workspace, created } = stubWorkspace(root);
  globalThis.calls = [];
  const first = await createPageFromTemplate(workspace, { template: 'tiny', params: { size: '7' }, session: { id: 'sess-1', host: 'claude-code', cwd: '/work/app', repo: '/work/app' }, genesis: { ownerGrant: 'writer' } });
  assert.match(first.slug, /^app-[a-f0-9]{6}$/);
  assert.match(created[0].name, /^app · \d{4}-\d{2}-\d{2} \(7\)$/);
  assert.equal(created[0].icon, '🧪');
  assert.deepEqual(globalThis.calls.map(call => call[0]), ['init', 'build', 'publish']);
  assert.equal(globalThis.calls[0][2].ownerGrant, 'writer');
  assert.equal(globalThis.calls[0][2].sandbox?.name, 'dev');
  assert.equal(globalThis.calls[0][2].sandbox?.domain, 'app');
  assert.equal(globalThis.calls[0][2].sandbox?.exceptions, 'wasm-eh-v1');
  assert.equal(globalThis.calls[1][2].size, 7);
  assert.match(globalThis.calls[1][2].title, /^app · /);
  assert.ok(globalThis.calls[1][4].endsWith(`/pages/${first.slug}/dist/`), 'builds into the page folder');
  assert.ok(globalThis.calls[1][5].endsWith('/templates/tiny/'), 'from the template source');
  assert.equal(first.publicationId, 'p'.repeat(64));
  for (const step of ['create', 'init', 'build', 'publish', 'total']) assert.equal(typeof first.timings[step], 'number');
  const instance = JSON.parse(await readFile(join(root, 'pages', first.slug, 'instance.json'), 'utf8'));
  assert.equal(instance.template, 'tiny'); assert.equal(instance.templateVersion, '1.0.0');
  assert.equal(instance.session.id, 'sess-1'); assert.equal(instance.session.host, 'claude-code');
  assert.deepEqual(await readFile(join(root, 'pages', first.slug, 'instance.json'), 'utf8').then(text => Object.keys(JSON.parse(text)).sort()), ['createdAt', 'format', 'params', 'session', 'template', 'templateDigest', 'templateVersion']);
  assert.equal(hasPageModule(root, first.slug), true);
  assert.equal((await pageSource(root, first.slug)).directory, join(root, 'templates', 'tiny'));
  assert.equal((await findSessionInstance(root, 'sess-1')).slug, first.slug);
  globalThis.calls = [];
  const again = await createPageFromTemplate(workspace, { template: 'tiny', session: { id: 'sess-1' } });
  assert.equal(again.resumed, true); assert.equal(again.slug, first.slug);
  assert.deepEqual(globalThis.calls, [], 'a resumed session page is not created or published again');
  await assert.rejects(createPageFromTemplate(workspace, { template: 'notes', slug: first.slug }), { code: 'page_instance_mismatch' });
});

test('one-step template publication reports unconfirmed owner chat before an agent runs', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  const pageId = 'a'.repeat(12);
  const directory = join(workspace.paths.pages, pageId);
  const create = workspace.createPage.bind(workspace);
  workspace.createPage = async (slug, options) => {
    const page = await create(slug, options);
    workspace.config.pages[slug].id = pageId;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'host-configuration.json'), JSON.stringify({ tools: { commands: [{ name: 'agentMessage' }] } }));
    return { ...page, id: pageId };
  };
  globalThis.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'chatty' });
  assert.equal(page.publicationId, 'p'.repeat(64));
  const { finding } = /** @type {import('../lib/conversation-delivery.mjs').ConversationReport} */ (page.conversationDelivery);
  assert.ok(finding);
  assert.equal(finding.code, 'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.equal(finding.severity, 'error');
});

test('one-step template publication uses the setup owner and does not probe or reopen its log', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  const originalContext = workspace.pageContext;
  const originalCreate = workspace.createPage;
  workspace.createPage = (slug, options) => workspace.config.pages[slug] ? workspace.page(slug) : originalCreate(slug, options);
  const requests = [];
  workspace.pageContext = async slug => ({
    ...await originalContext(slug),
    host: fake({ async request(path) { requests.push(path); throw Error('unexpected host request'); } }),
  });
  const template = join(root, 'templates', 'tiny');
  await writeFile(join(template, 'setup.mjs'), `
    export async function initializePage(context, { interrupt }, publication) {
      globalThis.calls.push(['open']);
      try {
        publication?.prepare();
        if (interrupt) throw Error('setup interrupted');
        await publication?.publish({ publishRelease() {} });
        return { creator: 'agent' };
      } finally {
        globalThis.calls.push(['close']);
      }
    }
  `);
  await writeFile(join(template, 'publish.mjs'), `
    export async function publishPage(context, { session }) {
      if (typeof session?.publishRelease !== 'function') throw Error('setup owner missing');
      globalThis.calls.push(['publish']);
      return { publicationId: 'published' };
    }
  `);
  globalThis.calls = [];
  const interrupting = { interrupt: true };
  await assert.rejects(createPageFromTemplate(workspace, { template: 'tiny', slug: 'retry', genesis: /** @type {any} an option only the scripted setup reads, unknown to the real one */ (interrupting) }), /setup interrupted/);
  assert.deepEqual(globalThis.calls.map(call => call[0]), ['open', 'close']);
  const originalId = workspace.config.pages.retry.id;
  globalThis.calls = [];
  const result = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'retry' });
  assert.equal(result.id, originalId);
  assert.equal(result.publicationId, 'published');
  assert.deepEqual(globalThis.calls.map(call => call[0]), ['open', 'build', 'publish', 'close']);
  assert.deepEqual(requests, []);
});

test('page new --no-publish initializes the page, so the suggested tendril page publish can build and sign it', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  globalThis.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'later', publish: false });
  assert.deepEqual(globalThis.calls.map(call => call[0]), ['init'], 'initialized; neither built nor published');
  assert.equal(page.creator, 'agent');
  assert.equal(page.publicationId, undefined);
  assert.equal(page.next, 'tendril page publish later');
});

test('sync-template republishes only instances whose template or runtime changed; eject copies the source and keeps params', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  globalThis.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'one' });
  await mkdir(join(root, '.tendriller', 'pages', workspace.config.pages.one.id), { recursive: true });
  await writeFile(join(root, '.tendriller', 'pages', workspace.config.pages.one.id, 'initialized.json'), '{}');
  assert.deepEqual((await syncTemplateInstances(workspace, {})).instances.map(item => item.action), ['current']);
  await writeFile(join(root, 'templates', 'tiny', 'index.html'), '<title>{{title}} v2</title>');
  assert.deepEqual((await syncTemplateInstances(workspace, { dryRun: true })).instances.map(item => item.action), ['would-sync']);
  globalThis.calls = [];
  const synced = (await syncTemplateInstances(workspace, {})).instances[0];
  assert.equal(synced.action, 'synced');
  assert.equal(/** @type {Reducers} */ (synced.reducers).reason, 'agent_program_required');
  assert.deepEqual(globalThis.calls.map(call => call[0]), ['build', 'publish']);
  assert.equal((await syncTemplateInstances(workspace, {})).instances[0].action, 'current');
  // A workspace upgrade moves the runtime under an unchanged template
  await writeFile(join(root, 'composition.json'), JSON.stringify({ runtime: 'a'.repeat(64) }));
  assert.equal((await syncTemplateInstances(workspace, { dryRun: true })).instances[0].action, 'would-sync');
  assert.equal((await syncTemplateInstances(workspace, {})).instances[0].action, 'synced');
  assert.equal((await syncTemplateInstances(workspace, {})).instances[0].action, 'current');
  const described = await describeTemplate(root, 'tiny');
  assert.deepEqual(described.instances.map(item => [item.slug, item.current]), [[page.slug, true]]);

  const ejected = await ejectInstance(root, 'one');
  assert.equal(ejected.ejected, true);
  assert.equal(existsSync(join(root, 'pages', 'one', 'instance.json')), false);
  assert.equal(existsSync(join(root, 'pages', 'one', 'build.mjs')), true);
  const source = await pageSource(root, 'one');
  assert.equal(source.kind, 'source'); assert.deepEqual(source.params, { title: 'Tiny page', size: 2 });
});

test('sync-template binds changed reducers through the owner\'s log.bind in one call, and reports topics the log does not have', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  globalThis.calls = [];
  // The page is created from a template with no domain yet; the domain arrives with the template's next version
  // (creating a page reads an existing domain.mjs, and a module is cached by its URL)
  await rm(join(root, 'templates', 'tiny', 'domain.mjs'));
  await createPageFromTemplate(workspace, { template: 'tiny', slug: 'one' });
  await mkdir(join(root, '.tendriller', 'pages', workspace.config.pages.one.id), { recursive: true });
  await writeFile(join(root, '.tendriller', 'pages', workspace.config.pages.one.id, 'initialized.json'), '{}');
  const source = 'export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };\n';
  await writeFile(join(root, 'templates', 'tiny', 'domain.mjs'), `export const imports = { 'app/pipe': ${JSON.stringify(source)} }; export const topics = { 'agent/message': { module: 'app/pipe' }, 'later/topic': { module: 'app/pipe', config:{ policy:{locked:true} } }, 'runs': { module:null } };\n`);
  const seen = [];
  let refuse = true;
  const attach = async () => ({
    session: {
      submit: async () => { throw Error('bytes and bindings travel in one log.bind call'); },
      extensions: {
        call: async (name, args) => {
          if (name === 'log.bindings') return { logId: 'l', domains: [{ domain: 'app', privacy: { content: { group: 'default' } }, topics: ['agent/message'] }], topics: {runs:{module:'cas:sha256-'+ 'a'.repeat(64),config:{grants:{pinned:true}}}}, sealed: [] };
          if (name === 'log.bind' && refuse) throw Error('upgrade denied');
          if (name === 'log.bind') { seen.push(args[0]); return { bound: 1, topics: {} }; }
          throw Error(`unexpected ${name}`);
        },
      },
    },
    detach: async () => {},
  });
  await assert.rejects(syncTemplateInstances(workspace, { attach: fake(attach) }),/upgrade denied/);
  assert.equal((await syncTemplateInstances(workspace, { dryRun:true })).instances[0].action,'would-sync');
  refuse = false;
  const synced = (await syncTemplateInstances(workspace, { attach: fake(attach) })).instances[0];
  assert.equal(synced.action, 'synced');
  // A template topic the log does not have yet is bound too
  const reducers = /** @type {Reducers} */ (synced.reducers);
  assert.deepEqual({ action: reducers.action, imports: reducers.imports, topics: reducers.topics, notOnLog: reducers.notOnLog },
    { action: 'published', imports: ['app/pipe'], topics: ['agent/message', 'later/topic'], notOnLog: undefined });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].sources, { 'app/pipe': source });
  assert.deepEqual(seen[0].topics, { 'agent/message': { module: 'app/pipe' }, 'later/topic': { module: 'app/pipe', config:{ policy:{locked:true} } } });
});

test('template new scaffolds a manifest-only variant or a source copy', async t => {
  const root = await workspaceFolder(t);
  const variant = await scaffoldTemplate(root, 'triage', { extendsName: 'session-review', title: 'Incident triage' });
  assert.equal(variant.extends, 'session-review');
  assert.equal(existsSync(join(root, 'templates', 'triage', 'page.mjs')), false);
  assert.deepEqual((await loadTemplate(root, 'triage')).chain, ['triage', 'session-review', 'session']);
  const copy = await scaffoldTemplate(root, 'mynotes', { from: 'notes' });
  assert.equal(copy.name, 'mynotes');
  assert.equal(existsSync(join(root, 'templates', 'mynotes', 'page.mjs')), true);
  await assert.rejects(scaffoldTemplate(root, 'mynotes', { from: 'notes' }), { code: 'template_exists' });
  await assert.rejects(scaffoldTemplate(root, 'x1', {}), { code: 'template_base_required' });
  // A source page copied from a declarative template (npm run page:new) records its origin.
  await copyTemplateToPage(root, 'diary', 'notes', { params: { title: 'Diary' } });
  assert.equal(JSON.parse(await readFile(join(root, 'pages', 'diary', 'origin.json'), 'utf8')).params.title, 'Diary');
  assert.equal((await pageSource(root, 'diary')).kind, 'declarative');
});

test('manifests are validated', async t => {
  const root = await workspaceFolder(t);
  await mkdir(join(root, 'templates', 'broken'));
  await writeFile(join(root, 'templates', 'broken', 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'other', version: '1', title: 'x', description: 'y' }));
  await assert.rejects(loadTemplate(root, 'broken'), { code: 'template_invalid' });
  await assert.rejects(loadTemplate(root, 'nope'), { code: 'template_unknown' });
  await writeFile(join(root, 'templates', 'broken', 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'broken', version: '1.0.0', title: 'x', description: 'y', extends: 'broken2' }));
  await mkdir(join(root, 'templates', 'broken2'));
  await writeFile(join(root, 'templates', 'broken2', 'template.json'), JSON.stringify({ format: 'tendriller-template/v1', name: 'broken2', version: '1.0.0', title: 'x', description: 'y', extends: 'broken' }));
  await assert.rejects(loadTemplate(root, 'broken'), /extends itself/);
});

test('initializeWorkspacePage supports declarative domain-only pages without setup.mjs', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  await workspace.createPage('decl', { name: 'Declarative' });
  const dir = join(root, 'pages', 'decl');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'decl', title: 'Declarative', entry: 'page.mjs', html: 'index.html' }));
  await writeFile(join(dir, 'domain.mjs'), 'export const definition = { id: "decl" }; export const imports = { "app/x": "export default {};" }; export const topics = { x: { module: "app/x" } };\n');
  // Stub @tendriller/kit helpers inside the workspace node_modules so the fallback path is exercised directly.
  const kitDir = join(root, 'node_modules', '@tendriller', 'kit');
  await mkdir(join(kitDir, 'helpers'), { recursive: true });
  await writeFile(join(kitDir, 'package.json'), JSON.stringify({ name: '@tendriller/kit', type: 'module', exports: { './helpers/*': './helpers/*.mjs' } }));
  await writeFile(join(kitDir, 'helpers', 'prepare-host.mjs'), 'export async function prepareHost(ctx, opts) { return { hostPrepared: opts.definition.id, slug: ctx.page.slug }; }\n');
  await writeFile(join(kitDir, 'helpers', 'page-data.mjs'), 'export async function initializePageData(ctx, opts) { return { creator: opts.browserFirst ? "browser" : "agent", topics: Object.keys(opts.topics) }; }\n');
  const result = await initializeWorkspacePage(workspace, 'decl', { genesis: { browserFirst: false } });
  assert.deepEqual(result, { hostPrepared: 'decl', slug: 'decl', creator: 'agent', topics: ['x'] });
});

test('initializeWorkspacePage refuses a domain.mjs export no page log reads, with or without setup.mjs, and names it', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  const kitDir = join(root, 'node_modules', '@tendriller', 'kit');
  await mkdir(join(kitDir, 'helpers'), { recursive: true });
  await writeFile(join(kitDir, 'package.json'), JSON.stringify({ name: '@tendriller/kit', type: 'module', exports: { './helpers/*': './helpers/*.mjs' } }));
  await writeFile(join(kitDir, 'helpers', 'prepare-host.mjs'), 'export async function prepareHost() { return {}; }\n');
  await writeFile(join(kitDir, 'helpers', 'page-data.mjs'), 'export async function initializePageData() { return { initialized: true }; }\n');
  const domain = extra => `export const definition = { id: "kept" }; export const imports = { "app/x": "export default {};" }; export const topics = { x: { module: "app/x" } };\n${extra}\n`;
  // (a module is cached by its URL, so each case is its own page)
  for (const [slug, withSetup, extra] of /** @type {[string, boolean, string][]} */ ([
    ['helpers-only', false, 'export const deriveView = () => null; export const VIEW_SOURCE = "export default {};";'],
    ['helpers-setup', true, 'export const deriveView = () => null;'],
    ['seals-only', false, 'export const seals = { frozen: ["x"] };'],
    ['seals-setup', true, 'export const seals = { frozen: ["x"] };'],
  ])) {
    await workspace.createPage(slug, { name: slug });
    const dir = join(root, 'pages', slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: slug, title: slug, entry: 'page.mjs', html: 'index.html' }));
    if (withSetup) await writeFile(join(dir, 'setup.mjs'), 'export async function initializePage() { return { setupRan: true }; }\n');
    await writeFile(join(dir, 'domain.mjs'), domain(extra));
    if (slug.startsWith('helpers')) {
      // Helpers the page's own files import are fine
      assert.ok(await initializeWorkspacePage(workspace, slug, { genesis: {} }), `${slug} initializes`);
      continue;
    }
    // A setting nothing reads fails by name, before anything is created
    await assert.rejects(initializeWorkspacePage(workspace, slug, { genesis: {} }), (/** @type {Error & { code?: string, exit?: number }} */ error) => {
      assert.equal(error.code, 'DOMAIN_EXPORT_UNKNOWN');
      assert.equal(error.exit, 64);
      assert.match(error.message, new RegExp(`^pages/${slug}/domain\\.mjs exports 'seals', which page logs do not support\\.`, 'u'));
      return true;
    });
  }
});

test('a declarative page\'s declared groups reach page creation with their topic bindings', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  await workspace.createPage('grouped', { name: 'Grouped' });
  const dir = join(root, 'pages', 'grouped');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'grouped', title: 'Grouped', entry: 'page.mjs', html: 'index.html',
    groups: { journal: { members: ['owner'], agents: false, topics: ['journal'] } } }));
  await writeFile(join(dir, 'domain.mjs'), 'export const definition = { id: "grouped" }; export const imports = { "app/x": "export default {};" }; export const topics = { x: { module: "app/x" }, journal: { module: "app/x" } };\n');
  const kitDir = join(root, 'node_modules', '@tendriller', 'kit');
  await mkdir(join(kitDir, 'helpers'), { recursive: true });
  await writeFile(join(kitDir, 'package.json'), JSON.stringify({ name: '@tendriller/kit', type: 'module', exports: { './helpers/*': './helpers/*.mjs' } }));
  await writeFile(join(kitDir, 'helpers', 'prepare-host.mjs'), 'export async function prepareHost() { return {}; }\n');
  await writeFile(join(kitDir, 'helpers', 'page-data.mjs'), 'export async function initializePageData(ctx, opts) { return { groups: opts.groups }; }\n');
  const { groups } = await initializeWorkspacePage(workspace, 'grouped', { genesis: {} });
  assert.deepEqual(groups.declarations, { journal: { label: 'journal', members: ['owner'], agents: false, topics: ['journal'] } });
  assert.deepEqual(groups.bindings, { journal: { module: 'app/x' } });
  assert.deepEqual(Object.keys(groups.imports), ['app/x']);
});

test('repo-scoped .tendriller/templates/ take precedence, extend workspace templates, and persist templateRepo on instances', async t => {
  const root = await workspaceFolder(t);
  const repo = tempDir(t, 'tendriller-repo-tpl-');
  await mkdir(join(repo, '.git'), { recursive: true });
  const { workspace } = stubWorkspace(root);

  // Scaffold a repo-local template extending a workspace template (`session-review`) and a full copy from `tiny`.
  const variant = await scaffoldTemplate(root, 'repo-audit', {
    extendsName: 'session-review',
    repoRoot: repo,
    title: 'Repo Audit',
    description: 'Bespoke audit board for this repository.',
  });
  assert.equal(variant.scope, 'repo');
  assert.equal(existsSync(join(repo, '.tendriller', 'templates', 'repo-audit', 'template.json')), true);

  const inherited = await loadTemplate(root, 'repo-audit', { repoRoot: repo, preset: 'monitor' });
  assert.deepEqual(inherited.chain, ['repo-audit-monitor', 'repo-audit', 'session-review', 'session']);
  assert.ok(/** @type {string[]} */ (inherited.manifest.params.layout.default).includes('metrics'));

  const custom = await scaffoldTemplate(root, 'repo-tiny', { from: 'tiny', repoRoot: repo, title: 'Repo Tiny' });
  assert.equal(custom.scope, 'repo');
  assert.equal(existsSync(join(repo, '.tendriller', 'templates', 'repo-tiny', 'build.mjs')), true);

  // Listing with repoRoot returns repo templates first with scope: 'repo'.
  const listed = await listTemplates(root, { repoRoot: repo });
  assert.equal(listed[0].scope, 'repo');
  assert.ok(listed.some(item => item.name === 'repo-audit' && item.scope === 'repo' && item.extends === 'session-review'));

  // Creating an instance records templateRepo so pageSource resolves the repo template even from outside the repo.
  globalThis.calls = [];
  const created = await createPageFromTemplate(workspace, { template: 'repo-tiny', slug: 'repo-one', repoRoot: repo });
  assert.equal(created.slug, 'repo-one');
  const instance = JSON.parse(await readFile(join(root, 'pages', 'repo-one', 'instance.json'), 'utf8'));
  assert.equal(instance.templateRepo, repo);
  const resolved = await pageSource(root, 'repo-one');
  assert.equal(resolved.kind, 'instance');
  assert.equal(resolved.template.scope, 'repo');
  assert.equal(resolved.directory, join(repo, '.tendriller', 'templates', 'repo-tiny'));

});

test('standalone workspaces without a local templates/ folder fall back to built-in @tendriller/kit templates (including SEA runtime)', async t => {
  const emptyWs = tempDir(t, 'tendriller-builtin-ws-');
  const fakeSea = tempDir(t, 'tendriller-fake-sea-');
  const prevSea = process.env.TENDRIL_SEA_RUNTIME_DIR;
  try {
    // 1. Direct fallback to installed @tendriller/kit/templates in an empty workspace (no copied templates/ folder)
    await copyStarterTemplates(join(emptyWs, 'node_modules', '@tendriller', 'kit', 'templates'));
    const listed = await listTemplates(emptyWs);
    const names = listed.map(item => item.name);
    for (const expected of ['home', 'notes', 'project-hub', 'session']) {
      assert.ok(names.includes(expected), `built-in fallback should include ${expected}`);
    }
    assert.ok(listed.every(item => item.scope === 'builtin'), 'all fallback entries report scope: builtin');
    const sessionReview = await loadTemplate(emptyWs, 'session', { preset: 'review' });
    assert.equal(sessionReview.scope, 'builtin');
    assert.equal(sessionReview.codeName, 'session');

    // 2. Workspace templates/ overrides builtin with scope: workspace; repo extends builtin seamlessly
    const repo = tempDir(t, 'tendriller-builtin-repo-');
    await mkdir(join(repo, '.git'), { recursive: true });
    const repoVariant = await scaffoldTemplate(emptyWs, 'custom-review', {
      extendsName: 'session-review',
      repoRoot: repo,
      title: 'Custom Review',
      description: 'Extends built-in session review without any workspace templates/ folder.',
    });
    assert.equal(repoVariant.scope, 'repo');
    assert.equal(repoVariant.extends, 'session-review');
    const loaded = await loadTemplate(emptyWs, 'custom-review', { repoRoot: repo });
    assert.deepEqual(loaded.chain, ['custom-review', 'session-review', 'session']);
    assert.equal(loaded.scope, 'repo');

    // 3. TENDRIL_SEA_RUNTIME_DIR takes precedence for built-in resolution in SEA mode
    const seaTplDir = join(fakeSea, 'node_modules', '@tendriller', 'kit', 'templates', 'sea-only');
    await mkdir(seaTplDir, { recursive: true });
    await writeFile(join(seaTplDir, 'template.json'), JSON.stringify({
      format: 'tendriller-template/v1',
      name: 'sea-only',
      version: '1.0.0',
      title: 'SEA Only',
      description: 'Proves TENDRIL_SEA_RUNTIME_DIR built-in template resolution.',
    }));
    await writeFile(join(seaTplDir, 'agent.mjs'), 'export async function run() {}\n');
    await writeFile(join(seaTplDir, 'build.mjs'), 'export async function buildPage() { return "ok"; }\n');
    await writeFile(join(seaTplDir, 'setup.mjs'), 'export async function preparePage() { return {}; }\n');
    process.env.TENDRIL_SEA_RUNTIME_DIR = fakeSea;
    const seaListed = await listTemplates(emptyWs);
    assert.deepEqual(seaListed.map(item => [item.name, item.scope]), [['sea-only', 'builtin']]);
  } finally {
    if (prevSea === undefined) delete process.env.TENDRIL_SEA_RUNTIME_DIR;
    else process.env.TENDRIL_SEA_RUNTIME_DIR = prevSea;
  }
});

test('page new identifies literal schema violations and tells the caller to reuse the registered slug', async t => {

  const peer = import.meta.resolve('@chronolog/peer-session');
  const cases = [
    { helper: 'defineCommand', name: 'pick', code: 'APPLICATION_SCHEMA_UNSUPPORTED', field: '/commands/pick/input/properties/n~1a~0me/enum',
      schema: '{type:"object",properties:{"n/a~me":{type:"integer",enum:[1,2]}}}', rule: /Numeric enums are unsupported/ },
    { helper: 'defineQuery', name: 'find', code: 'APPLICATION_SCHEMA_INVALID', field: '/queries/find/input/properties',
      schema: '{type:"object"}', rule: /must declare a properties object/ },
  ];
  for (const { helper, name, code, field, schema, rule } of cases) {
    const root = await workspaceFolder(t);
    const directory = join(root, 'templates', 'tiny');
    await writeFile(join(directory, 'setup.mjs'), 'export { initializePage } from "./domain.mjs";');
    const routeField = helper === 'defineCommand' ? `command:${JSON.stringify(name)}` : `query:${JSON.stringify(name)}`;
    await writeFile(join(directory, 'domain.mjs'), `import {${helper}} from ${JSON.stringify(peer)};
      const methods = {
        ${name}: ${helper}({description:"test",topic:"items",${routeField},input:${schema}}),
      };
      export function initializePage() { return methods; }
    `);
    const { workspace, created } = stubWorkspace(root);
    const session = { id: 'existing-agent-session', host: 'claude-code', cwd: root };
    await assert.rejects(createPageFromTemplate(workspace, { slug: name, template: 'tiny', session }), (/** @type {Error & { code?: string, hint: string, details: { member: string, file: string, path: string } }} */ error) => {
      assert.equal(error.code, code);
      assert.equal(error.details.member, name);
      assert.equal(error.details.file, 'domain.mjs');
      assert.equal(error.details.path, field);
      assert.match(error.message, rule);
      assert.match(error.hint, /Example: .*already registered.*tendril page init .*tendril page publish/);
      return true;
    });
    assert.equal(created.length, 1);
    const instance = JSON.parse(await readFile(join(root, 'pages', name, 'instance.json')));
    assert.equal(instance.template, 'tiny');
    assert.equal(instance.session.id, session.id);
    // The failed first call persisted the instance, so page new would only
    // return this record. The diagnostic directs users to explicit init.
    const retry = await createPageFromTemplate(workspace, { slug: name, template: 'tiny', session });
    assert.equal(retry.resumed, true);
    assert.equal(created.length, 1);
  }
});

test('checkpointWorkspacePage calls log.checkpoint through attached page session and forwards domain/minDelta', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  await workspace.createPage('chk', { name: 'Checkpoint Page' });
  const calls = [];
  const attach = async () => ({
    session: {
      extensions: {
        call: async (name, args) => {
          calls.push([name, args]);
          if (name === 'log.checkpointStatus') return [
            { domain: 'os', tip: 140, checkpointed: 76 },
            { domain: 'notes', tip: 140, checkpointed: 77 },
          ];
          if (name === 'log.checkpoint') {
            return [{ domain: args[0] || 'os', height: 140, stateRoot: 'a'.repeat(64) }];
          }
          throw Error(`unexpected ${name}`);
        },
      },
    },
    detach: async () => { calls.push(['detach']); },
  });
  const result = await checkpointWorkspacePage(workspace, 'chk', { domain: 'os', minDelta: 0, attach: fake(attach) });
  assert.equal(result.slug, 'chk');
  assert.equal(result.id, (await workspace.page('chk')).id);
  assert.equal(result.checkpoints.length, 1);
  assert.equal(/** @type {{ height: number }} */ (result.checkpoints[0]).height, 140);
  assert.deepEqual(calls[0], ['log.checkpoint', ['os']]);
  assert.deepEqual(calls[1], ['detach']);
  calls.length = 0;
  const due = await checkpointWorkspacePage(workspace, 'chk', { minDelta: 64, attach: fake(attach) });
  assert.deepEqual(due.checkpoints.map(item => /** @type {{ domain: string }} */ (item).domain), ['os']);
  assert.deepEqual(calls, [
    ['log.checkpointStatus', []],
    ['log.checkpoint', ['os']],
    ['detach'],
  ]);
});

test('attachOrOpenPageSession retries across BYTES_STORE_IN_USE and logs a single progress note', async () => {
  let attachCalls = 0;
  let openCalls = 0;
  const notes = [];
  const fakeSession = { id: 'attached-session' };
  const result = await attachOrOpenPageSession(fake({ root: '/tmp/ws' }), 'chronolog-os-demo', fake({ page: { id: 'p1' } }), {
    waitMs: 5_000,
    pollMs: 5,
    onWait: msg => notes.push(msg),
    attachPage: async () => {
      attachCalls += 1;
      if (attachCalls < 3) {
        throw Object.assign(new Error('owner unreachable'), { code: 'OWNER_UNREACHABLE' });
      }
      return { session: fakeSession, detach: async () => {} };
    },
    openNativePage: async () => {
      openCalls += 1;
      throw Object.assign(new Error('locked'), { code: 'BYTES_STORE_IN_USE' });
    },
  });
  assert.equal(result.session, fakeSession);
  assert.equal(attachCalls, 3);
  assert.equal(openCalls, 2);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /chronolog-os-demo/);
});

test('Home instances resolve the declarative build and owner-only groups from the installed template', async t => {
  const root = await workspaceFolder(t);
  const dir = join(root, 'pages', 'home');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'instance.json'), JSON.stringify({
    format: 'tendriller-page-instance/v1', template: 'home', params: { scope: 'account' },
  }));
  const source = await pageSource(root, 'home');
  assert.equal(source.kind, 'instance');
  assert.equal(source.manifest.format, 'tendriller-page/v1');
  assert.equal(/** @type {{ access: { agents: boolean } }} */ (source.manifest.groups).access.agents, false);
  assert.equal(source.output, join(dir, 'dist'));
});

test('publish-only Home can read a release without a participant and closes the temporary session', async () => {
  const page = /** @type {import('../lib/workspace.mjs').PageContext} */ (fake({ page: { id: 'personal-home' } }));
  const session = { releases: async () => ({ main: { treeRoot: 'verified-root', files: {} } }) };
  let closed = 0;
  const opened = await attachOrOpenPageSession(fake({}), 'home', page, {
    attachPage: async () => { throw Object.assign(Error('no participant'), { code: 'OWNER_UNREACHABLE' }); },
    openNativePage: async context => {
      assert.equal(context, page);
      return { session: fake(session), close: async () => { closed++; } };
    },
  });
  assert.equal(/** @type {{ main: { treeRoot: string } }} */ (await opened.session.releases?.()).main.treeRoot, 'verified-root');
  await opened.detach();
  assert.equal(closed, 1);
});

test('unified private shell SDK, public worker-extensions auto-wiring, HTML interpolation, and STANDARD_SANDBOX_SPEC', async t => {
  const { generateEncryptedPublicShell, interpolateHtml, STANDARD_SANDBOX_SPEC } = await import('@tendriller/core/sandbox-build');
  const { inspectPageBuildPlan, seedInitialSourceRepo } = await import('../lib/page-publish.mjs');

  // 1. Single shared STANDARD_SANDBOX_SPEC including `source` topic
  assert.ok(STANDARD_SANDBOX_SPEC.topics.includes('source'));
  assert.ok(STANDARD_SANDBOX_SPEC.topics.includes('vfs'));
  assert.ok(STANDARD_SANDBOX_SPEC.topics.includes('procs'));

  // 2. Unified 2-line static private boot shell referencing @tendriller/kit/helpers/private-shell
  const publicFiles = generateEncryptedPublicShell({ configuration: { applicationId: 'app-test' } });
  const shellText = Buffer.from(publicFiles.get('shell.mjs')).toString('utf8');
  assert.match(shellText, /bootPrivateShell/);
  assert.match(shellText, /@tendriller\/kit\/helpers\/private-shell/);
  assert.ok(shellText.split('\n').length <= 4, 'shell.mjs should be a 2-line thin entry');

  // 3. Public in-log HTML interpolation escapes params and falls back to pageName for {{title}}
  assert.equal(
    interpolateHtml('<title>{{title}}</title><p>{{greeting}}</p>', { greeting: 'Hi <team>' }, 'Demo'),
    '<title>Demo</title><p>Hi &lt;team&gt;</p>',
  );

  // 4. Declarative page with worker-extensions.mjs auto-wires configuration.worker.extensions
  const root = await workspaceFolder(t);
  const pageDir = join(root, 'pages', 'ext-demo');
  await mkdir(pageDir, { recursive: true });
  await writeFile(join(pageDir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'ext-demo' }));
  await writeFile(join(pageDir, 'index.html'), '<!doctype html><title>{{title}}</title>');
  await writeFile(join(pageDir, 'page.mjs'), 'export default {};\n');
  await writeFile(join(pageDir, 'domain.mjs'), 'export const definition = { id: "ext-demo", commands: {}, queries: {} }; export const imports = {}; export const topics = {};\n');
  await writeFile(join(pageDir, 'worker-extensions.mjs'), 'export default () => ({ methods: {}, access: {} });\n');
  const plan = carrying(await inspectPageBuildPlan(fake({ root }), 'ext-demo', {
    context: fake({
      page: { id: 'p-ext', applicationId: 'app-ext', name: 'Ext Demo', pageUrl: 'https://ext.example/' },
      host: { base: 'https://host.example' },
      service: 'https://host.example',
      signer: { publicKey: 'a'.repeat(64) },
      readPrivate: async name => (name === 'prepared.json' ? { applicationId: 'app-ext', publisherKey: 'a'.repeat(64) } : null),
    }),
  }), 'params');
  assert.equal(/** @type {{ worker?: { extensions?: string } }} */ (plan.params.configuration).worker?.extensions, './worker-extensions.mjs');

  // 5. seedInitialSourceRepo is a clean no-op when source is unbound
  const res = await seedInitialSourceRepo(fake({ extensions: { call: async () => ({ initialized: false }) } }), pageDir);
  assert.equal(res.seeded, false);
});
