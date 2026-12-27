// A page an agent wrote from scratch, with no code of its own for refused writes, in Chromium on a
// local host: a note written offline, the tab reloaded, and online again too late. The page says so
// once, and Dismiss takes it from both tabs and a later reload.
// Run (after npm run build:artifacts): node --test scripts/test/browser/refused-writes.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import type { Browser, BrowserContextOptions, Page } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  chooseSeparateAccess,
  createLocalDispatcher,
  FIXTURE_OWNER,
  fixtureBrowserOptions,
  localCertificatePin,
  startPackedHost,
  writeLocalNetworkPreload,
} from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { chronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

interface RefusedWritesWindow {
  tendril: {
    publication: {
      saveOffline: () => Promise<unknown>;
    };
  };
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
/** Where to keep screenshots (none by default). */
const SHOTS = process.env.REFUSED_WRITES_SHOTS;
delete process.env.TENDRIL_WORKSPACE;
setGlobalDispatcher(createLocalDispatcher());

const PAGE = `import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
const { session } = await openBrowserOwner({ workerUrl: new URL('./worker.mjs', import.meta.url), profileId: browserProfileId(configuration.applicationId), applicationId: configuration.applicationId, configuration });
const list = document.getElementById('notes'), form = document.querySelector('form');
const show = async () => { const { value } = await session.query('notes', null); list.replaceChildren(...value.map(note => Object.assign(document.createElement('li'), { textContent: note.text }))); };
session.onChange(show);
form.onsubmit = event => {
  event.preventDefault();
  const id = crypto.randomUUID();
  void session.command('putNote', { noteId: id, text: form.elements.text.value }, { operationId: 'note-' + id, authorTimeMs: Date.now() });
  form.reset();
};
const ready = status => { form.querySelector('button').disabled = !status.canAuthorData; };
session.onStatus(ready);
void show();
`;
const HTML = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Plain notes</title>
<h1>Plain notes</h1><form><input name="text" aria-label="Note"><button disabled>Add</button></form><ul id="notes"></ul><script type="module" src="./page.mjs"></script></html>`;

let directory: string | undefined;
let pageUrl: string;
let host: Awaited<ReturnType<typeof startPackedHost>> | undefined;
let browser: Browser | undefined;

test.before(async () => {
  const dir = ownedTempDir('trefused-');
  directory = dir;
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
  const archive = (name: string) => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(dir, 'application');
  const engine = join(dir, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[]): Promise<string> =>
    (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  host = await startPackedHost({ root, engine, directory: dir, port: PORT, pageSettlement: { quietMs: 3_000, intervalMs: 500 } });
  const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
  await writeFile(join(dir, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
  await run('tar', ['-xzf', join(dir, 'first-app.tgz'), '-C', app]);
  const pack = async (name: string): Promise<string> =>
    join(
      dir,
      (JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', dir, dirname(require.resolve(`${name}/package.json`))])) as Array<{ filename: string }>)[0].filename,
    );
  const chronolog = await chronologArchives(root);
  await run('npm', [
    'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
    archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
    await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`),
  ]);
  const preload = await writeLocalNetworkPreload(join(dir, 'local-network.mjs'));
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  const node = async (args: string[]) => JSON.parse(await run(process.execPath, ['--import', preload, ...args])) as Record<string, unknown>;
  await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'refused']);
  const page = (await node([join(app, 'setup.ts'), 'new', 'plain', '--template', 'notes', '--name', 'Plain notes', '--icon', '📝'])) as { id: string };
  const pageFile = existsSync(join(app, 'pages/plain/page.ts')) ? 'page.ts' : 'page.mjs';
  await writeFile(join(app, 'pages/plain', pageFile), PAGE);
  await writeFile(join(app, 'pages/plain/index.html'), HTML);
  await node([join(app, 'setup.ts'), 'init', 'plain', '--browser-first']);
  await node([join(app, 'setup.ts'), 'deploy', 'plain']);
  pageUrl = (JSON.parse(await readFile(join(app, '.tendriller/pages', page.id, 'page.json'), 'utf8')) as { page_url: string }).page_url;
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await browser?.close().catch(() => {});
  await host?.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'trefused-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

const device = async (options: BrowserContextOptions = {}) => {
  if (!browser) throw Error('browser not initialized');
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, ...options });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  await tab.goto(pageUrl);
  await chooseSeparateAccess(tab);
  await tab.locator('form button:enabled').waitFor({ timeout: 120_000 });
  return { context, tab };
};
const write = async (tab: Page, text: string) => {
  await tab.locator('form input').fill(text);
  await tab.locator('form button').click();
};
const notice = (tab: Page) => tab.locator('[data-tendril-notices] li');

test('a note written offline that comes too late is told once, and Dismiss takes it from both tabs', { timeout: 300_000 }, async () => {
  const here = await device();
  const elsewhere = await device();
  await write(here.tab, 'Written online');
  await elsewhere.tab.locator('#notes li', { hasText: 'Written online' }).waitFor({ timeout: 60_000 });

  // A page prepares itself for offline use some seconds after it opened; here at once, as its menu does
  await here.tab.evaluate(() => (window as unknown as RefusedWritesWindow).tendril.publication.saveOffline());
  await here.context.setOffline(true);
  // Opened again before writing: the page's running worker can still send for a moment after `setOffline`
  await here.tab.reload();
  await here.tab.locator('#notes li', { hasText: 'Written online' }).waitFor({ timeout: 60_000 });
  await write(here.tab, 'Written on the train');
  await here.tab.locator('#notes li', { hasText: 'Written on the train' }).waitFor({ timeout: 30_000 });
  await here.tab.reload();
  await here.tab.locator('#notes li', { hasText: 'Written on the train' }).waitFor({ timeout: 60_000 });
  assert.equal(await notice(here.tab).count(), 0, 'nothing to tell while it stands');
  await write(elsewhere.tab, 'Meanwhile');
  await new Promise<void>(resolve => setTimeout(resolve, 8_000)); // the host's window of 3 s closes behind both
  await write(elsewhere.tab, 'Later');
  await new Promise<void>(resolve => setTimeout(resolve, 2_000));

  await here.context.setOffline(false);
  await notice(here.tab).waitFor({ timeout: 60_000 });
  assert.match(await notice(here.tab).innerText(), /Not saved: “Written on the train”/u);
  assert.equal(await notice(here.tab).count(), 1);
  const second = await here.context.newPage();
  await second.goto(pageUrl);
  await notice(second).waitFor({ timeout: 60_000 });
  if (SHOTS) {
    for (const scheme of ['light', 'dark'] as const) {
      for (const [width, height] of [[1100, 760], [390, 844]] as const) {
        await here.tab.emulateMedia({ colorScheme: scheme });
        await here.tab.setViewportSize({ width, height });
        await here.tab.screenshot({ path: join(SHOTS, `plain-${scheme}-${width}.png`) });
      }
    }
  }
  assert.equal(await notice(elsewhere.tab).count(), 0, 'only the device that wrote it is told');

  await notice(here.tab).getByRole('button', { name: 'Dismiss' }).click();
  await notice(here.tab).waitFor({ state: 'detached' });
  await notice(second).waitFor({ state: 'detached', timeout: 10_000 });
  await here.tab.reload();
  await here.tab.locator('#notes li', { hasText: 'Later' }).waitFor({ timeout: 60_000 });
  await new Promise<void>(resolve => setTimeout(resolve, 2_500));
  assert.equal(await notice(here.tab).count(), 0, 'gone after a reload');
  await here.context.close();
  await elsewhere.context.close();
});
