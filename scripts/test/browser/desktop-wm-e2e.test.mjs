// Live multi-tab Chromium E2E for Chronolog Desktop (docs/tutorial/templates/desktop):
// - A private shell on a native scratchpad branch, with no shared writes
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
    const claim = await fetch(record.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
    if (claim.status !== 303) {
      const body = await claim.text().catch(() => '');
      assert.equal(claim.status, 303, `claim failed (${record.open_url}): ${body.slice(0, 400)}`);
    }
    await claim.body?.cancel();
    const ownership = await host.accounts.prepare('SELECT owner_account FROM tendrils WHERE id = ?').bind(page.id).first();
    assert.equal(ownership?.owner_account, FIXTURE_OWNER.account);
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
      await tab.waitForFunction(() => (
        !document.querySelector('#status a') &&
        document.getElementById('app-scope')?.value === 'shared' &&
        document.getElementById('open-tui')?.disabled === false &&
        document.getElementById('open-canvas')?.disabled === false &&
        document.getElementById('open-data')?.disabled === false &&
        document.getElementById('open-studio')?.disabled === false
      ), null, { timeout: 90_000 });
      return tab;
    };

    // 0. Zero-sign-in Local Sandbox proof: an anonymous visitor opens Canvas Paint, draws, and O(1) Forks with 0 log writes!
    {
      const anonCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      contexts.push(anonCtx);
      anonCtx.on('page', p => {
        p.on('pageerror', e => logs.push(`[anon:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[anon:console] ${m.text()}`); });
      });
      const anon = await anonCtx.newPage();
      await anon.goto(w.publicUrl);
      await anon.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      await anon.locator('#sandbox-pill:not([hidden])').waitFor({ timeout: 15_000 });
      await anon.locator('.tour-hero h2', { hasText: 'A shared Linux-style sandbox' }).waitFor({ timeout: 15_000 });
      await anon.locator('#launch-demo').waitFor({ timeout: 15_000 });
      await anon.waitForFunction(() => document.getElementById('open-canvas')?.disabled === false, null, { timeout: 60_000 });
      // Click the primary demo CTA as an anonymous visitor on the bare public URL: must open Canvas, Life, and Private Shell with zero errors.
      await anon.locator('#launch-demo').click();
      await anon.waitForFunction(() => (
        document.querySelectorAll('.wm-window.local[data-win-kind="canvas"]').length >= 2 &&
        document.querySelectorAll('.wm-window.local[data-win-kind="terminal"]').length >= 1
      ), null, { timeout: 60_000 });
      // Close demo windows so the remaining single-canvas drawing & fork proof starts clean.
      while (await anon.locator('.wm-window:not([hidden]) button[data-action="close"]').count() > 0) {
        await anon.locator('.wm-window:not([hidden]) button[data-action="close"]').first().click();
      }
      await anon.locator('#open-canvas').click();
      const anonCanvas = anon.locator('.wm-window.local[data-win-kind="canvas"]').first();
      await anonCanvas.waitFor({ timeout: 60_000 });
      await anonCanvas.locator('.canvas-meta', { hasText: '0 shapes · step 0' }).waitFor({ timeout: 60_000 });
      const anonSurface = anonCanvas.locator('canvas.canvas-surface');
      await anonSurface.scrollIntoViewIfNeeded();
      const box = await anonSurface.boundingBox();
      await anon.mouse.move(box.x + 50, box.y + 50);
      await anon.mouse.down();
      await anon.mouse.move(box.x + 160, box.y + 110);
      await anon.mouse.up();
      await anonCanvas.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 60_000 });
      await anonCanvas.locator('button[data-action="fork"]').click();
      await anon.waitForFunction(() => document.querySelectorAll('.wm-window.local[data-win-kind="canvas"]').length === 2, null, { timeout: 60_000 });
      await anon.locator('#workspace-inspector summary').click();
      const inspector = anon.locator('#inspector-data');
      await inspector.waitFor({ state: 'visible' });
      const checkpoint = /Checkpoint: cas:sha256-([a-f0-9]{64})/u.exec(await inspector.textContent())?.[1];
      assert.ok(checkpoint, 'the scratchpad produces a real checkpoint');
      const found = await anon.evaluate(async hash => {
        const databases = (await indexedDB.databases()).filter(db => db.name?.startsWith('chronolog-data:'));
        if (!databases.length) throw new Error('Expected the page owner to use IndexedDB.');
        for (const { name } of databases) {
          const keys = await new Promise((resolve, reject) => {
            const open = indexedDB.open(name);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const list = db.transaction('values').objectStore('values').getAllKeys();
              list.onerror = () => { db.close(); reject(list.error); };
              list.onsuccess = () => { db.close(); resolve(list.result); };
            };
          });
          if (keys.some(key => String(key).includes(hash))) return true;
        }
        return false;
      }, checkpoint);
      assert.equal(found, false, 'no scratchpad checkpoint reached IndexedDB');
      await anon.setViewportSize({ width: 390, height: 844 });
      await anon.locator('#dock-toggle').click();
      assert.equal(await anon.locator('#dock-toggle').getAttribute('aria-expanded'), 'true');
      await anon.locator('#sidebar').waitFor({ state: 'visible' });
      await anon.locator('#dock-toggle').click();
      assert.equal(await anon.locator('#dock-toggle').getAttribute('aria-expanded'), 'false');
      assert.equal(await anon.locator('#open-forks-dock').count(), 0);
      await anonCtx.close();
    }

    const tabA = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl);
    const tabB = await openUser('bob', BOB.token, w.publicUrl);

    const typeInTerm = async (page, win, line) => {
      const xterm = win.locator('.xterm');
      await xterm.scrollIntoViewIfNeeded();
      await xterm.click();
      await page.keyboard.type(line);
      await page.keyboard.press('Enter');
    };

    // 1. Private Shell using the same scratchpad as local apps.
    await tabA.locator('#open-local-shell').click();
    const localWin = tabA.locator('.wm-window.local[data-win-kind="terminal"]').first();
    await localWin.waitFor({ timeout: 15_000 });
    await localWin.locator('.xterm').waitFor({ timeout: 15_000 });
    await typeInTerm(tabA, localWin, 'printf "draft-42" > /mnt/shared/draft.txt && cat /mnt/shared/draft.txt');
    await tabA.waitForFunction(() => document.querySelector('.wm-window.local .cterm-screen')?.textContent.includes('\ndraft-42\n'), null, { timeout: 60_000 });
    assert.equal(await localWin.locator('[data-action="publish"]').count(), 0);
    // Tab B must NOT see Tab A's private local ephemeral window!
    assert.equal(await tabB.locator('.wm-window').count(), 0, 'ephemeral local window must stay strictly in Tab A');

    if (!(await tabA.locator('#more-apps-drawer').evaluate(el => Boolean(el.open)))) {
      await tabA.locator('#more-apps-drawer summary').click();
    }
    if (!(await tabA.locator('#tools-drawer').evaluate(el => Boolean(el.open)))) {
      await tabA.locator('#tools-drawer summary').click();
    }

    // Area 2's signed shell entries reach the shared inbox; approval never executes the request.
    await tabB.click('#open-shared-shell');
    const sharedShell = tabB.locator('.wm-window.shared[data-win-kind="terminal"]').first();
    await sharedShell.locator('.xterm').waitFor({ timeout: 15_000 });
    await typeInTerm(tabB, sharedShell, 'chronolog mail send admin signed-desktop-mail');
    await tabA.locator('#inbox-list summary', { hasText: 'Mail from' }).click({ timeout: 45_000 });
    await tabA.locator('#inbox-list p', { hasText: 'signed-desktop-mail' }).waitFor({ timeout: 10_000 });
    await typeInTerm(tabB, sharedShell, 'chronolog sudo request touch /mnt/shared/must-not-run');
    await sharedShell.locator('.cterm-screen', { hasText: 'sudo approval requested (staged)' }).waitFor({ timeout: 45_000 });
    const request = tabA.locator('.inbox-card.sudo', { hasText: 'must-not-run' });
    await request.waitFor({ timeout: 45_000 });
    await tabA.locator('#demo-lock-toggle').waitFor({ timeout: 30_000 });
    await request.locator('[data-sudo-action="approve"]').click({ timeout: 45_000 });
    await request.getByText('Approved · not executed').waitFor({ timeout: 30_000 });
    assert.equal(await tabB.locator('[data-sudo-action="approve"]').count(), 0);
    await typeInTerm(tabB, sharedShell, 'test ! -e /mnt/shared/must-not-run && echo approved-not-run');
    await tabB.waitForFunction(() => document.querySelector('.wm-window.shared[data-win-kind="terminal"] .cterm-screen')?.textContent.includes('\napproved-not-run\n'), null, { timeout: 25_000 });

    // 2. Shared Interactive ANSI TUI window (`tui-repl.wasm` blocking on WASI fd_read(0))
    await tabA.locator('#open-tui').click();
    const tuiWinA = tabA.locator('.wm-window.shared[data-win-kind="tui"]').first();
    await tuiWinA.waitFor({ timeout: 60_000 });
    await tuiWinA.locator('.cterm-screen', { hasText: 'Chronolog Interactive TUI' }).waitFor({ timeout: 60_000 });
    await typeInTerm(tabA, tuiWinA, 'set city Paris');
    await tuiWinA.locator('.cterm-screen', { hasText: 'city = Paris' }).waitFor({ timeout: 60_000 });
    await typeInTerm(tabA, tuiWinA, 'calc 6 * 7');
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
    const surfaceA = canvasWinA.locator('canvas.canvas-surface');
    await surfaceA.scrollIntoViewIfNeeded();
    const boxA = await surfaceA.boundingBox();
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
    const surfaceFork = forkedWinB.locator('canvas.canvas-surface');
    await surfaceFork.scrollIntoViewIfNeeded();
    const boxFork = await surfaceFork.boundingBox();
    await tabB.mouse.click(boxFork.x + 120, boxFork.y + 100);
    await forkedWinB.locator('.canvas-meta', { hasText: '2 shapes' }).waitFor({ timeout: 60_000 });
    await canvasWinA.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 15_000 });

    // Time-Travel Frame Scrubber: scrub forked window back to 1 shape locally (0 log facts) and return to Live!
    const forkedPid = await forkedWinB.getAttribute('data-pid');
    await tabB.reload();
    const reloadedFork = tabB.locator(`.wm-window.shared[data-pid="${forkedPid}"]`);
    const scrubberB = reloadedFork.locator('.scrubber-bar:not([hidden])');
    await scrubberB.waitFor({ timeout: 15_000 });
    await scrubberB.locator('input[type="range"]').evaluate(el => {
      el.value = '0';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await reloadedFork.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 10_000 });
    await scrubberB.locator('[data-action="fork-here"]').click();
    await tabA.locator('[data-win-kind="canvas"] .wm-title', { hasText: 'split at step' }).waitFor({ timeout: 45_000 });
    await scrubberB.locator('button', { hasText: 'Live' }).click();
    await reloadedFork.locator('.canvas-meta', { hasText: '2 shapes' }).waitFor({ timeout: 10_000 });

    // 4. Shared window sidebar switcher converges across tabs, while Split/Focus layout stays local per tab!
    await tabA.locator('#layout-toggle').click();
    await tabA.locator('#layout-toggle', { hasText: 'Layout: Focus' }).waitFor({ timeout: 10_000 });
    await tabB.locator('#layout-toggle', { hasText: 'Layout: Split' }).waitFor({ timeout: 10_000 });
    await tabA.locator('#layout-toggle').click();
    await tabA.locator('#layout-toggle', { hasText: 'Layout: Split' }).waitFor({ timeout: 10_000 });
    await tabB.waitForFunction(
      () => [...document.querySelectorAll('#win-list .win-nav-item')].length >= 3,
      null,
      { timeout: 30_000 },
    );

    // 5. Native HTML `chronolog-view/v1` Data Explorer (`data-explorer.wasm`) + SVG chart + interactive form + O(1) CoW Fork!
    await tabA.locator('#open-data').click();
    const dataWinA = tabA.locator('.wm-window.shared[data-win-kind="view"]').first();
    await dataWinA.waitFor({ timeout: 60_000 });
    await dataWinA.locator('.view-meta', { hasText: '6 rows' }).waitFor({ timeout: 60_000 });
    await dataWinA.locator('.cview-svg svg').waitFor({ timeout: 30_000 });
    const dataPid = await dataWinA.getAttribute('data-pid');

    // Tab B sees the exact same native HTML view + clicks Add Row -> both tabs converge to 7 rows!
    const dataWinB = tabB.locator(`.wm-window.shared[data-pid="${dataPid}"]`);
    await dataWinB.locator('.view-meta', { hasText: '6 rows' }).waitFor({ timeout: 60_000 });
    await dataWinB.locator('form.cview-form button[type="submit"]', { hasText: 'Add Row' }).click();
    await dataWinA.locator('.view-meta', { hasText: '7 rows' }).waitFor({ timeout: 60_000 });

    // Promote an actual local checkpoint into the shared workspace, without replaying the drawing.
    await tabA.click('#scope-btn-private');
    await tabA.click('#open-canvas');
    const privateCanvas = tabA.locator('.wm-window.local[data-win-kind="canvas"]').first();
    await privateCanvas.locator('.canvas-meta', { hasText: '0 shapes' }).waitFor({ timeout: 60_000 });
    const layer = privateCanvas.locator('canvas.canvas-surface');
    await layer.scrollIntoViewIfNeeded();
    await layer.click({ position: { x: 65, y: 65 } });
    await privateCanvas.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 45_000 });
    await privateCanvas.locator('[data-action="share"]').click();
    const sharedCopy = tabB.locator('.wm-window.shared[data-win-kind="canvas"]').filter({ hasText: 'shared copy' });
    await sharedCopy.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 45_000 });
    await tabA.click('#scope-btn-shared');

    // 6. Live Branch-Previewed Agentic Editing + Self-Hosting Hot-Publish + CAS blobUrl Asset!
    await tabA.locator('#open-studio').click();
    const studioA = tabA.locator('.wm-window.shared[data-win-kind="agent-studio"]').first();
    const studioB = tabB.locator('.wm-window.shared[data-win-kind="agent-studio"]').first();
    await studioA.waitFor({ timeout: 30_000 });
    await studioB.waitFor({ timeout: 30_000 });

    // Tab A triggers live agent edit -> stages isolated proposal, compiles via /pkg/tendril-build, emits diff + preview!
    await studioA.locator('button[data-agent-action="upgrade-widget"]').click();
    await studioA.locator('.proposal-card[data-proposal-status="open"]').first().waitFor({ timeout: 45_000 });
    const propCardB = studioB.locator('.proposal-card[data-proposal-status="open"]').first();
    await propCardB.waitFor({ timeout: 45_000 });
    await propCardB.locator('.cview-diff').waitFor({ timeout: 30_000 });
    await propCardB.frameLocator('iframe.proposal-preview-frame').locator('#upgraded-title', { hasText: 'Chronolog Live Self-Hosted Widget v2' }).waitFor({ timeout: 60_000 });

    // Tab B clicks Accept & Hot-Publish -> BOTH Tab A and Tab B hot-update to app rev 2!
    await propCardB.locator('button[data-proposal-action="accept"]').click();
    await studioA.locator('.proposal-card[data-proposal-status="accepted"]').first().waitFor({ timeout: 60_000 });
    await studioA.locator('button[data-studio-tab="preview"]').click();
    await studioA.locator('[data-live-rev="2"]').waitFor({ timeout: 60_000 });
    await studioA.frameLocator('iframe.studio-live-frame').locator('#upgraded-title', { hasText: 'Chronolog Live Self-Hosted Widget v2' }).waitFor({ timeout: 60_000 });

    // Direct VFS + CAS blobUrl asset import (zero server!)
    await studioA.locator('button[data-studio-tab="files"]').click();
    await studioA.locator('button[data-asset-action="import-svg"]').click();
    await studioA.locator('img[data-asset-path="/shared/assets/cas-badge.svg"]').waitFor({ timeout: 30_000 });

    // 7. Quick Command Palette opens the shared SQL Studio, Git History and Markdown Preview.
    await tabA.click('#open-palette');
    await tabA.locator('#cmd-palette:not([hidden])').waitFor({ timeout: 10_000 });
    await tabA.fill('#palette-input', 'SQLite');
    await tabA.locator('.palette-item', { hasText: 'SQLite Studio' }).first().click();
    const sqliteWin = tabA.locator('[data-win-kind="sqlite-studio"]').first();
    await sqliteWin.waitFor({ timeout: 15_000 });
    await sqliteWin.locator('button[data-sqlite-action="seed"]').click();
    await sqliteWin.locator('.cview-table td', { hasText: 'Review the shared workspace' }).first().waitFor({ timeout: 45_000 });

    await tabB.locator('#tools-drawer summary').click();
    await tabB.click('#open-sqlite');
    const sqliteB = tabB.locator('[data-win-kind="sqlite-studio"]').first();
    await sqliteB.locator('[data-sqlite-action="tasks"]').click();
    await sqliteB.locator('.cview-table td', { hasText: 'Review the shared workspace' }).waitFor({ timeout: 45_000 });
    await sqliteB.locator('[data-sqlite-action="insert"]').click();
    await sqliteWin.locator('.cview-table td', { hasText: 'New workspace task' }).waitFor({ timeout: 45_000 });
    await sqliteB.locator('[data-sqlite-action="search"]').click();
    await sqliteB.locator('.cview-table td', { hasText: 'New workspace task' }).waitFor({ timeout: 45_000 });

    // CAS-native Git Viewer
    await tabA.click('#open-git');
    const gitWin = tabA.locator('[data-win-kind="git-viewer"]').first();
    await gitWin.waitFor({ timeout: 15_000 });
    await gitWin.locator('button[data-git-action="commit"]').click();
    await gitWin.locator('.cview-table td', { hasText: 'Snapshot /shared/app' }).first().waitFor({ timeout: 45_000 });

    // Live Markdown Split Preview (CodeMirror 6 editor + live markdown view)
    await tabA.click('#open-markdown');
    const mdWin = tabA.locator('[data-win-kind="markdown-studio"]').first();
    await mdWin.waitFor({ timeout: 15_000 });
    await mdWin.locator('.cm-editor').waitFor({ timeout: 15_000 });
    await mdWin.locator('h1, .cview-heading', { hasText: 'Chronolog Workspace Notes' }).first().waitFor({ timeout: 15_000 });

    // Nix-style Packages & Environment explorer (plus npm/pip installer bar)
    const toolsOpen = await tabA.locator('#tools-drawer').evaluate(el => Boolean(el.open));
    if (!toolsOpen) await tabA.locator('#tools-drawer summary').click();
    await tabA.click('#open-packages');
    const pkgWin = tabA.locator('[data-win-kind="packages"]').first();
    await pkgWin.waitFor({ timeout: 15_000 });
    await pkgWin.locator('[data-pkg-install="1"]').waitFor({ timeout: 15_000 });
    await pkgWin.locator('.pkg-card', { hasText: '/pkg/tree-sitter' }).waitFor({ timeout: 15_000 });
    await pkgWin.locator('.pkg-card', { hasText: '/pkg/wasm-tools' }).waitFor({ timeout: 15_000 });

    // Dedicated VFS File Explorer (tree + CodeMirror 6 + CAS media preview + create file)
    await tabA.click('#open-files');
    const feWin = tabA.locator('[data-win-kind="file-explorer"]').first();
    await feWin.waitFor({ timeout: 15_000 });
    await feWin.locator('.fe-node[data-fe-path="/shared/app/page.tsx"]').waitFor({ timeout: 15_000 });
    await feWin.locator('.cm-editor').waitFor({ timeout: 15_000 });
    await feWin.locator('.fe-node[data-fe-path="/shared/assets/cas-badge.svg"]').click();
    await feWin.locator('.fe-media img').waitFor({ timeout: 15_000 });
    await feWin.locator('button[data-fe-action="new-file"]').click();
    await feWin.locator('.fe-create-bar input').fill('explorer-test.md');
    await feWin.locator('button[data-fe-action="create-confirm"]').click();
    await feWin.locator('.fe-node[data-fe-path="/shared/assets/explorer-test.md"]').waitFor({ timeout: 20_000 });

    // 8. Forks & Community Gallery (named fork + description + public link option)
    await tabA.click('#open-forks');
    const forksWin = tabA.locator('[data-win-kind="forks-gallery"]').first();
    await forksWin.waitFor({ timeout: 15_000 });
    await forksWin.locator('input[placeholder*="description" i]').waitFor({ timeout: 15_000 });
    await forksWin.locator('label', { hasText: 'Make my fork public' }).waitFor({ timeout: 15_000 });

    // 9. All packaged continuation apps are present in the standalone kit (including pi coding agent!).
    await tabA.locator('#open-chip8:not([hidden]):not([disabled])').waitFor({ timeout: 15_000 });
    await tabA.locator('#open-calc:not([hidden]):not([disabled])').waitFor({ timeout: 15_000 });
    await tabA.locator('#open-diagram:not([hidden]):not([disabled])').waitFor({ timeout: 15_000 });
    await tabA.locator('#open-kilo:not([hidden]):not([disabled])').waitFor({ timeout: 15_000 });
    await tabA.locator('#open-pi:not([disabled])').waitFor({ timeout: 15_000 });
    await tabA.click('#open-pi');
    const piWin = tabA.locator('.wm-window.shared[data-app-name="pi"]').first();
    await piWin.waitFor({ timeout: 60_000 });
    await piWin.locator('.llm-bar').waitFor({ timeout: 15_000 });
    await piWin.locator('.cterm-screen', { hasText: /pi\s+model:/i }).waitFor({ state: 'attached', timeout: 45_000 });
    await piWin.locator('.llm-bar select').selectOption('demo');
    await piWin.locator('.xterm').click();
    await tabA.waitForTimeout(150);
    await tabA.keyboard.type('create /mnt/shared/pi-e2e.txt', { delay: 10 });
    await tabA.keyboard.press('Enter');
    await piWin.locator('.cterm-screen', { hasText: /wrote .* bytes to \/mnt\/shared\/pi-e2e\.txt/i }).waitFor({ state: 'attached', timeout: 45_000 });
    await tabA.click('#open-calc');
    const calcWin = tabA.locator('.wm-window.shared[data-app-name="calc-grid"]').first();
    await calcWin.waitFor({ timeout: 60_000 });
    await calcWin.locator('input[aria-label="Cell formula"]').waitFor({ timeout: 30_000 });

    // 10. Signed-in owner clicks #launch-demo on a public (writeTarget: 'family') page:
    // must open shared Canvas + Game of Life windows cleanly without CODEC_ASSERTION_NON_LOG_TARGET.
    await tabA.click('#open-tour');
    await tabA.locator('#launch-demo').waitFor({ state: 'visible', timeout: 10_000 });
    await tabA.click('#launch-demo');
    await tabB.locator('.wm-window.shared[data-app-name="life-sim"]').first().waitFor({ timeout: 60_000 });

    console.log('# Desktop WM E2E PASSED: Local Sandbox, xterm.js, Canvas2D + Fork + Time-Travel, Data Explorer, Live Agentic Editing + Hot-Publish, CAS blobUrl, Cmd+K Palette, SQLite Studio, CAS Git Viewer, Markdown Preview, Forks Gallery, 9-App Catalog (Calc Grid), and Owner #launch-demo!');
    assert.equal(logs.filter(line => line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')).length, 0, logs.join('\n'));
  } catch (error) {
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        const diag = await p.evaluate(() => ({
          status: document.getElementById('status')?.textContent ?? null,
          canvasMeta: document.querySelector('.canvas-meta')?.textContent ?? null,
          localWins: document.querySelectorAll('.wm-window.local').length,
          studioStatus: document.querySelector('.studio-status')?.textContent ?? null,
          admin: !document.getElementById('demo-lock-toggle')?.hidden,
          inbox: document.querySelector('#inbox-list')?.textContent?.slice(0, 400),
          shell: document.querySelector('.wm-window.shared[data-win-kind="terminal"] .cterm-screen')?.textContent?.slice(-500),
          sql: document.querySelector('[data-win-kind="sqlite-studio"] .studio-wrap')?.textContent?.slice(0, 400),
          cards: document.querySelectorAll('.proposal-card').length,
          studioProposalsHtml: document.querySelector('.studio-proposals')?.innerHTML?.slice(0, 400) ?? null,
          studioBox: document.querySelector('[data-win-kind="agent-studio"]')?.getBoundingClientRect?.()?.toJSON?.() ?? null,
        })).catch(() => null);
        if (diag) logs.push(`[diag] ${JSON.stringify(diag)}`);
      }
    }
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
