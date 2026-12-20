import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  createLocalDispatcher, FIXTURE_OWNER, fixtureBrowserOptions, localCertificatePin, startAgentProgram, startPackedHost, writeLocalNetworkPreload,
} from '../../first-app-fixture.mjs';

// End-to-end Chromium verification of the unified declarative Worker & SDK surface:
// 1. Public declarative page with `worker-extensions.mjs` (zero custom worker.mjs) loads and invokes
//    custom Worker RPC methods inside Chromium, and auto-seeds `/src` on first publish.
// 2. Private encrypted page with `worker-extensions.mjs` boots through the unified 2-line static
//    `shell.mjs` (`/_tendril/sdk/kit-private-shell.mjs`), keeps extension code blind to the host,
//    and loads `worker-extensions.mjs` inside the Worker after decrypting the release.
// 3. Shared browser SDK assets (`kit-private-shell.mjs`, `kit-browser-os-setup.mjs`, `os-topic.mjs`)
//    and `/_tendril/shared/roots` are served cleanly on the page origin.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.UNIFIED_WORKER_TEST_PORT ?? 8783);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
setGlobalDispatcher(createLocalDispatcher());

async function chronologArchives() {
  const out = {};
  for (const [role, name] of [['session', 'peer-session'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    const base = join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}`);
    out[role] = existsSync(`${base}.tgz`) ? `${base}.tgz` : `${base}-dirty.tgz`;
  }
  return out;
}

async function setupWorld(directory) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application'), engine = join(directory, 'engine');
  await mkdir(app, { recursive: true }); await mkdir(engine, { recursive: true });
  const run = async (command, args, opts = {}) => (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, ...opts })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    const choice = await fetch(host.service + '/dashboard/access', {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}`, Origin: host.service, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ choice: 'separate', next: '/dashboard/pages' }),
    });
    assert.ok([302, 303].includes(choice.status));
    await choice.body?.cancel();
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    const pack = async name => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]));
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'uniwrk']);
    return { host, app, preload, cli, node };
  } catch (error) { await host.dispose().catch(() => {}); throw error; }
}

let directory, w, browser, agent;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tuniwrk-'));
  w = await setupWorld(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tuniwrk-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('Public and encrypted declarative pages load worker-extensions.mjs, 2-line kit-private-shell, and shared browser OS SDK assets in Chromium', { timeout: 600_000 }, async () => {
  const domainSource = `import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
const mod = \`export default { reduce(s) { return { ok: true, state: s }; }, query() { return { ok: true }; } };\`;
export const imports = { 'app/ping': mod };
export const topics = { ping: { module: 'app/ping' } };
export const definition = defineApplication({
  id: 'ext-app',
  version: '1',
  commands: {},
  queries: {
    ping: defineQuery({
      description: 'Ping query',
      topic: 'ping',
      query: 'ping',
      input: { type: 'object', properties: {}, additionalProperties: false },
    }),
  },
});
`;
  // 1. Public declarative page with worker-extensions.mjs (no worker.mjs, no build.mjs, no setup.mjs)
  const pubPage = await w.node([w.cli, 'page', 'new', 'pubext', '--name', 'Public Ext', '--handle', 'pub-ext']);
  const pubDir = join(w.app, 'pages', 'pubext');
  await mkdir(pubDir, { recursive: true });
  await writeFile(join(pubDir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'pubext', title: '{{title}}' }, null, 2));
  await writeFile(join(pubDir, 'domain.mjs'), domainSource);
  await writeFile(join(pubDir, 'worker-extensions.mjs'), `export default function register() {
  return {
    methods: { 'custom.ping': async value => ({ ok: true, pong: 'public:' + String(value) }) },
    access: { 'custom.ping': 'read' },
  };
}
`);
  await writeFile(join(pubDir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body><h1>{{title}}</h1><div id="rpc-out">loading</div><script type="module" src="./page.mjs"></script></body></html>`);
  await writeFile(join(pubDir, 'page.mjs'), `import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
const cfg = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
const att = await openBrowserOwner({
  workerUrl: new URL('./worker.mjs', import.meta.url),
  profileId: browserProfileId(cfg.applicationId),
  applicationId: cfg.applicationId,
  configuration: cfg,
});
const res = await att.session.extensions.call('custom.ping', ['browser-ok']);
document.getElementById('rpc-out').textContent = res.pong;
`);
  await w.node([w.cli, 'page', 'init', 'pubext', '--access', 'read']);

  // 2. Private encrypted declarative page with worker-extensions.mjs
  const privPage = await w.node([w.cli, 'page', 'new', 'privext', '--name', 'Private Ext', '--handle', 'priv-ext']);
  const privDir = join(w.app, 'pages', 'privext');
  await mkdir(privDir, { recursive: true });
  await writeFile(join(privDir, 'tendril.json'), JSON.stringify({ format: 'tendriller-page/v1', name: 'privext', title: '{{title}}' }, null, 2));
  await writeFile(join(privDir, 'domain.mjs'), domainSource);
  await writeFile(join(privDir, 'worker-extensions.mjs'), `export default function register() {
  return {
    methods: { 'secret.echo': async value => ({ echoed: 'cipher:' + String(value) }) },
    access: { 'secret.echo': 'read' },
  };
}
`);
  await writeFile(join(privDir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>{{title}}</title></head><body><h1>Encrypted Ext UI</h1><div id="secret-out">loading</div><script type="module" src="./page.mjs"></script></body></html>`);
  await writeFile(join(privDir, 'page.mjs'), `import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
const cfg = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
const att = await openBrowserOwner({
  workerUrl: new URL('./worker.mjs', import.meta.url),
  profileId: browserProfileId(cfg.applicationId),
  applicationId: cfg.applicationId,
  configuration: cfg,
});
const res = await att.session.extensions.call('secret.echo', ['42']);
document.getElementById('secret-out').textContent = res.echoed;
`);
  await w.node([w.cli, 'page', 'init', 'privext']);

  const events = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(value => value.page === privPage.id && value.canAuthor === true, 'private agent ready', 180_000);
  await agent.waitFor(value => value.page === pubPage.id && value.canAuthor === true, 'public agent ready', 180_000);

  const pubPublished = await w.node([w.cli, 'page', 'publish', 'pubext']);
  assert.equal(Boolean(pubPublished.encrypted), false);
  const privPublished = await w.node([w.cli, 'page', 'publish', 'privext']);
  assert.equal(privPublished.encrypted, true);

  const pubRecord = await jsonFile(join(w.app, '.tendriller/pages', pubPage.id, 'page.json'));
  const privRecord = await jsonFile(join(w.app, '.tendriller/pages', privPage.id, 'page.json'));

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const pageErrors = [];

  // Verify public page: HTML {{title}} interpolated, worker-extensions.mjs RPC works, shared SDK + /_tendril/shared/roots reachable!
  const pubTab = await context.newPage();
  const consoleLogs = [];
  pubTab.on('pageerror', err => pageErrors.push(`pub:${err.message}`));
  pubTab.on('console', msg => consoleLogs.push(`pub[${msg.type()}]: ${msg.text()}`));
  pubTab.on('response', r => { if (r.status() >= 400) consoleLogs.push(`pubHTTP ${r.status()} ${r.url()}`); });
  await pubTab.goto(pubRecord.page_url);
  await pubTab.locator('h1', { hasText: 'Public Ext' }).waitFor({ timeout: 45_000 });
  try {
    await pubTab.locator('#rpc-out', { hasText: 'public:browser-ok' }).waitFor({ timeout: 60_000 });
  } catch (err) {
    const diag = await pubTab.evaluate(async () => ({
      rpcOut: document.getElementById('rpc-out')?.textContent,
      base: document.querySelector('base')?.href,
      cfg: await fetch('./configuration.json').then(r => r.text()).catch(e => String(e)),
      worker: await fetch('./worker.mjs').then(r => r.text()).catch(e => String(e)),
      extStatus: await fetch('./worker-extensions.mjs').then(r => r.status).catch(e => String(e)),
    }));
    throw new Error(`Public RPC did not resolve: ${JSON.stringify({ diag, pageErrors, consoleLogs: consoleLogs.slice(0, 15) })}`, { cause: err });
  }

  const sdkCheck = await pubTab.evaluate(async () => {
    const [shell, browserOs, osTopic, roots] = await Promise.all([
      fetch('/_tendril/sdk/kit-private-shell.mjs'),
      fetch('/_tendril/sdk/kit-browser-os-setup.mjs'),
      fetch('/_tendril/sdk/os-topic.mjs'),
      fetch('/_tendril/shared/roots'),
    ]);
    return {
      shellStatus: shell.status,
      browserOsStatus: browserOs.status,
      osTopicStatus: osTopic.status,
      rootsStatus: roots.status,
      rootsJson: await roots.json(),
    };
  });
  assert.equal(sdkCheck.shellStatus, 200);
  assert.equal(sdkCheck.browserOsStatus, 200);
  assert.equal(sdkCheck.osTopicStatus, 200);
  assert.equal(sdkCheck.rootsStatus, 200);
  assert.ok(Array.isArray(sdkCheck.rootsJson.images));

  // Verify private encrypted page: 2-line kit-private-shell, zero leak in worker.mjs, post-decrypt worker-extensions.mjs RPC works!
  const privTab = await context.newPage();
  privTab.on('pageerror', err => pageErrors.push(`priv:${err.message}`));
  const privDoc = await privTab.goto(privRecord.page_url);
  assert.equal(privDoc.status(), 200);
  const rawHtml = await privDoc.text();
  const baseMatch = /<base href="([^"]+)">/u.exec(rawHtml);
  assert.ok(baseMatch);
  const pubBase = new URL(baseMatch[1], privTab.url()).href;
  const hostInspect = await privTab.evaluate(async base => {
    const [wText, sText] = await Promise.all([
      fetch(new URL('worker.mjs', base)).then(r => r.text()),
      fetch(new URL('shell.mjs', base)).then(r => r.text()),
    ]);
    return { wText, sText };
  }, pubBase);
  assert.equal(hostInspect.wText.includes('secret.echo'), false, 'public worker.mjs must not leak private extension code');
  assert.match(hostInspect.sText, /baseUrl:\s*import\.meta\.url/u, 'public shell.mjs should boot from unified private-shell.mjs');

  await privTab.locator('h1', { hasText: 'Encrypted Ext UI' }).waitFor({ timeout: 90_000 });
  await privTab.locator('#secret-out', { hasText: 'cipher:42' }).waitFor({ timeout: 90_000 });

  assert.deepEqual(pageErrors, [], `unexpected browser page errors: ${pageErrors.join('; ')}`);
  await context.close();
});
