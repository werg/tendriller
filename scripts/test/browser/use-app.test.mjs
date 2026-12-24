// "Use this app" in Chromium, on the packed host: a public page with source, its `_tendril/use` link,
// and the private page it makes, whose own device starts a source that builds on the app.
// Run (after npm run build:artifacts): node --test scripts/test/browser/use-app.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import { chooseSeparateAccess, createLocalDispatcher, FIXTURE_OWNER, fixtureBrowserOptions, localCertificatePin, startPackedHost, writeLocalNetworkPreload } from '../../first-app-fixture.mjs';
import { freePort } from '../../lib/free-port.mjs';
import { chronologArchives } from '../../lib/chronolog-archives.mjs';
import { freePort } from '../../lib/free-port.mjs';
import { ownedTempDir } from '../helpers/temp-dir.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url), execute = promisify(execFile);
const PORT = await freePort();
delete process.env.TENDRIL_WORKSPACE;
setGlobalDispatcher(createLocalDispatcher());

let directory, host, browser, app, node, cli, notes, pushed;
test.before(async () => {
  directory = ownedTempDir('tuseapp-');
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true }); await mkdir(engine, { recursive: true });
  const run = async (command, args) => (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  host = await startPackedHost({ root, engine, directory, port: PORT });
  await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await (await fetch(`${host.service}/downloads/tendriller-first-app.tgz`)).arrayBuffer()));
  await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
  const pack = async name => join(directory, JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]))[0].filename);
  const chronolog = await chronologArchives(root);
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
    await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
  await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'use-app']);
  const page = await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Public notes', '--icon', '📝']);
  await node([join(app, 'setup.mjs'), 'init', 'notes', '--access', 'read']);
  await node([join(app, 'setup.mjs'), 'deploy', 'notes']);
  pushed = await node([cli, 'source', 'push', 'notes', '--snapshot', 'pages/notes', '--message', 'Notes']);
  const record = JSON.parse(await readFile(join(app, '.tendriller/pages', page.id, 'page.json'), 'utf8'));
  notes = record.bare_url ?? record.page_url;
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });
test.after(async () => {
  await browser?.close().catch(() => {});
  await host?.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tuseapp-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('a public page\'s link makes a private page that starts its source over that page', { timeout: 600_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const logs = [];
  context.on('console', message => { if (['error', 'warning'].includes(message.type())) logs.push(`${message.type()}: ${message.text()}`); });
  context.on('response', response => { if (response.status() >= 400) logs.push(`http ${response.status()}: ${response.url()}`); });
  const tab = await context.newPage();
  const marks = () => tab.evaluate(() => performance.getEntries().filter(e => e.name.startsWith('tendril:')).map((/** @type {any} */ e) => ({ name: e.name.slice(8), detail: e.detail })));
  try {
    await tab.goto(new URL('_tendril/use?config=space%3D42', notes).href);
    await tab.getByRole('heading', { name: 'Use this app' }).waitFor({ timeout: 60_000 });
    await tab.locator('#fork-name').fill('My notes');
    await tab.getByRole('button', { name: 'Use this app' }).click();
    await tab.waitForURL(url => url.origin !== host.service || url.pathname === '/dashboard/access', { timeout: 60_000 });
    await chooseSeparateAccess(tab);
    await tab.waitForFunction(() => /** @type {any} */ (document.getElementById('submit'))?.disabled === false, null, { timeout: 120_000 });
    const configuration = await tab.evaluate(() => fetch(new URL('configuration.json', location.href), { credentials: 'same-origin' }).then(r => r.json()));
    assert.equal(configuration.config, 'space=42');
    assert.equal(configuration.privateLog, true);
    await tab.waitForFunction(() => performance.getEntries().some(e => /upstream-start/u.test(e.name)), null, { timeout: 120_000 });
    const [started] = (await marks()).filter(m => /upstream-start/u.test(m.name));
    assert.equal(started.name, 'worker:upstream-started', JSON.stringify(started));
    assert.match(started.detail.commitSha, /^[0-9a-f]{40}$/u);
    // The app itself runs, on data of its own
    await tab.locator('#note').fill('Mine');
    await tab.locator('#submit').click();
    await tab.locator('#notes li', { hasText: 'Mine' }).waitFor({ timeout: 60_000 });
    // Opened again, it leaves the source alone
    await tab.reload();
    await tab.locator('#notes li', { hasText: 'Mine' }).waitFor({ timeout: 60_000 });
    await tab.waitForTimeout(3_000);
    assert.deepEqual((await marks()).filter(m => /upstream-start/u.test(m.name)), []);
  } catch (error) {
    console.error(JSON.stringify(await marks().catch(String)), logs.slice(-40).join('\n'));
    throw error;
  } finally { await context.close(); }
});

test('`tendril source upstreams` adds, checks, updates and removes an upstream', { timeout: 600_000 }, async () => {
  const upstreams = (...args) => node([cli, 'source', 'upstreams', 'mine', ...args]);
  await node([join(app, 'setup.mjs'), 'new', 'mine', '--template', 'notes', '--name', 'Mine', '--agent-handle', 'use-app-mine']);
  await node([join(app, 'setup.mjs'), 'init', 'mine']);
  const added = await upstreams('add', notes, '--as', 'notes-kit', '--update', 'auto');
  assert.equal(added.upstream.pin, pushed.commitSha);
  const manifest = async () => JSON.parse(await readFile(join(app, 'pages/mine/tendril.json'), 'utf8'));
  assert.deepEqual((await manifest()).upstream.map(({ as, pin, update }) => ({ as, pin, update })), [{ as: 'notes-kit', pin: pushed.commitSha, update: 'auto' }]);
  assert.equal((await upstreams('--check')).upstreams[0].status, 'current');

  await writeFile(join(app, 'pages/notes/EXTRA.md'), 'More\n');
  const next = await node([cli, 'source', 'push', 'notes', '--snapshot', 'pages/notes', '--message', 'More']);
  assert.equal((await upstreams('update', '--check')).upstreams[0].status, 'available');
  assert.equal((await upstreams('update', '--auto')).upstreams[0].status, 'updated');
  assert.equal((await manifest()).upstream[0].pin, next.commitSha, 'the folder follows the update');
  assert.match(JSON.stringify(await upstreams('files')), /upstreams\/notes-kit\/EXTRA\.md/u);
  await upstreams('remove', 'notes-kit');
  assert.equal((await manifest()).upstream, undefined);
});
