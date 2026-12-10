// Live multi-tab Chromium E2E for Chronolog Desktop (docs/tutorial/templates/desktop):
// - Per-client ephemeral local-branch Shell window (`session.branch({ domain: 'os' })`, 0 log writes until Publish)
// - Shared Interactive ANSI TUI window (`tui-repl.wasm` blocking on WASI `fd_read(0)` in `chronolog/proc-tree`)
//   converging live across two browser tabs
// - Multiplayer Canvas2D Display-List Wasm App (`canvas-paint.wasm` via `chronolog_proc.present_frame`)
//   converging across tabs + 1-click O(1) CoW `Fork Window` creating an independent live canvas clone!
// - Shared window tiling (`wm.tileWindows`) converging across tabs
// - Live in-window Code & Oxc Wasm Build preview against served `/_tendril/sdk/*`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  chooseSeparateAccess,
  createLocalDispatcher,
  FIXTURE_OWNER,
  fixtureBrowserOptions,
  localCertificatePin,
  startAgentProgram,
  startPackedHost,
  writeLocalNetworkPreload,
} from '../../first-app-fixture.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.DESKTOP_E2E_PORT ?? 8796);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
const sha256 = value => createHash('sha256').update(value).digest('hex');

const BOB = Object.freeze({
  account: 'acct:bob-wm@example.test',
  email: 'bob-wm@example.test',
  token: 'tendriller-local-bob-wm-e2e-session',
});

setGlobalDispatcher(createLocalDispatcher());

async function chronologArchives() {
  const out = {};
  for (const [role, name] of [['session', 'peer-session'], ['authority', 'authority'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    out[role] = join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}.tgz`);
  }
  return out;
}

async function seedGuestAccount(accounts, user) {
  const now = Date.now();
  await accounts.batch([
    accounts.prepare('INSERT INTO accounts (id, created_at, email, plan) VALUES (?, ?, ?, ?)').bind(user.account, now, user.email, 'free'),
    accounts.prepare('INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind('github', `sub-${user.account}`, user.account, 'bob-wm', user.email, now),
    accounts.prepare('INSERT INTO identity_emails (provider, subject, email) VALUES (?, ?, ?)').bind('github', `sub-${user.account}`, user.email),
    accounts.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(sha256(user.token), user.account, now, now + 86_400_000),
  ]);
}

async function world(directory) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const env = { ...process.env };
  delete env.TENDRIL_SANDBOX_ROOT;
  const run = async (command, args) => (await execute(command, args, { cwd: app, env, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    await seedGuestAccount(host.accounts, BOB);
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    await cp(join(root, 'docs/tutorial/templates/commons'), join(app, 'templates/commons'), { recursive: true });
    await cp(join(root, 'docs/tutorial/templates/desktop'), join(app, 'templates/desktop'), { recursive: true });
    const setupText = await readFile(join(app, 'setup.mjs'), 'utf8');
    await writeFile(join(app, 'setup.mjs'), setupText.replace('console.error(`${error.code??error.name}: ${error.message}`)', 'console.error(error?.stack ?? error)'));
    const pack = async name => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]));
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.authority, chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'desktop-pilot']);
    const page = await node([join(app, 'setup.mjs'), 'new', 'desktop', '--template', 'desktop', '--name', 'Chronolog Desktop', '--icon', '🖥️']);
    await node([join(app, 'setup.mjs'), 'init', 'desktop', '--access', 'write']);
    await node([join(app, 'setup.mjs'), 'deploy', 'desktop']);
    const record = await jsonFile(join(app, '.tendriller/pages', page.id, 'page.json'));
    const publicUrl = new URL('/', record.page_url).href;
    return { host, app, preload, cli, node, pageUrl: record.page_url, publicUrl, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

test('Desktop WM E2E: ephemeral local shell, multiplayer Asyncify TUI, multiplayer Canvas2D Wasm app + O(1) Fork Window, and Oxc builder', { timeout: 420_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tdesktop-'));
  let w, browser, agent;
  const contexts = [];
  const logs = [];
  const events = [];
  try {
    w = await world(directory);
    agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
    await agent.waitFor(value => value.page === w.pageId && value.canAuthor === true, 'agent online for desktop', 120_000);
    browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));

    const openUser = async (name, token, url) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      contexts.push(ctx);
      ctx.on('page', p => {
        p.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
      });
      await ctx.addCookies([{ name: '__Host-tendriller', value: token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
      const tab = await ctx.newPage();
      await tab.goto(url);
      await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      await tab.locator('#status a', { hasText: 'Sign in' }).click();
      await chooseSeparateAccess(tab);
      await tab.waitForFunction(() => document.getElementById('open-tui')?.disabled === false && document.getElementById('open-canvas')?.disabled === false, null, { timeout: 90_000 });
      return tab;
    };

    const tabA = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl);
    const tabB = await openUser('bob', BOB.token, w.publicUrl);

    // 1. Per-client ephemeral Local Shell window (0 shared log facts until Publish!)
    await tabA.locator('#open-local-shell').click();
    const localWin = tabA.locator('.wm-window.local[data-win-kind="terminal"]').first();
    await localWin.waitFor({ timeout: 15_000 });
    await localWin.locator('.cterm-input').fill('printf "draft-42" > /mnt/shared/draft.txt && cat /mnt/shared/draft.txt');
    await localWin.locator('.cterm-input').press('Enter');
    await localWin.locator('.cterm-screen', { hasText: 'draft-42' }).waitFor({ timeout: 60_000 });
    await localWin.locator('button[data-action="publish"]', { hasText: 'Publish (1)' }).waitFor({ timeout: 15_000 });
    // Tab B must NOT see Tab A's private local ephemeral window!
    assert.equal(await tabB.locator('.wm-window').count(), 0, 'ephemeral local window must stay strictly in Tab A');

    // 2. Shared Interactive ANSI TUI window (`tui-repl.wasm` blocking on WASI fd_read(0))
    await tabA.locator('#open-tui').click();
    const tuiWinA = tabA.locator('.wm-window.shared[data-win-kind="tui"]').first();
    await tuiWinA.waitFor({ timeout: 60_000 });
    await tuiWinA.locator('.cterm-screen', { hasText: 'Chronolog Interactive TUI' }).waitFor({ timeout: 60_000 });
    await tuiWinA.locator('.cterm-input').fill('set city Paris');
    await tuiWinA.locator('.cterm-input').press('Enter');
    await tuiWinA.locator('.cterm-screen', { hasText: 'city = Paris' }).waitFor({ timeout: 60_000 });
    await tuiWinA.locator('.cterm-input').fill('calc 6 * 7');
    await tuiWinA.locator('.cterm-input').press('Enter');
    await tuiWinA.locator('.cterm-screen', { hasText: '= 42' }).waitFor({ timeout: 60_000 });
    // Tab B automatically converges the exact shared TUI window and output!
    const tuiWinB = tabB.locator('.wm-window.shared[data-win-kind="tui"]').first();
    await tuiWinB.locator('.cterm-screen', { hasText: '= 42' }).waitFor({ timeout: 60_000 });

    // 3. Multiplayer Canvas2D Display-List Wasm App (`canvas-paint.wasm`) + 1-click O(1) CoW Fork Window!
    await tabA.locator('#open-canvas').click();
    const canvasWinA = tabA.locator('.wm-window.shared[data-win-kind="canvas"]').first();
    await canvasWinA.waitFor({ timeout: 60_000 });
    await canvasWinA.locator('.canvas-meta', { hasText: '0 shapes' }).waitFor({ timeout: 60_000 });
    const origPid = await canvasWinA.getAttribute('data-pid');

    // Draw a line on Tab A's canvas
    const boxA = await canvasWinA.locator('canvas.canvas-surface').boundingBox();
    assert.ok(boxA, 'canvas bounding box must exist');
    await tabA.mouse.move(boxA.x + 60, boxA.y + 60);
    await tabA.mouse.down();
    await tabA.mouse.move(boxA.x + 220, boxA.y + 140);
    await tabA.mouse.up();
    await canvasWinA.locator('.canvas-meta', { hasText: '1 shape · step 1' }).waitFor({ timeout: 60_000 });

    // Tab B immediately renders the exact same Canvas2D display list (`1 shape · step 1`)!
    const canvasWinB = tabB.locator(`.wm-window.shared[data-pid="${origPid}"]`);
    await canvasWinB.locator('.canvas-meta', { hasText: '1 shape · step 1' }).waitFor({ timeout: 60_000 });

    // Tab B clicks `Fork` on the live Canvas window -> O(1) CoW fork creates a second live Canvas window!
    await canvasWinB.locator('button[data-action="fork"]').click();
    const forkedWinB = tabB.locator(`.wm-window.shared[data-win-kind="canvas"]:not([data-pid="${origPid}"])`).first();
    await forkedWinB.waitFor({ timeout: 60_000 });
    await forkedWinB.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 60_000 });

    // Draw a second shape in the FORKED window -> forked reaches 2 shapes while original stays at 1 shape!
    const boxFork = await forkedWinB.locator('canvas.canvas-surface').boundingBox();
    await tabB.mouse.click(boxFork.x + 120, boxFork.y + 100);
    await forkedWinB.locator('.canvas-meta', { hasText: '2 shapes' }).waitFor({ timeout: 60_000 });
    await canvasWinA.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 15_000 });

    // 4. Shared window sidebar switcher + Split/Focus layout toggle converge across tabs!
    await tabA.locator('#layout-toggle').click();
    await tabB.locator('#layout-toggle', { hasText: 'Layout: Focus' }).waitFor({ timeout: 30_000 });
    await tabA.locator('#layout-toggle').click();
    await tabB.locator('#layout-toggle', { hasText: 'Layout: Split' }).waitFor({ timeout: 30_000 });
    await tabB.waitForFunction(
      () => [...document.querySelectorAll('#win-list .win-nav-item')].length >= 3,
      null,
      { timeout: 30_000 },
    );

    // 5. Live in-window Code & Oxc Wasm Build preview!
    await tabA.locator('#open-editor').click();
    const editorWin = tabA.locator('.wm-window.shared[data-win-kind="editor"]').first();
    await editorWin.waitFor({ timeout: 30_000 });
    await editorWin.locator('button', { hasText: 'Build (Oxc Wasm)' }).click();
    const previewFrame = editorWin.frameLocator('iframe');
    await previewFrame.locator('h2', { hasText: 'Hello from Desktop Oxc Wasm! (liveView=function)' }).waitFor({ timeout: 60_000 });

    console.log('# Desktop WM E2E PASSED: ephemeral local shell, multiplayer Asyncify TUI, multiplayer Canvas2D + O(1) Fork Window, tiling & Oxc Wasm builder!');
  } catch (error) {
    console.error('browser logs:', logs.slice(-60).join('\n'));
    console.error('agent events:', events.slice(-20).map(e => JSON.stringify(e)).join('\n'));
    if (agent?.stderr?.()) console.error('agent stderr:', agent.stderr());
    throw error;
  } finally {
    await Promise.all(contexts.map(c => c.close().catch(() => {})));
    await agent?.stop().catch(() => {});
    await browser?.close().catch(() => {});
    await w?.host.dispose().catch(() => {});
    if (directory?.startsWith(join(tmpdir(), 'tdesktop-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
});
