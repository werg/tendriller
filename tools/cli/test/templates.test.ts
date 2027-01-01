import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { principalIdOf } from '@tendriller/core/principal';
import type { SourceRepo } from '@tendriller/core/source';
import { attachOrOpenPageSession, buildAndPublishWorkspacePage, createPageFromTemplate, initializeWorkspacePage, publishFromCommit, publishFromSource, syncTemplateInstances } from '../lib/page-publish.ts';
import { copyTemplateToPage, describeTemplate, ejectInstance, findSessionInstance, hasPageModule, listTemplates, loadTemplate, pageSource, rawParams, resolveParams, scaffoldTemplate, sessionIdentity } from '../lib/template-registry.ts';
import type { ConversationReport } from '../lib/conversation-delivery.ts';
import type { PageContext, Workspace } from '../lib/workspace.ts';
import { parseArgs } from '../lib/args.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';
import { copyStarterTemplates } from './support/starter-templates.ts';

/** A synced instance's account of its reducers. */
interface Reducers { action: string; reason?: string; imports?: string[]; topics?: string[]; notOnLog?: string[] }

const g = globalThis as typeof globalThis & { calls: unknown[][] };

/** A workspace folder with the starter's real templates/ and a scripted page module set for `tiny`, removed with `t`. */
async function workspaceFolder(t: TestContext) {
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
function stubWorkspace(root: string) {
  const pages: Record<string, { id: string }> = {};
  const created: Record<string, unknown>[] = [];
  const workspace = fake<Workspace>({
    root, config: { pages }, paths: { pages: join(root, '.tendriller', 'pages') },
    signer: async () => ({ publicKey: 'ab'.repeat(1952) }),
    async createPage(slug, body) { created.push({ slug, ...body }); pages[slug] = { id: `id${Object.keys(pages).length}`.padEnd(12, 'a') }; return { id: pages[slug].id, page_url: `https://${slug}.pages.example/` }; },
    async page(slug) { if (!slug || !pages[slug]) throw Object.assign(Error('unknown'), { code: 'page_unknown' }); return { slug, id: pages[slug].id, page_url: `https://${slug}.pages.example/` }; },
    async pageContext(slug) { assert.ok(slug); return { page: { slug, id: pages[slug].id } }; },
  });
  return { workspace, created };
}

/** This workspace's agent, and a page session whose log shows who sent commit `sha`. */
const ME = principalIdOf('ab'.repeat(1952))!;
const sentBy = (authorHex: string, sha: string, outcome = 'accepted') => ({
  history: async () => ({ commands: [{ authorHex, parts: [{ topic: 'source', outcome, input: { action: 'push', commits: [{ sha }] } }] }], next: '', more: false }),
});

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
      export async function publishPage(_page, { root }) {
        return { pageBytes: await readFile(new URL('index.html', root), 'utf8') };
      }`,
  }).map(([name, text]) => [name, { mode: '100644', bytes: Buffer.from(text) }]));
  const repo = fake<SourceRepo>({
    summary: async () => ({ defaultBranch: 'main' }),
    readAllFiles: async () => ({ commit: { sha }, files }),
  });
  await assert.rejects(() => publishFromCommit(workspace, 'demo', { repo, publicationMode: 'encrypted', runCommitScripts: true }),
    { code: 'encrypted_publication_unsupported' });
  const publishing = (session: object, options: object = {}, from = repo) =>
    publishFromCommit(workspace, 'demo', { repo: from, session: fake(session), ...options }) as unknown as Promise<{ pageBytes?: unknown }>;
  assert.equal((await publishing(sentBy(ME, sha))).pageBytes, 'historical build', 'this agent sent the commit');
  // Anyone may write any author into a Git commit; who signed the command that carried it is what counts
  for (const session of [sentBy('b'.repeat(64), sha), sentBy(ME, 'c'.repeat(40)), sentBy(ME, sha, 'rejected'), {}]) {
    await assert.rejects(publishing(session), { code: 'commit_scripts_refused', message: /build\.mjs and publish\.mjs.*--run-commit-scripts/u });
  }
  assert.equal((await publishing({}, { runCommitScripts: true })).pageBytes, 'historical build', 'asked for by name');
  // What a mirror pulled is somebody else's, though this agent sent it
  const mirrored = fake<SourceRepo>({ summary: async () => ({ defaultBranch: 'main', mirror: { url: 'https://git.example/x' } }), readAllFiles: async () => ({ commit: { sha }, files }) });
  await assert.rejects(publishing(sentBy(ME, sha), {}, mirrored), { code: 'commit_scripts_refused' });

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
  const workspace = fake<Workspace>({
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
    session: { extensions: { call: async (name: string) => name === 'privatePub.meta' ? { privateLog: false, paranoid: false } : null } },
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
  g.calls = [];
  const first = await createPageFromTemplate(workspace, { template: 'tiny', params: { size: '7' }, session: { id: 'sess-1', host: 'claude-code', cwd: '/work/app', repo: '/work/app' }, genesis: { ownerGrant: 'writer' } });
  assert.match(String(first.slug), /^app-[a-f0-9]{6}$/);
  assert.match(String(created[0].name), /^app · \d{4}-\d{2}-\d{2} \(7\)$/);
  assert.deepEqual(g.calls.map(call => call[0]), ['init', 'build', 'publish']);
  assert.equal((g.calls[0][2] as { ownerGrant?: string }).ownerGrant, 'writer');
  assert.equal((g.calls[1][2] as { size?: number }).size, 7);
  assert.match(String((g.calls[1][2] as { title?: string }).title), /^app · /);
  assert.ok(String(g.calls[1][4]).endsWith(`/pages/${first.slug}/dist/`), 'builds into the page folder');
  assert.ok(String(g.calls[1][5]).endsWith('/templates/tiny/'), 'from the template source');
  assert.equal(first.publicationId, 'p'.repeat(64));
  const instance = JSON.parse(await readFile(join(root, 'pages', String(first.slug), 'instance.json'), 'utf8'));
  assert.equal(instance.template, 'tiny'); assert.equal(instance.templateVersion, '1.0.0');
  assert.equal(instance.session.id, 'sess-1'); assert.equal(instance.session.host, 'claude-code');
  assert.equal(hasPageModule(root, String(first.slug)), true);
  assert.equal((await pageSource(root, String(first.slug))).directory, join(root, 'templates', 'tiny'));
  assert.equal((await findSessionInstance(root, 'sess-1'))?.slug, first.slug);
  g.calls = [];
  const again = await createPageFromTemplate(workspace, { template: 'tiny', session: { id: 'sess-1' } });
  assert.equal(again.resumed, true); assert.equal(again.slug, first.slug);
  assert.deepEqual(g.calls, [], 'a resumed session page is not created or published again');
  await assert.rejects(createPageFromTemplate(workspace, { template: 'notes', slug: String(first.slug) }), { code: 'page_instance_mismatch' });
});

test('one-step template publication reports unconfirmed owner chat before an agent runs', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  const pageId = 'a'.repeat(12);
  const directory = join(workspace.paths.pages, pageId);
  const create = workspace.createPage.bind(workspace);
  workspace.createPage = async (slug, options) => {
    const page = await create(slug, options);
    assert.ok(workspace.config.pages);
    workspace.config.pages[slug].id = pageId;
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'host-configuration.json'), JSON.stringify({ tools: { commands: [{ name: 'agentMessage' }] } }));
    return { ...page, id: pageId };
  };
  g.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'chatty' });
  assert.equal(page.publicationId, 'p'.repeat(64));
  const { finding } = page.conversationDelivery as ConversationReport;
  assert.ok(finding);
  assert.equal(finding.code, 'CONVERSATION_RECEIVER_UNCONFIRMED');
  assert.equal(finding.severity, 'error');
});

test('one-step template publication uses the setup owner and does not probe or reopen its log', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  const originalContext = workspace.pageContext;
  const originalCreate = workspace.createPage;
  workspace.createPage = (slug, options) => workspace.config.pages?.[slug] ? workspace.page(slug) : originalCreate(slug, options);
  const requests: string[] = [];
  workspace.pageContext = async slug => ({
    ...await originalContext(slug),
    host: fake({ async request(path: string) { requests.push(path); throw Error('unexpected host request'); } }),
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
  g.calls = [];
  // an option only the scripted setup reads, unknown to the real one
  const interrupting = { interrupt: true };
  await assert.rejects(createPageFromTemplate(workspace, { template: 'tiny', slug: 'retry', genesis: interrupting as unknown as NonNullable<Parameters<typeof createPageFromTemplate>[1]>['genesis'] }), /setup interrupted/);
  assert.deepEqual(g.calls.map(call => call[0]), ['open', 'close']);
  assert.ok(workspace.config.pages);
  const originalId = workspace.config.pages.retry.id;
  g.calls = [];
  const result = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'retry' });
  assert.equal(result.id, originalId);
  assert.equal(result.publicationId, 'published');
  assert.deepEqual(g.calls.map(call => call[0]), ['open', 'build', 'publish', 'close']);
  assert.deepEqual(requests, []);
});

test('page new --no-publish initializes the page, so the suggested tendril page publish can build and sign it', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  g.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'later', publish: false });
  assert.deepEqual(g.calls.map(call => call[0]), ['init'], 'initialized; neither built nor published');
  assert.equal(page.creator, 'agent');
  assert.equal(page.publicationId, undefined);
  assert.equal(page.next, 'tendril page publish later');
});

test('sync-template republishes only instances whose template or runtime changed; eject copies the source and keeps params', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  g.calls = [];
  const page = await createPageFromTemplate(workspace, { template: 'tiny', slug: 'one' });
  assert.ok(workspace.config.pages);
  await mkdir(join(root, '.tendriller', 'pages', workspace.config.pages.one.id), { recursive: true });
  await writeFile(join(root, '.tendriller', 'pages', workspace.config.pages.one.id, 'initialized.json'), '{}');
  assert.deepEqual((await syncTemplateInstances(workspace, {})).instances.map(item => item.action), ['current']);
  await writeFile(join(root, 'templates', 'tiny', 'index.html'), '<title>{{title}} v2</title>');
  assert.deepEqual((await syncTemplateInstances(workspace, { dryRun: true })).instances.map(item => item.action), ['would-sync']);
  g.calls = [];
  const synced = (await syncTemplateInstances(workspace, {})).instances[0];
  assert.equal(synced.action, 'synced');
  assert.equal((synced.reducers as Reducers).reason, 'agent_program_required');
  assert.deepEqual(g.calls.map(call => call[0]), ['build', 'publish']);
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
  g.calls = [];
  // The page is created from a template with no domain yet; the domain arrives with the template's next version
  // (creating a page reads an existing domain.mjs, and a module is cached by its URL)
  await rm(join(root, 'templates', 'tiny', 'domain.mjs'));
  await createPageFromTemplate(workspace, { template: 'tiny', slug: 'one' });
  assert.ok(workspace.config.pages);
  await mkdir(join(root, '.tendriller', 'pages', workspace.config.pages.one.id), { recursive: true });
  await writeFile(join(root, '.tendriller', 'pages', workspace.config.pages.one.id, 'initialized.json'), '{}');
  const source = 'export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };\n';
  await writeFile(join(root, 'templates', 'tiny', 'domain.mjs'), `export const imports = { 'app/pipe': ${JSON.stringify(source)} }; export const topics = { 'agent/message': { module: 'app/pipe' }, 'later/topic': { module: 'app/pipe', config:{ policy:{locked:true} } }, 'runs': { module:null } };\n`);
  const seen: { sources: Record<string, string>; topics: Record<string, unknown> }[] = [];
  let refuse = true;
  const attach = async () => ({
    session: {
      submit: async () => { throw Error('bytes and bindings travel in one log.bind call'); },
      extensions: {
        call: async (name: string, args: unknown[]) => {
          if (name === 'log.bindings') return { logId: 'l', domains: [{ domain: 'app', privacy: { content: { group: 'default' } }, topics: ['agent/message'] }], topics: { runs: { module: 'cas:sha256-' + 'a'.repeat(64), config: { grants: { pinned: true } } } }, sealed: [] };
          if (name === 'log.bind' && refuse) throw Error('upgrade denied');
          if (name === 'log.bind') { seen.push(args[0] as { sources: Record<string, string>; topics: Record<string, unknown> }); return { bound: 1, topics: {} }; }
          throw Error(`unexpected ${name}`);
        },
      },
    },
    detach: async () => {},
  });
  await assert.rejects(syncTemplateInstances(workspace, { attach: fake(attach) }), /upgrade denied/);
  assert.equal((await syncTemplateInstances(workspace, { dryRun: true })).instances[0].action, 'would-sync');
  refuse = false;
  const synced = (await syncTemplateInstances(workspace, { attach: fake(attach) })).instances[0];
  assert.equal(synced.action, 'synced');
  // A template topic the log does not have yet is bound too
  const reducers = synced.reducers as Reducers;
  assert.deepEqual({ action: reducers.action, imports: reducers.imports, topics: reducers.topics, notOnLog: reducers.notOnLog },
    { action: 'published', imports: ['app/pipe'], topics: ['agent/message', 'later/topic'], notOnLog: undefined });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].sources, { 'app/pipe': source });
  assert.deepEqual(seen[0].topics, { 'agent/message': { module: 'app/pipe' }, 'later/topic': { module: 'app/pipe', config: { policy: { locked: true } } } });
});

test('template new scaffolds a manifest-only variant or a source copy', async t => {
  const root = await workspaceFolder(t);
  const variant = await scaffoldTemplate(root, 'triage', { extendsName: 'session-review', title: 'Incident triage' });
  assert.equal(variant.extends, 'session-review');
  assert.equal(existsSync(join(root, 'templates', 'triage', 'page.ts')), false);
  assert.deepEqual((await loadTemplate(root, 'triage')).chain, ['triage', 'session-review', 'session']);
  const copy = await scaffoldTemplate(root, 'mynotes', { from: 'notes' });
  assert.equal(copy.name, 'mynotes');
  assert.equal(existsSync(join(root, 'templates', 'mynotes', 'page.ts')), true);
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
  const domain = (extra: string) => `export const definition = { id: "kept" }; export const imports = { "app/x": "export default {};" }; export const topics = { x: { module: "app/x" } };\n${extra}\n`;
  // (a module is cached by its URL, so each case is its own page)
  const cases: [string, boolean, string][] = [
    ['helpers-only', false, 'export const deriveView = () => null; export const VIEW_SOURCE = "export default {};";'],
    ['helpers-setup', true, 'export const deriveView = () => null;'],
    ['seals-only', false, 'export const seals = { frozen: ["x"] };'],
    ['seals-setup', true, 'export const seals = { frozen: ["x"] };'],
  ];
  for (const [slug, withSetup, extra] of cases) {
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
    await assert.rejects(initializeWorkspacePage(workspace, slug, { genesis: {} }), (error: Error & { code?: string; exit?: number }) => {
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
    groups: { journal: { members: ['owner'], agents: false } } }));
  await writeFile(join(dir, 'domain.mjs'), 'export const definition = { id: "grouped" }; export const imports = { "app/x": "export default {};" }; export const topics = { x: { module: "app/x" }, journal: { module: "app/x" }, "journal/drafts": { module: "app/x" } };\n');
  const kitDir = join(root, 'node_modules', '@tendriller', 'kit');
  await mkdir(join(kitDir, 'helpers'), { recursive: true });
  await writeFile(join(kitDir, 'package.json'), JSON.stringify({ name: '@tendriller/kit', type: 'module', exports: { './helpers/*': './helpers/*.mjs' } }));
  await writeFile(join(kitDir, 'helpers', 'prepare-host.mjs'), 'export async function prepareHost() { return {}; }\n');
  await writeFile(join(kitDir, 'helpers', 'page-data.mjs'), 'export async function initializePageData(ctx, opts) { return { groups: opts.groups }; }\n');
  const { groups } = (await initializeWorkspacePage(workspace, 'grouped', { genesis: {} })) as {
    groups: { declarations: unknown; bindings: unknown; imports: Record<string, unknown> };
  };
  assert.deepEqual(groups.declarations, { journal: { label: 'journal', members: ['owner'], agents: false } });
  assert.deepEqual(groups.bindings, { journal: { module: 'app/x' }, 'journal/drafts': { module: 'app/x' } });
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
  assert.ok((inherited.manifest.params.layout.default as string[]).includes('metrics'));

  const custom = await scaffoldTemplate(root, 'repo-tiny', { from: 'tiny', repoRoot: repo, title: 'Repo Tiny' });
  assert.equal(custom.scope, 'repo');
  assert.equal(existsSync(join(repo, '.tendriller', 'templates', 'repo-tiny', 'build.mjs')), true);

  // Listing with repoRoot returns repo templates first with scope: 'repo'.
  const listed = await listTemplates(root, { repoRoot: repo });
  assert.equal(listed[0].scope, 'repo');
  assert.ok(listed.some(item => item.name === 'repo-audit' && item.scope === 'repo' && item.extends === 'session-review'));

  // Creating an instance records templateRepo so pageSource resolves the repo template even from outside the repo.
  g.calls = [];
  const created = await createPageFromTemplate(workspace, { template: 'repo-tiny', slug: 'repo-one', repoRoot: repo });
  assert.equal(created.slug, 'repo-one');
  const instance = JSON.parse(await readFile(join(root, 'pages', 'repo-one', 'instance.json'), 'utf8'));
  assert.equal(instance.templateRepo, repo);
  const resolved = await pageSource(root, 'repo-one');
  assert.equal(resolved.kind, 'instance');
  assert.ok(resolved.template);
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
      schema: '{type:"object",properties:{"n/a~me":{type:"integer",enum:[1,2]}}}' },
    { helper: 'defineQuery', name: 'find', code: 'APPLICATION_SCHEMA_INVALID', field: '/queries/find/input/properties',
      schema: '{type:"object"}' },
  ];
  for (const { helper, name, code, field, schema } of cases) {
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
    await assert.rejects(createPageFromTemplate(workspace, { slug: name, template: 'tiny', session }), (error: Error & { code?: string; details: { member: string; file: string; path: string } }) => {
      assert.equal(error.code, code);
      assert.equal(error.details.member, name);
      assert.equal(error.details.file, 'domain.mjs');
      assert.equal(error.details.path, field);
      return true;
    });
    assert.equal(created.length, 1);
    const instance = JSON.parse(await readFile(join(root, 'pages', name, 'instance.json'), 'utf8'));
    assert.equal(instance.template, 'tiny');
    assert.equal(instance.session.id, session.id);
    // The failed first call persisted the instance, so page new would only
    // return this record. The diagnostic directs users to explicit init.
    const retry = await createPageFromTemplate(workspace, { slug: name, template: 'tiny', session });
    assert.equal(retry.resumed, true);
    assert.equal(created.length, 1);
  }
});

test('attachOrOpenPageSession retries across BYTES_STORE_IN_USE and logs a single progress note', async () => {
  let attachCalls = 0;
  let openCalls = 0;
  const notes: string[] = [];
  const fakeSession = { id: 'attached-session', query: async () => null };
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
  assert.ok(source.manifest);
  assert.equal(source.manifest.format, 'tendriller-page/v1');
  assert.equal((source.manifest.groups as { access: { agents: boolean } }).access.agents, false);
  assert.equal(source.output, join(dir, 'dist'));
});

test('publish-only Home can read a release without a participant and closes the temporary session', async () => {
  const page = fake<PageContext>({ page: { id: 'personal-home' } });
  const session = { releases: async () => ({ main: { treeRoot: 'verified-root', files: {} } }) };
  let closed = 0;
  const opened = await attachOrOpenPageSession(fake({}), 'home', page, {
    attachPage: async () => { throw Object.assign(Error('no participant'), { code: 'OWNER_UNREACHABLE' }); },
    openNativePage: async context => {
      assert.equal(context, page);
      return { session: fake(session), close: async () => { closed++; } };
    },
  });
  assert.equal(((await opened.session.releases?.()) as { main: { treeRoot: string } }).main.treeRoot, 'verified-root');
  await opened.detach();
  assert.equal(closed, 1);
});

test('in-log HTML interpolation escapes params, and a page\'s worker-extensions.mjs is wired into its configuration', async t => {
  const { interpolateHtml } = await import('@tendriller/core/sandbox-build');
  const { inspectPageBuildPlan } = await import('../lib/page-publish.ts');
  assert.equal(
    interpolateHtml('<title>{{title}}</title><p>{{greeting}}</p>', { greeting: 'Hi <team>' }, 'Demo'),
    '<title>Demo</title><p>Hi &lt;team&gt;</p>',
  );
  // A declarative page with worker-extensions.mjs auto-wires configuration.worker.extensions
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
      readPrivate: async (name: string) => (name === 'prepared.json' ? { applicationId: 'app-ext', publisherKey: 'a'.repeat(64) } : null),
    }),
  }), 'params');
  assert.ok(plan.params);
  assert.equal((plan.params.configuration as { worker?: { extensions?: string } }).worker?.extensions, './worker-extensions.mjs');
});

test('a commit whose tendril.json names a file outside the page is refused before anything reads it', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  await workspace.createPage('demo', {});
  await mkdir(join(root, '.tendriller', 'agent'), { recursive: true });
  await writeFile(join(root, '.tendriller', 'agent', 'credential.json'), '{"token":"secret"}');
  const outside = '../agent/credential.json';
  for (const manifest of [
    { copy: [outside] }, { entry: outside }, { html: outside }, { modules: [outside] }, { worker: outside },
    { publication: { encryptedAssets: [outside] } }, { publication: { encryptedBlobs: { x: outside } } }, { copy: ['/etc/hostname'] },
  ]) {
    const files = new Map(Object.entries({
      'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'demo', ...manifest }), 'page.mjs': '',
    }).map(([name, text]) => [name, { mode: '100644', bytes: Buffer.from(text) }]));
    const repo = fake<SourceRepo>({ summary: async () => ({ defaultBranch: 'main' }), readAllFiles: async () => ({ commit: { sha: 'a'.repeat(40) }, files }) });
    await assert.rejects(publishFromCommit(workspace, 'demo', { repo, session: fake({}) }), { code: 'page_path_outside' }, JSON.stringify(manifest));
  }
});

test('sync-template applies a changed topic config, keeps one the template does not declare, and says so', async t => {
  const root = await workspaceFolder(t);
  const { workspace } = stubWorkspace(root);
  g.calls = [];
  await rm(join(root, 'templates', 'tiny', 'domain.mjs')); // as above: a module is cached by its URL
  await createPageFromTemplate(workspace, { template: 'tiny', slug: 'one' });
  const id = workspace.config.pages!.one.id;
  await mkdir(join(root, '.tendriller', 'pages', id), { recursive: true });
  await writeFile(join(root, '.tendriller', 'pages', id, 'initialized.json'), '{}');
  const module = 'cas:sha256-' + 'a'.repeat(64);
  await writeFile(join(root, 'templates', 'tiny', 'domain.mjs'), `export const topics = {
    changed: { module: '${module}', config: { max: 2 } }, same: { module: '${module}', config: { a: 1, b: 2 } }, kept: { module: '${module}' } };\n`);
  const seen: { topics: Record<string, unknown> }[] = [];
  const attach = async () => ({
    session: { extensions: { call: async (name: string, args: unknown[]) => {
      if (name === 'log.bindings') return { topics: { changed: { module, config: { max: 1 } }, same: { module, config: { b: 2, a: 1 } }, kept: { module, config: { by: 'owner' } } } };
      if (name === 'log.bind') { seen.push(args[0] as { topics: Record<string, unknown> }); return { bound: 1, topics: {} }; }
      throw Error(`unexpected ${name}`);
    } } },
    detach: async () => {},
  });
  const synced = (await syncTemplateInstances(workspace, { attach: fake(attach) })).instances[0];
  assert.deepEqual(synced.reducers, { action: 'published', imports: [], topics: ['changed'], bound: 1, configs: ['changed'], keptConfigs: ['kept'] });
  assert.deepEqual(seen.map(call => call.topics), [{ changed: { module, config: { max: 2 } } }]);
});
