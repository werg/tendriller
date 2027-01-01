import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { packTarGz } from '@tendriller/core/archive';
import type { SourceRepo } from '@tendriller/core/source';
import {
  describeTemplateSources,
  detectLocalTemplateEdits,
  downloadHttpTemplate,
  listSourceLibraryTemplates,
  listTrackedInstalledTemplates,
  publishTemplateToSourceLibrary,
  readSourceLibraryTemplate,
  searchTemplates,
  TEMPLATE_CATALOG_FORMAT,
  TEMPLATE_SOURCE_LOCK_FILE,
  writeInstalledTemplate,
} from '../lib/template-library.ts';
import type { WorkspaceHomes } from '../lib/home.ts';
import type { Workspace } from '../lib/workspace.ts';
import { loadTemplate } from '../lib/template-registry.ts';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

const sha256 = (bytes: Uint8Array | Buffer) => createHash('sha256').update(bytes).digest('hex');

function sampleTemplateFiles(name = 'decision-log', version = '1.0.0', extraText = 'v1'): Record<string, string> {
  return {
    'template.json': JSON.stringify({
      format: 'tendriller-template/v1',
      name,
      version,
      title: 'Decision Log',
      description: 'Team ADR tracker.',
      tags: ['team', 'adr'],
    }, null, 2) + '\n',
    'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name, title: 'Decision Log' }) + '\n',
    'domain.mjs': `export const imports = {}; export const topics = {}; // ${extraText}\n`,
    'index.html': `<!doctype html><title>${extraText}</title>\n`,
  };
}

/** A partial fake: an in-memory tree and its commits. */
function makeFakeSourceRepo(): SourceRepo {
  const store = new Map<string, Uint8Array>();
  let rev = 0;
  return fake<SourceRepo>({
    async tree() {
      const files = [...store.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([path, bytes]) => ({ path, mode: '100644', sha: sha256(bytes).slice(0, 40), bytes: bytes.byteLength }));
      return { commitSha: `${String(rev).padStart(40, 'a')}`, files };
    },
    async read(_ref: string | null | undefined, path: string) {
      const bytes = store.get(path);
      if (!bytes) throw new Error(`missing ${path}`);
      return { path, bytes };
    },
    async commit({ patch }: { patch?: Readonly<Record<string, string | Uint8Array | null | undefined>> }) {
      rev += 1;
      for (const [path, value] of Object.entries(patch ?? {})) {
        if (value === null || value === undefined) store.delete(path);
        else store.set(path, typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value));
      }
      return { commitSha: `${String(rev).padStart(40, 'a')}`, outcome: 'committed' };
    },
  });
}

test('HTTP template catalog downloads, verifies SHA-256, installs with lockfile, and protects local edits', async t => {
  const ws = tempDir(t, 'tpl-lib-http-');

  const v1Files = sampleTemplateFiles('decision-log', '1.0.0', 'v1');
  const v1Archive = Buffer.from(packTarGz(Object.entries(v1Files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))));
  const v2Files = sampleTemplateFiles('decision-log', '1.1.0', 'v2');
  const v2Archive = Buffer.from(packTarGz(Object.entries(v2Files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))));
  let activeVersion = '1.0.0';
  let corruptArchive = false;

  const server = createServer((req, res) => {
    if (req.url === '/templates/index.json') {
      const archive = activeVersion === '1.0.0' ? v1Archive : v2Archive;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        format: TEMPLATE_CATALOG_FORMAT,
        templates: [{
          name: 'decision-log',
          version: activeVersion,
          title: 'Decision Log',
          description: 'Team ADR tracker.',
          tags: ['team', 'adr'],
          archive: 'decision-log.tgz',
          sha256: sha256(archive),
          size: archive.byteLength,
        }],
      }));
      return;
    }
    if (req.url === '/templates/decision-log.tgz') {
      const archive = activeVersion === '1.0.0' ? v1Archive : v2Archive;
      res.setHeader('Content-Type', 'application/gzip');
      res.end(corruptArchive ? Buffer.concat([archive, Buffer.from([0])]) : archive);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const catalogUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/templates/index.json`;

  // Tampered bytes fail closed on SHA-256 mismatch.
  corruptArchive = true;
  await assert.rejects(downloadHttpTemplate(catalogUrl, 'decision-log'), { code: 'template_hash_mismatch' });
  corruptArchive = false;

  // Clean install writes files + .template-source.json lockfile.
  const dl1 = await downloadHttpTemplate(catalogUrl, 'decision-log');
  const installed = await writeInstalledTemplate(ws, 'decision-log', dl1.files, {
    source: 'global',
    sourceUrl: catalogUrl,
    version: dl1.manifest.version,
    archiveSha256: dl1.archiveSha256,
  });
  assert.equal(installed.version, '1.0.0');
  assert.equal(installed.scope, 'workspace');
  assert.ok(existsSync(join(ws, 'templates', 'decision-log', TEMPLATE_SOURCE_LOCK_FILE)));
  const loaded = await loadTemplate(ws, 'decision-log');
  assert.equal(loaded.scope, 'workspace');
  assert.equal(loaded.version, '1.0.0');

  // Unmodified install updates cleanly to v1.1.0.
  activeVersion = '1.1.0';
  const dl2 = await downloadHttpTemplate(catalogUrl, 'decision-log');
  const updated = await writeInstalledTemplate(ws, 'decision-log', dl2.files, {
    source: 'global',
    sourceUrl: catalogUrl,
    version: dl2.manifest.version,
    archiveSha256: dl2.archiveSha256,
  });
  assert.equal(updated.version, '1.1.0');
  assert.match(await readFile(join(ws, 'templates/decision-log/domain.mjs'), 'utf8'), /v2/);

  // Local edit is detected and blocks overwrite unless --force is passed.
  await writeFile(join(ws, 'templates/decision-log/index.html'), '<!doctype html><title>local edit</title>\n');
  const edits = await detectLocalTemplateEdits(join(ws, 'templates/decision-log'));
  assert.deepEqual(edits.modified, ['index.html']);
  await assert.rejects(
    writeInstalledTemplate(ws, 'decision-log', dl2.files, { source: 'global', sourceUrl: catalogUrl, version: '1.1.0' }),
    { code: 'template_locally_modified' },
  );
  await writeInstalledTemplate(ws, 'decision-log', dl2.files, { source: 'global', sourceUrl: catalogUrl, version: '1.1.0' }, { force: true });
  assert.match(await readFile(join(ws, 'templates/decision-log/index.html'), 'utf8'), /v2/);

  const tracked = await listTrackedInstalledTemplates(ws);
  assert.equal(tracked.length, 1);
  assert.equal(tracked[0].name, 'decision-log');
});

test('Tendril source library publishes, lists, searches, and installs E2EE templates across workspaces', async t => {
  const wsA = ownedTempDir('tpl-lib-a-');
  const wsB = ownedTempDir('tpl-lib-b-');
  t.after(() => Promise.all([rm(wsA, { recursive: true, force: true }), rm(wsB, { recursive: true, force: true })]));

  // Seed a local template in workspace A.
  const files = new Map(Object.entries(sampleTemplateFiles('team-ops', '2.0.0', 'ops-v2')).map(([k, v]) => [k, new TextEncoder().encode(v)]));
  await writeInstalledTemplate(wsA, 'team-ops', files, { source: 'local', version: '2.0.0' });

  // Publish into a Tendril page's chronolog/source library.
  const repo = makeFakeSourceRepo();
  const published = await publishTemplateToSourceLibrary(repo, wsA, 'team-ops');
  assert.equal(published.name, 'team-ops');
  assert.equal(published.version, '2.0.0');
  assert.equal(published.files, 4);

  // List & search from workspace B using the account/org library handle.
  const listed = await listSourceLibraryTemplates(repo);
  assert.deepEqual(listed.templates.map(item => [item.name, item.version]), [['team-ops', '2.0.0']]);

  const homeInfo = fake<WorkspaceHomes>({ account: { id: 'home00000001', slug: 'my-home', url: 'https://my-home.tendriller.site/' }, orgs: [] });
  const searched = await searchTemplates({
    workspaceRoot: wsB,
    from: 'account',
    query: 'adr',
    homeInfo,
    openSourceLibrary: (_target, fn) => fn(repo, { id: 'home00000001' }),
  });
  assert.equal(searched.templates.length, 1);
  assert.equal(searched.templates[0].source, 'account');

  const fetched = await readSourceLibraryTemplate(repo, 'team-ops');
  assert.ok(homeInfo.account);
  const installedB = await writeInstalledTemplate(wsB, 'team-ops', fetched.files, {
    source: 'account',
    pageId: homeInfo.account.id,
    commitSha: fetched.commitSha,
    version: fetched.manifest.version,
  });
  assert.equal(installedB.name, 'team-ops');
  assert.equal((await loadTemplate(wsB, 'team-ops')).version, '2.0.0');

  const sources = await describeTemplateSources(wsB, { homeInfo });
  assert.ok(sources.sources.some(s => s.id === 'account' && s.pageId === 'home00000001'));
  assert.ok(sources.sources.some(s => s.id === 'global'));
});

test('an interrupted replacement leaves the previous template discoverable and updatable', async t => {
  const ws = tempDir(t, 'template-recovery-');
  const files = new Map(Object.entries(sampleTemplateFiles('decision-log', '1.0.0', 'v1')).map(([path, value]) => [path, Buffer.from(value)]));
  const origin = { version: '1.0.0', source: 'global' };
  await writeInstalledTemplate(ws, 'decision-log', files, origin);
  const target = join(ws, 'templates', 'decision-log');
  await rename(target, join(ws, 'templates', '.install', 'decision-log', 'previous'));
  assert.equal((await loadTemplate(ws, 'decision-log')).version, origin.version);
  assert.deepEqual((await listTrackedInstalledTemplates(ws)).map(item => item.name), ['decision-log']);
  await writeInstalledTemplate(ws, 'decision-log', files, origin);
  assert.ok(existsSync(join(target, 'template.json')));
});

test('source library follows cursors and reads each file at the listed commit', async () => {
  const contents = sampleTemplateFiles('decision-log', '1.0.0', 'v1');
  const files = Object.keys(contents).map(path => ({ path: 'templates/decision-log/' + path }));
  const repo = fake<SourceRepo>({
    async tree(ref?: string, { cursor }: { cursor?: string | null } = {}) {
      assert.equal(ref, cursor ? 'snapshot' : 'main');
      return { commitSha: 'snapshot', files: cursor ? files.slice(1) : files.slice(0, 1), cursor: cursor ? null : files[0].path };
    },
    async read(ref: string | null | undefined, path: string) {
      assert.equal(ref, 'snapshot');
      return { bytes: Buffer.from(contents[path.slice('templates/decision-log/'.length)]) };
    },
  });
  const result = await readSourceLibraryTemplate(repo, 'decision-log', { ref: 'main' });
  assert.equal(result.files.size, files.length);
});

test('template update stays on its enrolled source page when the account Home changes', async t => {
  const { templateLibraryCommand } = await import('../lib/home.ts');
  const root = tempDir(t, 'template-origin-');
  const files = sampleTemplateFiles();
  const repo = makeFakeSourceRepo();
  const patch = Object.fromEntries(Object.entries(files).map(([path, value]) => ['templates/decision-log/' + path, value]));
  await repo.commit({ patch });
  let home = 'first-page';
  const workspace = fake<Workspace>({ root, config: {}, client: async () => ({ home: { get: async () => ({ home: { account: { id: home } } }) } }) });
  const attached: string[] = [];
  const openSourceLibrary = async <T>(target: { id?: string; slug?: string }, fn: (r: SourceRepo, info: { id: string }) => Promise<T>): Promise<T> => { const id = target.id ?? ''; attached.push(id); return fn(repo, { id }); };
  const run = (action: string) => templateLibraryCommand(workspace, action, [action, 'decision-log'], { from: 'account' }, { openSourceLibrary });
  await run('install');
  home = 'replacement-page';
  await run('update');
  assert.deepEqual(attached, ['first-page', 'first-page']);
});

test('Home setup sends the owner to the service without publishing a template or setting a pointer', async () => {
  const { homeCommand } = await import('../lib/home.ts');
  const { createPageFromTemplate } = await import('../lib/page-publish.ts');
  const workspace = fake<Workspace>({ config: { service: 'https://service.example/' }, client: () => assert.fail('unexpected agent request') });
  for (const flags of [{ handle: 'home-keeper' }, { org: 'studio' }]) {
    const result = (await homeCommand(workspace, ['init'], flags)) as { setupUrl?: string; scope?: string; id?: string };
    assert.equal(result.setupUrl, 'https://service.example/home');
    assert.equal(result.scope, flags.org ? 'org:studio' : 'account');
    assert.equal(result.id, undefined);
  }
  await assert.rejects(createPageFromTemplate(workspace, { template: 'home', slug: 'home' }), { code: 'home_setup_required' });
});
