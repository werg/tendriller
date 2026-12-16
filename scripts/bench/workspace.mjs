// Benchmark world: packed host + downloaded first-app workspace with published
// notes pages, following the non-kit path of scripts/test-first-app.mjs
// (explicit --session-archive): the starter is downloaded
// from the isolated host itself, the public archives from dist/ are installed,
// one workspace agent is registered, and every page is created, prepared
// browser-first and published before any browser opens it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { FIXTURE_OWNER, startPackedHost, writeLocalNetworkPreload } from '../first-app-fixture.mjs';
import { benchConfigRoot, benchProxyWorker } from './host.mjs';
import { listOfficialTemplates, officialTemplateCreateArgs, readOfficialPageMetadata, syncWorkspaceTemplate } from '../publish-official-templates.mjs';

const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));

/** The Chronolog archives that match the repository's installed (engine-bundled) packages. */
export async function selectChronologArchives(root) {
  const archives = {};
  for (const [role, name] of [['session', 'peer-session'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    const candidates = [join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}.tgz`),
      join(root, 'dist', `chronolog-${name}-${proof.source}.tgz`)];
    for (const path of candidates) if (await stat(path).then(() => true, () => false)) { archives[role] = path; break; }
    if (!archives[role]) throw Error(`No archive for installed @chronolog/${name} ${proof.source} (looked in ${candidates.join(', ')})`);
  }
  return archives;
}

/** Engine identity and build time of the dist/ artifacts this run measures. */
export async function buildIdentity(root) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const engineArchive = join(root, 'dist', `tendriller-engine-${version}.tgz`);
  const worker = join(root, 'dist/engine/worker.mjs');
  const proof = await jsonFile(join(root, 'dist/engine/provenance.json')).catch(() => null);
  return { version, engineArchive, engineSha256: sha256(await readFile(engineArchive)),
    workerBuiltAt: (await stat(worker)).mtime.toISOString(), engineArchiveBuiltAt: (await stat(engineArchive)).mtime.toISOString(),
    source: proof?.source ?? null, dirty: proof?.dirty ?? null };
}

export async function prepareWorld({ root, directory, port, pages, log = console.log, rateLimit, frames = false, trackSockets = false, pageSettlement, aroundPage = (_slug, _service, work) => work(), fillImages = pages.some(page => page?.template === 'desktop'), tracePreload = null, cacheDesktopImages = false, combinedDesktopSetup = false }) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const chronolog = await selectChronologArchives(root);
  const app = join(directory, 'application'), engine = join(directory, 'engine');
  await mkdir(app, { recursive: true }); await mkdir(engine, { recursive: true });
  const run = async (command, args, options = {}) =>
    (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, ...options })).stdout;

  // Snapshot the engine now: later rebuilds by other processes do not change this run.
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  log('bench: start isolated packed host');
  const host = await startPackedHost({ root: await benchConfigRoot({ root, directory, rateLimit }), engine, directory, port,
    proxyScript: benchProxyWorker({ frames, trackSockets }), ...(pageSettlement ? { pageSettlement } : {}) });
  try {
    const SERVICE = host.service;
    const readiness = await (await fetch(SERVICE + '/api/readiness')).json();
    if (readiness.creation?.available !== true) throw Error('Isolated host does not allow creation: ' + JSON.stringify(readiness).slice(0, 300));
    // Measure established page access, after the synthetic owner has explicitly
    // chosen its access model. Account onboarding is a separate user flow.
    const choice = await fetch(SERVICE + '/dashboard/access', {
      method: 'POST', redirect: 'manual',
      headers: {Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}`, Origin: SERVICE, 'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({choice:'separate', next:'/dashboard/pages'}),
    });
    if (choice.status !== 303 && choice.status !== 302) throw Error(`Benchmark access setup failed: HTTP ${choice.status}`);
    await choice.body?.cancel();

    // Public cache restore is independent of installing the starter.
    const restoring = cacheDesktopImages && fillImages ? (async () => {
      const {imageCache} = await import('./desktop-image-cache.mjs');
      const cache = await imageCache(host,root);
      log('bench: restored ' + await cache.restore() + ' public image roots');
      return cache;
    })().catch(error => log('bench: local image cache unavailable: ' + error.message)) : null;
    log('bench: download starter workspace and install public archives');
    const source = await fetch(`${SERVICE}/downloads/tendriller-first-app.tgz`);
    if (source.status !== 200) throw Error(`Starter download failed: HTTP ${source.status}`);
    const starter = join(directory, 'first-app.tgz');
    await writeFile(starter, new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', starter, '-C', app]);
    const npmCache = process.env.BENCH_NPM_CACHE;
    const cacheArgs = npmCache ? ['--cache', npmCache] : [];
    const pack = async name => {
      const path = dirname(require.resolve(`${name}/package.json`));
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', ...cacheArgs, '--pack-destination', directory, path]));
      return join(directory, result[0].filename);
    };
    const esbuild = [await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)];
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', ...cacheArgs,
      archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session, ...esbuild]);

    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    // `tracePreload` (scripts/bench/trace-preload.mjs) traces a CLI process whose environment names a trace file
    const node = args => run(process.execPath, ['--import', preload, ...(tracePreload ? ['--import', tracePreload] : []), ...args]);
    const tendril = async args => JSON.parse(await node([cli, ...args]));

    // As a deploy does (scripts/fill-shared-images.mjs): the host gets the release's OS images
    // once, from this checkout, before any page; the workspace, like a user's, has no image package
    let fill = null;
    if (fillImages) {
      log('bench: fill the host\'s shared OS images');
      const started = Date.now();
      const cache = await restoring;
      const output = (await execute(process.execPath, ['--import', preload, join(root, 'scripts/fill-shared-images.mjs'), SERVICE],
        { cwd: root, timeout: 1_800_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
      fill = { ms: Date.now() - started, output: output.trim().split('\n').slice(-4) };
      if (cache) await cache.save().catch(error => log('bench: could not cache images: ' + error.message));
      log(`bench: filled in ${fill.ms} ms: ${fill.output.at(-1) ?? ''}`);
    }

    // One workspace per account: account 0 is the operator's (`owner@example.test`), each other its
    // own owner and agent in a workspace of its own (the same installed packages), so a page of one
    // takes nothing from another account's private pages unsent (server/src/shared-files.ts)
    const workspaces = new Map();
    const workspaceFor = async account => {
      if (workspaces.has(account)) return workspaces.get(account);
      const dir = account === 0 ? app : join(directory, `application-${account}`);
      if (account !== 0) {
        await mkdir(dir, { recursive: true });
        await run('tar', ['-xzf', starter, '-C', dir]);
        await symlink(join(app, 'node_modules'), join(dir, 'node_modules'));
      }
      // The kit finds its workspace from where it is installed unless told: each account's is its own
      const nodeIn = args => run(process.execPath, ['--import', preload, ...(tracePreload ? ['--import', tracePreload] : []), ...args], { cwd: dir, env: { ...process.env, TENDRIL_WORKSPACE: dir } });
      const ws = { account, dir, tendril: async args => JSON.parse(await nodeIn([cli, ...args])), setup: async args => JSON.parse(await nodeIn([join(dir, 'setup.mjs'), ...args])) };
      log(`bench: register workspace agent${account === 0 ? '' : ` of account ${account}`}`);
      await ws.tendril(['workspace', 'init', '--service', SERVICE, '--owner', account === 0 ? 'owner@example.test' : `owner-${account}@example.test`,
        '--handle', account === 0 ? 'bench' : `bench-${account}`]);
      workspaces.set(account, ws);
      return ws;
    };
    await workspaceFor(0);
    const created = {};
    // A page is a slug (a notes page, prepared browser-first) or { slug, template, browserFirst, access, account }
    // (another template from this checkout's docs/tutorial/templates, e.g. the desktop), or { official }:
    // an official template page, published by the operator as scripts/publish-official-templates.mjs does.
    const specs = pages.map(value => typeof value === 'string' ? { slug: value, template: 'notes' } : value);
    for (const spec of specs) {
      if (spec.official) {
        const tpl = listOfficialTemplates(root).find(t => t.id === spec.official);
        if (!tpl?.exists) throw Error(`No official template ${spec.official}`);
        const ws = await workspaceFor(0);
        log(`bench: publish the official ${tpl.id} template page ${tpl.slug}, as a deploy does`);
        await aroundPage(tpl.slug, SERVICE, async () => {
          syncWorkspaceTemplate(ws.dir, tpl, root);
          return ws.tendril(officialTemplateCreateArgs(tpl));
        });
        const record = readOfficialPageMetadata(ws.dir, tpl.slug);
        created[tpl.slug] = { slug: tpl.slug, id: record.id, template: tpl.id, official: true, account: 0, page_url: record.page_url, open_url: record.open_url, dir: ws.dir };
        continue;
      }
      const { slug, template = 'notes', access = 'write', browserFirst = template === 'notes', account = 0 } = spec;
      const ws = await workspaceFor(account);
      log(`bench: create, prepare and publish ${template} page ${slug}${account === 0 ? '' : ` as account ${account}`}`);
      if (template !== 'notes') {
        for (const name of new Set([template, 'commons'])) await run('cp', ['-rT', join(root, 'docs/tutorial/templates', name), join(ws.dir, 'templates', name)]).catch(() => {});
      }
      // `aroundPage` wraps each page's creation (scripts/bench/desktop-create.mjs measures it)
      const { page, publication } = await aroundPage(slug, SERVICE, async () => {
        // Each page its own agent handle: a workspace's handles are distinct
        const page = await ws.setup(['new', slug, '--template', template, '--name', `Bench ${slug}`, '--icon', '📝', '--agent-handle', `bench-${slug}`]);
        if (combinedDesktopSetup && template === 'desktop' && !browserFirst)
          return { page, publication: await ws.tendril(['page', 'publish', slug, '--init', '--access', access]) };
        // Browser-first: the owner's first browser creates the page's data (no agent program needed to admit it).
        await ws.setup(browserFirst ? ['init', slug, '--browser-first'] : ['init', slug, '--access', access]);
        return { page, publication: await ws.setup(['deploy', slug]) };
      });
      const record = await jsonFile(join(ws.dir, '.tendriller/pages', page.id, 'page.json'));
      created[slug] = { slug, id: page.id, template, account, page_url: record.page_url, open_url: record.open_url, publicationId: publication.publicationId, dir: ws.dir };
    }
    const distFiles = [];
    for (const { slug, dir } of Object.values(created)) for (const entry of await readdir(join(dir, 'pages', slug, 'dist'), { recursive: true }).catch(() => []))
      distFiles.push(`${slug}/${entry}`);
    return { host, service: SERVICE, app, preload, cli, tendril, pages: created, chronolog, distFiles, fill };
  } catch (error) { await host.dispose().catch(() => {}); throw error; }
}
