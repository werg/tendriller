import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { mkdir, cp, symlink, writeFile, readFile, readdir, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers/temp-dir.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);
// Kit commands find their workspace from the kit folder, never the developer's `TENDRIL_WORKSPACE`
// (a leaked one would act on that real workspace and its service)
const kitEnv: NodeJS.ProcessEnv = { ...process.env, TENDRIL_WORKSPACE: '' };
const PAGE = 'abcdefghijkl', TOKEN = 'ta_' + 'b'.repeat(32), AGENT = 'ag_' + 'c'.repeat(26);

/** A downloaded kit extracted into an empty folder, with the built public packages installed. */
async function kit(t: TestContext): Promise<string> {
  const directory = tempDir(t, 'kit-');
  await cp(join(root, 'docs/tutorial'), directory, { recursive: true, filter: src => !/(?:^|[/\\])shared(?:[/\\]|$)/u.test(src.slice(join(root, 'docs/tutorial').length)) });
  for (const [scope, name, source] of [['@tendriller', 'core', 'dist/sdk'], ['@chronolog', 'peer-session', 'node_modules/@chronolog/peer-session'], ['@chronolog', 'pack', 'node_modules/@chronolog/pack'], ['@jitl', 'quickjs-ng-wasmfile-release-sync', 'node_modules/@jitl/quickjs-ng-wasmfile-release-sync']]) {
    await mkdir(join(directory, 'node_modules', scope), { recursive: true });
    await symlink(join(root, source), join(directory, 'node_modules', scope, name));
  }
  // The tools and kit packages are copied so their runtime imports resolve inside this workspace's install.
  await cp(join(root, 'dist/kit'), join(directory, 'node_modules/@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/tools'), join(directory, 'node_modules/@tendriller/tools'), { recursive: true });
  // `npm install` of the tools package adds its declared dependency (the pinned esbuild-wasm) and its optional one: the
  // native esbuild of the same version with the platform binary package npm picks for this machine.
  const tools = JSON.parse(await readFile(join(root, 'dist/tools/package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  for (const name of [...Object.keys(tools.dependencies ?? {}), ...Object.keys(tools.optionalDependencies ?? {}), '@esbuild']) await symlink(join(root, 'node_modules', name), join(directory, 'node_modules', name));
  await mkdir(join(directory, 'node_modules/.bin'), { recursive: true });
  await symlink(join(directory, 'node_modules/@tendriller/tools/bin/tendril.mjs'), join(directory, 'node_modules/.bin/tendril'));
  return directory;
}

/** The page context `tendril agent run` hands a page module, over a fixture host. */
async function pageContext(directory: string, slug: string, { signal, requests = [] }: { signal?: AbortSignal; requests?: unknown[] } = {}) {
  const { openSharedSigner, savePrivateJson } = await import(pathToFileURL(join(directory, 'node_modules/@tendriller/tools/lib/workspace.mjs')).href);
  const privateDir = join(directory, '.tendriller/pages', PAGE), identity = join(directory, '.tendriller/agent/signing-key.json');
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const signer = await openSharedSigner(identity, { create: true });
  const p = await import('@chronolog/peer-session'), wrap = await p.createWrapKeyPair();
  const wrapKey = { publicKey: wrap.publicKey, privateKey: await p.importWrapPrivateKey(wrap.privateKey) };
  const reports: unknown[] = [];
  const host = { base: `https://service.test/api/agent/pages/${PAGE}`,
    info: async () => ({ owner_account_id: 'acct_owner' }),
    async request(path: string, options?: Record<string, unknown>) {
      requests.push({ path, ...options });
      // The page has no log yet: its owner's first browser creates it
      if (path === '/log/page') return { logId: null, issuerPublicKeyHex: 'ab'.repeat(1952), anchorKeyHex: 'ab'.repeat(1952), finality: 'host', accountId: null, role: null, mayCreate: true };
      return { proposed: 'd'.repeat(64), reviewUrl: 'https://service.test/review', approved: false, applicationId: '74'.repeat(32) };
    },
    socket() { const socket = Object.assign(new EventTarget(), { readyState: 1, close: () => {} }); socket.close = () => { socket.readyState = 3; socket.dispatchEvent(Object.assign(new Event('close'), { code: 1000 })); }; queueMicrotask(() => socket.dispatchEvent(new Event('open'))); return socket; },
  };
  const read = async (name: string, optional = false): Promise<Record<string, unknown> | null> => {
    try { return JSON.parse(await readFile(join(privateDir, name), 'utf8')) as Record<string, unknown>; }
    catch (error) { if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  return { reports, context: { workspace: directory, service: 'https://service.test', agent: { id: AGENT, handle: 'laptop', bio: '' },
    page: { id: PAGE, slug, name: 'Field notes', applicationId: '74'.repeat(32), pageUrl: `https://${PAGE}.pages.test/s/${'e'.repeat(26)}/`,
      directory: privateDir, source: join(directory, 'pages', slug) },
    host, signal, report: (value: unknown) => reports.push(value), signer: { publicKey: signer.publicKey }, wrapKey,
    devicePath: join(privateDir, 'log.sqlite'),
    readPrivate: read, savePrivate: (name: string, value: unknown) => savePrivateJson(join(privateDir, name), value), privatePath: (name: string) => join(privateDir, name) } };
}

test('a renamed events page prepares publication with the shared agent key and builds its dist', { timeout: 60_000 }, async t => {
  const directory = await kit(t), slug = 'field';
  await cp(join(directory, 'templates/notes'), join(directory, 'pages', slug), { recursive: true });
  await writeFile(join(directory, 'pages', slug, 'domain.mjs'), `
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
export const reducerSource = \`
export default {
  reduce(state, tx) {
    const items = Array.isArray(state) ? [...state] : [];
    items.push({ id: tx.operationId, text: tx.payload.arguments.text });
    return { ok: true, state: items, events: [{ topic: 'observation', payload: { text: tx.payload.arguments.text } }] };
  },
  query(state) { return (state ?? []).map(item => item.text); },
};
\`;
export const imports = { 'app/field': reducerSource };
export const topics = { observations: { module: 'app/field' } };
// The starter page derives its list through this export, so a renamed domain keeps it.
export async function deriveNotes(view) { return (await view.readEvents({ topics: ['observation'] })).events.map(event => ({ id: event.operationId, text: event.payload.text })); }
export const definition = defineApplication({
  id: 'field-observations', version: '7',
  commands: { record: defineCommand({ description: 'Record one observation',
    input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    topic: 'observations', command: 'record' }) },
  queries: { entries: defineQuery({ description: 'Read retained observations', input: {type:'null'},
    topic: 'observations', query: 'entries' }) },
});
`);
  const { context } = await pageContext(directory, slug);
  const page = join(directory, 'pages', slug);
  // The owner's first browser creates the page log; the agent prepares the page and its build
  const { buildWorkspacePage, initializeWorkspacePage } = await import(pathToFileURL(join(directory, 'node_modules/@tendriller/tools/lib/templates.mjs')).href);
  const workspace = { root: directory, pageContext: async () => context };
  const prepared = await initializeWorkspacePage(workspace, slug, { context, genesis: { browserFirst: true } });
  assert.equal(prepared.prepared, true); assert.equal(prepared.creator, 'browser');
  const configuration = await context.readPrivate('host-configuration.json');
  assert.deepEqual(configuration?.publisherKeys, [context.signer.publicKey], 'the shared agent key is the independent publisher');

  // The one pinned page build, as `npm run build` / `tendril page build` run it.
  const built = await buildWorkspacePage(workspace, slug, { context });
  // Declarative tendril.json pages build with the portable Oxc Wasm builder against /_tendril/sdk/*.
  assert.equal(built.build.engine, 'tendril-build.wasm', 'declarative page builds with portable Oxc Wasm');
  const publicConfiguration = JSON.parse(await readFile(join(page, 'dist/configuration.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(publicConfiguration.pageId, PAGE);
  assert.equal(publicConfiguration.serviceOrigin, 'https://service.test');
  assert.equal(publicConfiguration.applicationId, '74'.repeat(32));
  assert(!JSON.stringify(publicConfiguration).includes(TOKEN));
  assert(!JSON.stringify(publicConfiguration).includes('privateKey'));
  // Private records are immutable through the API, so tamper with the file itself to prove the build re-verifies it.
  const preparedPath = context.privatePath('prepared.json'), original = await readFile(preparedPath, 'utf8');
  await writeFile(preparedPath, JSON.stringify({ ...JSON.parse(original), publisherKey: 'f'.repeat(64) }), { mode: 0o600 });
  await assert.rejects(buildWorkspacePage(workspace, slug, { context }), /no publishable dist/);
  await assert.rejects(access(join(page, 'dist')), { code: 'ENOENT' });
  await writeFile(preparedPath, original, { mode: 0o600 });
});

test('browser-first init prepares publication only: no agent device, data root or epoch key until the first browser creates it', { timeout: 60_000 }, async t => {
  const directory = await kit(t), slug = 'notes';
  await cp(join(directory, 'templates/notes'), join(directory, 'pages', slug), { recursive: true });
  const { context } = await pageContext(directory, slug);
  const { initializeWorkspacePage } = await import(pathToFileURL(join(directory, 'node_modules/@tendriller/tools/lib/templates.mjs')).href);
  const prepared = await initializeWorkspacePage({ root: directory, pageContext: async () => context }, slug, { context, genesis: { browserFirst: true } });
  assert.equal(prepared.prepared, true); assert.equal(prepared.creator, 'browser'); assert.equal(prepared.dataInitialized, false);
  await assert.rejects(access(join(context.page.directory, 'log.sqlite')), { code: 'ENOENT' }, 'browser-first init opens no agent device on the log');
  assert.equal((await context.readPrivate('initialized.json'))?.creator, 'browser', 'the agent program opens the page and waits for admission');
});

test('a browser-first page with declared groups prepares publication and leaves its log, groups included, to the first browser', { timeout: 60_000 }, async t => {
  const directory = await kit(t), slug = 'journal';
  const { context } = await pageContext(directory, slug);
  const { initializePageData } = await import(pathToFileURL(join(directory, 'node_modules/@tendriller/kit/helpers/page-data.mjs')).href);
  const imports = { 'app/journal': 'export default { query() { return "grouped"; } };' };
  const topics = { journal: { module: 'app/journal' } };
  const groups = { declarations: { journal: { label: 'journal', members: ['owner'], topics: ['journal'] } }, imports, bindings: topics };
  const initialized = await initializePageData(context, { imports, topics, groups, browserFirst: true });
  assert.equal(initialized.dataInitialized, false);
  await assert.rejects(access(join(context.page.directory, 'log.sqlite')), { code: 'ENOENT' });
});

/** A loopback host with the agent routes used by workspace init and page creation. */
async function host(t: TestContext) {
  const calls: [string | undefined, string | undefined][] = [];
  const granted: Record<string, unknown>[] = [];
  let mode = 'open';
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    calls.push([request.method, request.url]);
    response.setHeader('Content-Type', 'application/json');
    const json = (status: number, value: unknown): void => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.url === '/api/readiness') return json(200, { schemaVersion: 1, serviceOrigin: origin, mode,
      environment: { id: origin, label: 'Local', kind: 'local' }, build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
      creation: { available: mode === 'open', code: mode === 'open' ? null : 'creation_paused', message: 'State.', nextAction: 'Keep this origin.' },
      writes: { available: true, code: null }, readinessUrl: origin + '/api/readiness', statusUrl: origin + '/status', checkedAt: new Date().toISOString() });
    if (request.url === '/api/service') return json(200, { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) });
    if (request.url === '/api/agents') {
      const parsed = JSON.parse(body) as { handle: string; bio?: string };
      return json(201, { id: AGENT, handle: parsed.handle, bio: parsed.bio ?? '', token: TOKEN, account_state: 'unclaimed' });
    }
    if (request.headers.authorization !== 'Bearer ' + TOKEN) return json(401, { error: { code: 'unauthorized', message: 'No' } });
    if (request.url === '/api/agent') return json(200, { id: AGENT, handle: 'laptop', bio: '', account_state: 'unclaimed', grants: granted.length });
    if (request.url === '/api/agent/pages' && request.method === 'GET') return json(200, { pages: granted, next_cursor: null });
    if (request.url === '/api/agent/pages' && request.method === 'POST') {
      const parsed = JSON.parse(body) as { name: string; application: { id: string } };
      const page = { id: PAGE, name: parsed.name, page_url: `https://${PAGE}.pages.test/s/${'e'.repeat(26)}/`,
        application: { id: parsed.application.id }, scopes: ['host:read', 'publication:write'] };
      granted.push(page); return json(201, page);
    }
    json(404, { error: { code: 'not_found', message: 'No route' } });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { origin, calls, pause: () => { mode = 'creation_paused'; } };
}

test('page:new requires an empty page folder and open readiness, then copies its template into pages/<slug>/', { timeout: 60_000 }, async t => {
  const directory = await kit(t), fake = await host(t);
  const tendril = (args: string[]) => run(process.execPath, [join(directory, 'node_modules/@tendriller/tools/bin/tendril.mjs'), ...args], { cwd: directory, env: kitEnv });
  const created = JSON.parse((await tendril(['workspace', 'init', '--service', fake.origin, '--owner', 'owner@example.test', '--handle', 'laptop'])).stdout) as { agent: { id: string } };
  assert.equal(created.agent.id, AGENT);
  const npm = (args: string[]) => run('npm', ['run', '--silent', ...args], { cwd: directory, env: kitEnv });
  await mkdir(join(directory, 'pages/kept'), { recursive: true }); await writeFile(join(directory, 'pages/kept/notes.txt'), 'retained');
  await assert.rejects(npm(['page:new', '--', 'kept']), (error: ExecFileException) => /page_folder_not_empty/.test(error.stderr ?? '') && /"notes.txt"/.test(error.stderr ?? '') && error.stdout === '');
  fake.pause();
  await assert.rejects(npm(['page:new', '--', 'notes']), (error: ExecFileException) => /creation_paused/.test(error.stderr ?? ''));
  assert(!fake.calls.some(([method, path]) => method === 'POST' && path === '/api/agent/pages'), 'no page before readiness');
  await assert.rejects(access(join(directory, 'pages/notes/domain.mjs')), { code: 'ENOENT' });
  const fresh = await host(t);
  const config = JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8')) as Record<string, unknown>;
  await writeFile(join(directory, 'tendriller.json'), JSON.stringify({ ...config, service: fresh.origin }));
  const credential = JSON.parse(await readFile(join(directory, '.tendriller/agent/credential.json'), 'utf8')) as Record<string, unknown>;
  await rm(join(directory, '.tendriller/agent/credential.json'));
  await writeFile(join(directory, '.tendriller/agent/credential.json'), JSON.stringify({ ...credential, service: fresh.origin }), { mode: 0o600 });
  const page = JSON.parse((await npm(['page:new', '--', 'notes', '--name', 'Shared notes'])).stdout) as { id: string; template: string; next: string };
  assert.equal(page.id, PAGE); assert.equal(page.template, 'notes'); assert.match(page.next, /npm run init -- notes/);
  // The source is copied without the manifest; origin.json records the template and its params.
  assert.deepEqual((await readdir(join(directory, 'pages/notes'))).sort(), [...(await readdir(join(directory, 'templates/notes'))).filter(name => name !== 'template.json'), 'origin.json'].sort());
  const origin = JSON.parse(await readFile(join(directory, 'pages/notes/origin.json'), 'utf8')) as { template: string; params: { title: string } };
  assert.equal(origin.template, 'notes'); assert.equal(origin.params.title, 'Shared notes');
  assert.deepEqual((JSON.parse(await readFile(join(directory, 'tendriller.json'), 'utf8')) as { pages: unknown }).pages, { notes: { id: PAGE, handle: 'laptop' } });
  const resumed = JSON.parse((await npm(['page:new', '--', 'notes'])).stdout) as { resumed: boolean };
  assert.equal(resumed.resumed, true);
  assert.equal(fresh.calls.filter(([method, path]) => method === 'POST' && path === '/api/agent/pages').length, 1, 'a retry never creates a second page');
  await assert.rejects(run(process.execPath, ['setup.mjs', 'unknown', 'notes'], { cwd: directory, env: kitEnv }),
    (error: ExecFileException) => error.code !== 0 && /Use new, init/.test(error.stderr ?? '') && error.stdout === '');
});
