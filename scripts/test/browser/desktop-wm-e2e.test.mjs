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
import { chromium, expect } from '@playwright/test';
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

const lifeTest = process.env.DESKTOP_LIFE === '1';
const calcTest = process.env.DESKTOP_CALC === '1';
const directTest = process.env.DESKTOP_DIRECT === '1';
const startupTest = process.env.DESKTOP_STARTUP === '1';
const controlsFile = process.env.DESKTOP_CONTROL_APP;
const packageFile=process.env.DESKTOP_PACKAGE;
const studio=process.env.DESKTOP_STUDIO==='1';
const reconcileGui = process.env.DESKTOP_GUI_RECONCILE === '1';
const chatTest = process.env.DESKTOP_CHAT === "1";
const piTest = process.env.DESKTOP_PI === '1';
const shellTest = process.env.DESKTOP_SHELL === '1';
const dungeon = process.env.DESKTOP_DUNGEON === '1';
// Two visitors without accounts on a write-anonymous page: shared by default, links, Invite
const anonTest = process.env.DESKTOP_ANON === '1';
const coop = !startupTest && !anonTest && (lifeTest || calcTest || directTest || dungeon || shellTest || piTest || !!controlsFile || chatTest || studio || reconcileGui || process.env.DESKTOP_COOP === '1' || !!packageFile);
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

// The app drawer and the Welcome window stay closed until opened, as on a desktop.
async function inDrawer(page, selector) {
  if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').click();
  return page.locator(selector);
}
async function launch(page, selector, options) {
  await (await inDrawer(page, selector)).click(options);
}
async function inWelcome(page, selector) {
  if (await page.locator('#welcome').isHidden()) await page.locator('#open-tour').click();
  return page.locator(selector);
}

async function chronologArchives() {
  const out = {};
  for (const [role, name] of [['session', 'peer-session'], ['authority', 'authority'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    out[role] = join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}${proof.dirty ? "-dirty" : ""}.tgz`);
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
    {
      // These controls are limited to the disposable browser fixture.
      const page = join(app,'templates/desktop/page.mjs');
      const worker = join(app,'templates/desktop/worker.mjs');
      const methods = 'methods: {';
      const code = await readFile(worker,'utf8');
      assert.ok(code.includes(methods));
      await writeFile(worker,code.replace(methods,methods+`
        'fixture.progress': () => ({
          watermarks:['authority','os'].map(domain => app.session.watermarkOf(domain)),
          pending: app.session.pendingCount,
          interrupted: [...app.session.interruptedFolds.keys()],
          online:app.session.online, error:app.status.syncError ?? null, writer:app.status.canAuthor,
        }),`));
      const marker = 'session = attachment.session;';
      const source = await readFile(page, 'utf8');
      assert.ok(source.includes(marker));
      let fixture = source.replace(marker,marker + `
        window.fixtureWrite=(path,text)=>os.file(path).writeText(text);
        window.fixtureKey = session.publicKeyHex;
        window.fixtureProgress = async () => ({canWrite:canWrite(),...await session.extensions.call('fixture.progress',[])});
        window.fixtureOperations = [];
        window.fixtureNotices = [];
        new MutationObserver(list=>{
          for(const {target} of list) {
            if (target.matches?.('.wm-sync-pill') && target.textContent && window.fixtureNotices.at(-1)!==target.textContent) {
              window.fixtureNotices.push(target.textContent);
              if(window.fixtureNotices.length>12)window.fixtureNotices.shift();
            }
          }
        }).observe(document.body,{childList:true,subtree:true});

        window.fixtureFile=async path=>{const view=await session.readView();try{return await view.query('vfs',{query:'readRange',arguments:{path,encoding:'utf8'}})}finally{view.release?.()}};
        window.fixtureAdmit = principalHex => session.admitMember({principalHex,role:'writer'});
        window.fixtureReader = () => session.isReader();
        window.fixtureWriter = () => session.can('write');
      `);
      if (dungeon) {
        // Match existing public rooms whose WM predates the OS domain.
        const domain = join(app,'templates/desktop/domain.mjs');
        const text = await readFile(domain,'utf8');
        assert.ok(text.includes("module: 'app/wm', domain: 'os'"));
        await writeFile(domain,text.replace("module: 'app/wm', domain: 'os'", "module: 'app/wm'"));
      }
      if (controlsFile) {
        const catalog = join(app,'templates/desktop/gui-catalog.mjs');
        await cp(controlsFile,join(app,'templates/desktop/offline-form.json'));
        await writeFile(catalog,(await readFile(catalog,'utf8')) +
          "\ncatalog.push({id:'offline-form',title:'Sum',runtime:'controls',project:'json'});\n");
      }
      if (controlsFile || reconcileGui || packageFile) {
        const guiMarker = 'gui = sharedGui({os,session,tabId';
        assert.ok(fixture.includes(guiMarker));
        fixture = fixture.replace(guiMarker, `
          let guiGate;
          window.fixtureGuiHold = () => {
            window.fixtureGuiQueued = false;
            guiGate = new Promise(resolve => { window.fixtureGuiRelease = resolve; });
          };
          const guiSession = {
            identity:session.identity, extensions:session.extensions, readView:(...args)=>session.readView(...args),
            async submit(update) {
            window.fixtureLastGuiUpdate = update;
            if (guiGate) {
              const gate = guiGate;
              guiGate = null;
              window.fixtureGuiQueued = true;
              await gate;
            }
            const op = await session.submit(update);
            window.fixtureOperations.push(op);
            return op;
          }};
          gui = sharedGui({os,session:guiSession,tabId`);
      }
      await writeFile(page,fixture);
    }
    const setupText = await readFile(join(app, 'setup.mjs'), 'utf8');
    await writeFile(join(app, 'setup.mjs'), setupText.replace('console.error(`${error.code??error.name}: ${error.message}`)', 'console.error(error?.stack ?? error)'));
    const pack = async name => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]));
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    if (process.env.DESKTOP_TEST_SESSION) chronolog.session = process.env.DESKTOP_TEST_SESSION;
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.authority, chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    // Large Desktop bootstrap uploads can exhaust the local host's write
    // budget. Respect explicit pre-admission backpressure on setup requests.
    const setupPreload=join(directory,'setup-network.mjs');
    await writeFile(setupPreload, (await readFile(preload,'utf8'))+`
const send=globalThis.fetch;
globalThis.fetch=async(...args)=>{
  for(let n=0;;n++){
    const response=await send(...args);
    if(response.status!==429 || n>=5 || args[0] instanceof Request || args[1]?.body instanceof ReadableStream)return response;
    const wait=Number(response.headers.get('Retry-After'));
    if(!Number.isFinite(wait)||wait<1||wait>180)return response;
    await response.body?.cancel();
    await new Promise(resolve=>setTimeout(resolve,wait*1000));
  }
};
`);
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', setupPreload, ...args]));
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'desktop-pilot']);
    const page = await node([join(app, 'setup.mjs'), 'new', 'desktop', '--template', 'desktop', '--name', 'Chronolog Desktop', '--icon', '🖥️']);
    await node([join(app, 'setup.mjs'), 'init', 'desktop', '--access', anonTest ? 'write-anonymous' : 'write']);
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

const scenarioName = [
  [lifeTest, 'Life reconnect and writer handoff'],
  [calcTest, 'Calc draft preservation across shared changes'],
  [directTest, 'Direct desktop previews, durable edits and reconnect'],
  [startupTest, 'Desktop private startup, verified handoff and unavailable workspace'],
  [anonTest, 'Desktop anonymous collaboration, links, Invite and closing'],
  [dungeon, 'Shared dungeon on a split-domain desktop'],
  [shellTest, 'Shared shell across two browsers'],
  [piTest, 'Desktop agent connection and shared Pi terminal'],
  [controlsFile, 'Desktop unmodified Wasm control app'],
  [chatTest, 'Desktop room, two peers and reviewed assistant files'],
  [studio, 'Desktop studios, shared edits and private history'],
  [reconcileGui, 'Desktop GUI reconciliation and durable conflict recovery'],
  [packageFile, 'Desktop package installation, own-browser steps and recovery'],
  [coop, 'Desktop WM E2E co-op, admission, replay and disconnect'],
  [true, 'Desktop WM E2E local shell, multiplayer TUI and Canvas, fork and Oxc builder'],
].find(([enabled]) => enabled)[1];

test(scenarioName, { timeout: 420_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tdesktop-'));
  let w, browser, agent;
  const contexts = [];
  const logs = [];
  const assertHealthy = () => assert.deepEqual(logs.filter(line =>
    line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')), []);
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
        p.on('crash', () => logs.push('[browser:pageerror] renderer crashed'));
        p.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
      });
      await ctx.addCookies([{ name: '__Host-tendriller', value: token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
      if (directTest) await ctx.addInitScript(()=>{
        // Observe native sends without introducing a second transport: group signals ride the
        // peer links' live lane
        window.peerTraffic = {sent:0, live:0};
        const send = RTCDataChannel.prototype.send;
        RTCDataChannel.prototype.send = function(data) {
          const result = send.call(this,data);
          window.peerTraffic.sent++;
          if (this.label === 'chronolog.live') window.peerTraffic.live++;
          return result;
        };
      });
      const tab = await ctx.newPage();
      if(chatTest){
        await tab.route('**/_tendril/agents/cloud',async route=>{
          if(route.request().method()==='GET')return route.fulfill({json:{available:true}});
          const {requestId,text}=route.request().postDataJSON();
          cloudCalls.push({name,text});
          await route.fulfill({json:{requestId,answer:'Here is a short Python example.',file:{name:'hello.py',content:'print(42)'}}});
        });
      }
      ctx.on('response', r=>{
        if(r.status()===429) logs.push('['+name+':backpressure] '+new URL(r.url()).pathname.split('/').pop()+' '+r.headers()['retry-after']);
      });
      await tab.goto(url);
      await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      await tab.locator('#status a', { hasText: 'Sign in' }).click();
      await chooseSeparateAccess(tab);
      await tab.waitForFunction(() => (
        !document.querySelector('#status a') &&
        document.getElementById('app-scope')?.value === 'shared' &&
        document.getElementById('open-tui')?.disabled === false &&
        document.getElementById('open-canvas')?.disabled === false &&
        document.getElementById('open-data')?.disabled === false
      ), null, { timeout: 90_000 });
      return tab;
    };

    if (anonTest) {
      await checkAnonymous(browser, w, contexts, logs);
      assertHealthy();
      return;
    }

    if (coop) {
      // Early returns in individual flows must still fail on either peer's crash.
      const owner = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl);
      const visitor = await openUser('bob', BOB.token, w.publicUrl);
      const keys = await Promise.all([owner,visitor].map(page=>page.evaluate(()=>window.fixtureKey)));
      for (const key of keys) assert.ok(key,'missing signed browser identity');
      assert.notEqual(...keys);
      await exercisePeers(owner,visitor);
      assertHealthy();
      return;
    }

    // 0. Zero-sign-in Local Sandbox proof: an anonymous visitor opens Canvas Paint, draws, and O(1) Forks with 0 log writes!
    {
      const anonCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      contexts.push(anonCtx);
      anonCtx.on('page', p => {
        p.on('crash', () => logs.push('[browser:pageerror] renderer crashed'));
        p.on('pageerror', e => logs.push(`[anon:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[anon:console] ${m.text()}`); });
      });
      const anon = await anonCtx.newPage();
      const writes = [];
      anon.on('request', request => {
        if (/\/_tendril\/log\/submitEntr(?:y|ies)$/u.test(new URL(request.url()).pathname)) writes.push(request.url());
      });
      let releaseConfiguration;
      const configurationGate = new Promise(resolve => { releaseConfiguration = resolve; });
      const holdConfiguration = async route => {
        await configurationGate;
        await route.continue();
      };
      await anon.route('**/configuration.json', holdConfiguration);
      try {
        await anon.goto(w.publicUrl, { waitUntil: 'domcontentloaded' });
        await anon.waitForFunction(() => performance.getEntriesByName('desktop.interactive').length === 1);
        await (await inWelcome(anon, '#try-history')).click();
        const privateApp = anon.locator('.wm-window.local[data-local-app="fifteen"]');
        await privateApp.waitFor();
        await anon.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(mark => mark.detail.id === 'fifteen'));
        const iframe = privateApp.locator('iframe');
        const puzzle = await (await iframe.elementHandle()).contentFrame();
        const canvas = puzzle.locator('#puzzlecanvas');
        // "Rewind it yourself" opens Fifteen with three recorded moves (desktop-scenes.mjs)
        await expect(privateApp.locator('.local-history output')).toHaveText('4 / 4', { timeout: 30_000 });
        const original = await canvas.evaluate(surface => surface.toDataURL());
        await puzzle.locator('#new').click();
        await puzzle.waitForFunction(previous => document.querySelector('#puzzlecanvas').toDataURL() !== previous, original);
        await expect(privateApp.locator('.local-history output')).toHaveText('5 / 5');
        await iframe.evaluate(frame => { frame.dataset.startupFrame = 'unchanged'; });
        assert.equal(await anon.locator('.wm-window.shared').count(), 0);
        assert.equal(await anon.locator('#scope-btn-shared').isDisabled(), true);
        await launch(anon, '#open-local-shell');
        await launch(anon, '#open-local-shell');
        await expect(anon.locator('#status')).toContainText('1 queued');
        assert.equal(await anon.locator('.wm-window[data-win-kind="terminal"]').count(), 0);
        assert.equal(writes.length, 0);
      } finally {
        releaseConfiguration();
      }
      await anon.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      const privateApp = anon.locator('.wm-window.local[data-local-app="fifteen"]');
      await expect(privateApp.locator('iframe[data-startup-frame="unchanged"]')).toHaveCount(1);
      await expect(privateApp.locator('.local-history output')).toHaveText('5 / 5');
      const queuedShell = anon.locator('.wm-window.local[data-win-kind="terminal"]');
      await queuedShell.locator('.xterm').waitFor();
      await expect(queuedShell).toHaveCount(1);
      await queuedShell.locator('[data-action="close"]').click();
      const savedCopy = (await privateApp.getAttribute('data-win-id')).slice('local-app-'.length);
      await privateApp.locator('[data-action="close"]').click();
      if (startupTest) {
        // The first tab warms the page's offline Service Worker once it is ready; a page it
        // controls gets configuration.json from it, past this page's route. Retire it first:
        // an unregistered worker controls no new navigation.
        await anon.evaluate(async () => {
          for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
        });
        const unavailable = await anonCtx.newPage();
        let rejectConfiguration;
        const rejectGate = new Promise(resolve => { rejectConfiguration = resolve; });
        await unavailable.route('**/configuration.json', async route => {
          await rejectGate;
          await route.fulfill({status: 404});
        });
        try {
          await unavailable.goto(w.publicUrl, {waitUntil: 'domcontentloaded'});
          await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.interactive').length === 1);
          await launch(unavailable, '#open-local-shell');
          await expect(unavailable.locator('#status')).toContainText('1 queued');
        } finally {
          rejectConfiguration();
        }
        await expect(unavailable.locator('#status')).toContainText('workspace unavailable · queued launches cancelled');
        assert.equal(await unavailable.locator('.wm-window[data-win-kind="terminal"]').count(), 0);
        await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.app-cached').some(mark => mark.detail.id === 'fifteen'));
        await (await inWelcome(unavailable, '#try-history')).click();
        await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(mark => mark.detail.id === 'fifteen' && mark.detail.cached));
        await expect(unavailable.locator('.wm-window.local[data-local-app="fifteen"]')).toHaveCount(1);
        await expect(unavailable.locator('#scope-btn-shared')).toBeDisabled();
        assert.equal(await unavailable.evaluate(() => performance.getEntriesByName('desktop.session-ready').length), 0);
        await (await inDrawer(unavailable, `[data-resume="${savedCopy}"]`)).click();
        const restored = unavailable.locator(`[data-win-id="local-app-${savedCopy}"]`);
        await expect(restored.locator('.local-history output')).toHaveText('5 / 5');
        await restored.locator('iframe:not([inert])').waitFor();
        assertHealthy();
        return;
      }
      await anon.locator('#room-pill.local', { hasText: 'Private sandbox' }).waitFor({ timeout: 15_000 });
      await (await inWelcome(anon, '.tour-hero h2')).waitFor();
      await anon.locator('.tour-hero h2', { hasText: 'Share a running computer. Rewind it. Fork it.' }).waitFor({ timeout: 15_000 });
      await anon.locator('#launch-demo').waitFor({ timeout: 15_000 });
      await anon.waitForFunction(() => document.getElementById('open-canvas')?.disabled === false, null, { timeout: 60_000 });
      // The primary scene for a visitor who cannot write here: a private terminal runs the example
      // program from this browser's own copy, with no shared writes
      await anon.locator('#launch-demo').click();
      await anon.locator('.wm-window.local[data-win-kind="terminal"] .cterm-screen', { hasText: '48 passed · 2 failed' })
        .waitFor({ state: 'attached', timeout: 60_000 });
      assert.equal(await anon.locator('.wm-window.shared').count(), 0);
      // Close demo windows so the remaining single-canvas drawing & fork proof starts clean.
      while (await anon.locator('.wm-window:not([hidden]) button[data-action="close"]').count() > 0) {
        await anon.locator('.wm-window:not([hidden]) button[data-action="close"]').first().click();
      }
      await launch(anon, '#open-canvas');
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
      await anon.locator('#sb-settings').click();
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
    await launch(tabA, '#open-local-shell');
    const localWin = tabA.locator('.wm-window.local[data-win-kind="terminal"]').first();
    await localWin.waitFor({ timeout: 15_000 });
    await localWin.locator('.xterm').waitFor({ timeout: 15_000 });
    await typeInTerm(tabA, localWin, 'printf "draft-42" > /mnt/shared/draft.txt && cat /mnt/shared/draft.txt');
    await tabA.waitForFunction(() => document.querySelector('.wm-window.local .cterm-screen')?.textContent.includes('\ndraft-42\n'), null, { timeout: 60_000 });
    assert.equal(await localWin.locator('[data-action="publish"]').count(), 0);
    // Tab B must NOT see Tab A's private local ephemeral window!
    assert.equal(await tabB.locator('.wm-window').count(), 0, 'ephemeral local window must stay strictly in Tab A');


    await launch(tabB, '#open-shared-shell');
    const sharedShell = tabB.locator('.wm-window.shared[data-win-kind="terminal"]').first();
    await sharedShell.locator('.xterm').waitFor({ timeout: 15_000 });

    // 2. Shared Interactive ANSI TUI window (`tui-repl.wasm` blocking on WASI fd_read(0))
    await launch(tabA, '#open-tui');
    const tuiWinA = tabA.locator('.wm-window.shared[data-win-kind="tui"]').first();
    await tuiWinA.waitFor({ timeout: 60_000 });
    await tuiWinA.locator('.cterm-screen', { hasText: 'Chronolog Interactive TUI' }).waitFor({ timeout: 60_000 });
    await typeInTerm(tabA, tuiWinA, 'set city Paris');
    await tuiWinA.locator('.cterm-screen', { hasText: 'city = Paris' }).waitFor({ timeout: 60_000 });
    await typeInTerm(tabA, tuiWinA, 'calc 6 * 7');
    // Another member's shell input moves the shared process and file topics
    // while this input settles. Input refused only for that is planned again.
    await typeInTerm(tabB, sharedShell, 'echo concurrent-42');
    await tuiWinA.locator('.cterm-screen', { hasText: '= 42' }).waitFor({ timeout: 60_000 });
    // Tab B automatically converges the exact shared TUI window and output!
    const tuiWinB = tabB.locator('.wm-window.shared[data-win-kind="tui"]').first();
    await tuiWinB.locator('.cterm-screen', { hasText: '= 42' }).waitFor({ timeout: 60_000 });
    await tuiWinB.locator('.cterm-screen', { hasText: 'city = Paris' }).waitFor({ timeout: 15_000 });
    // Tab A's copy of the shell may sit behind other windows: its screen text is still the shared output.
    await tabA.locator('.wm-window.shared[data-win-kind="terminal"] .cterm-screen', { hasText: /\nconcurrent-42\r?\n/u })
      .waitFor({ state: 'attached', timeout: 60_000 });
    // No input is left refused or held for review once both have settled.
    await tuiWinA.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 30_000 });
    await sharedShell.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 30_000 });

    // 3. Multiplayer Canvas2D Display-List Wasm App (`canvas-paint.wasm`) + 1-click O(1) CoW Fork Window!
    await launch(tabA, '#open-canvas');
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

    await canvasWinA.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 15_000 });

    // A signed-in guest can see the settled drawing. Forking it requires room writer access.
    const forkButton = canvasWinB.locator('button[data-action="fork"]');
    const forkedWinB = tabB.locator(`.wm-window.shared[data-win-kind="canvas"]:not([data-pid="${origPid}"])`).first();
    assert.equal(await tabB.evaluate(() => window.fixtureWriter()), false);
    await forkButton.click();
    await canvasWinB.locator('[data-process-fork-status]', {
      hasText: 'Ask the page owner for writer access to fork this app.',
    }).waitFor({ timeout: 30_000 });
    assert.equal(await forkedWinB.count(), 0);

    const bobKey = await tabB.evaluate(() => window.fixtureKey);
    await tabA.evaluate(key => window.fixtureAdmit(key), bobKey);
    await tabB.waitForFunction(() => window.fixtureWriter(), null, { timeout: 60_000 });
    await forkButton.click();
    await forkedWinB.waitFor({ timeout: 60_000 });
    await forkedWinB.locator('.canvas-meta', { hasText: '1 shape' }).waitFor({ timeout: 60_000 });

    // Draw a second shape in the FORKED window -> forked reaches 2 shapes while original stays at 1 shape!
    const surfaceFork = forkedWinB.locator('canvas.canvas-surface');
    await surfaceFork.scrollIntoViewIfNeeded();
    const boxFork = await surfaceFork.boundingBox();
    await tabB.mouse.click(boxFork.x + 120, boxFork.y + 100);
    await forkedWinB.locator('.canvas-meta', { hasText: '2 shapes' }).waitFor({ timeout: 60_000 });
    // The forked window is usable on provisional state: the stroke shows at once and the
    // pill clears as soon as the debounced stroke is signed into the session (saved, so it
    // survives the reload below). Nothing waits for settlement, and the pill never says so.
    await forkedWinB.locator('.scrubber-bar:not([hidden])').waitFor({ timeout: 15_000 });
    await forkedWinB.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 15_000 });
    assert.ok(!(await tabB.evaluate(() => window.fixtureNotices)).some(text => /settlement/u.test(text)),
      'saved input is never shown as awaiting settlement');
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
    await reloadedFork.locator('.wm-titlebar button[data-action="fork"]', { hasText: 'Fork step' }).click();
    await tabA.locator('[data-win-kind="canvas"] .wm-title', { hasText: 'fork at step' }).waitFor({ timeout: 45_000 });
    await scrubberB.locator('button', { hasText: 'Live' }).click();
    await reloadedFork.locator('.canvas-meta', { hasText: '2 shapes' }).waitFor({ timeout: 10_000 });

    // 4. Shared windows reach the other tab's taskbar, while maximizing stays local per tab!
    await tabA.locator('.wm-window.focused [data-action="maximize"]').click();
    await expect(tabA.locator('#desktop')).toHaveClass(/layout-focus/);
    await expect(tabB.locator('#desktop')).not.toHaveClass(/layout-focus/);
    await tabA.locator('.wm-window.focused [data-action="maximize"]').click();
    await expect(tabA.locator('#desktop')).not.toHaveClass(/layout-focus/);
    await tabB.waitForFunction(
      () => [...document.querySelectorAll('#window-tabs .wtab')].length >= 3,
      null,
      { timeout: 30_000 },
    );

    // 5. Native HTML `chronolog-view/v1` Data Explorer (`data-explorer.wasm`) + SVG chart + interactive form + O(1) CoW Fork!
    await launch(tabA, '#open-data');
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
    await launch(tabA, '#open-canvas');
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

    // 7. Quick Command Palette opens the shared SQL Studio, Git History and Markdown Preview.
    await tabA.click('#open-palette');
    await tabA.locator('#cmd-palette:not([hidden])').waitFor({ timeout: 10_000 });
    await tabA.fill('#palette-input', 'SQLite');
    await tabA.locator('.palette-item', { hasText: 'SQLite Studio' }).first().click();
    const sqliteWin = tabA.locator('[data-win-kind="sqlite-studio"]').first();
    await sqliteWin.waitFor({ timeout: 15_000 });
    await sqliteWin.locator('button[data-sqlite-action="seed"]').click();
    await sqliteWin.locator('.cview-table td', { hasText: 'Review the shared workspace' }).first().waitFor({ timeout: 45_000 });

    await launch(tabB, '#open-sqlite');
    const sqliteB = tabB.locator('[data-win-kind="sqlite-studio"]').first();
    await sqliteB.locator('[data-sqlite-action="tasks"]').click();
    await sqliteB.locator('.cview-table td', { hasText: 'Review the shared workspace' }).waitFor({ timeout: 45_000 });
    await sqliteB.locator('[data-sqlite-action="insert"]').click();
    await sqliteWin.locator('.cview-table td', { hasText: 'New workspace task' }).waitFor({ timeout: 45_000 });
    await sqliteB.locator('[data-sqlite-action="search"]').click();
    await sqliteB.locator('.cview-table td', { hasText: 'New workspace task' }).waitFor({ timeout: 45_000 });

    // CAS-native Git Viewer
    await launch(tabA, '#open-git');
    const gitWin = tabA.locator('[data-win-kind="git-viewer"]').first();
    await gitWin.waitFor({ timeout: 15_000 });
    await gitWin.locator('button[data-git-action="commit"]').click();
    await gitWin.locator('.cview-table td', { hasText: 'Snapshot /shared/app' }).first().waitFor({ timeout: 45_000 });

    // Live Markdown Split Preview (CodeMirror 6 editor + live markdown view)
    await launch(tabA, '#open-markdown');
    const mdWin = tabA.locator('[data-win-kind="markdown-studio"]').first();
    await mdWin.waitFor({ timeout: 15_000 });
    await mdWin.locator('.cm-editor').waitFor({ timeout: 15_000 });
    await mdWin.locator('h1, .cview-heading', { hasText: 'Chronolog Workspace Notes' }).first().waitFor({ timeout: 15_000 });

    // Dedicated VFS File Explorer (tree + CodeMirror 6 + create file)
    await launch(tabA, '#open-files');
    const feWin = tabA.locator('[data-win-kind="file-explorer"]').first();
    await feWin.waitFor({ timeout: 15_000 });
    await feWin.locator('.fe-node[data-fe-path="/shared/app/page.tsx"]').waitFor({ timeout: 15_000 });
    await feWin.locator('.cm-editor').waitFor({ timeout: 15_000 });
    await feWin.locator('button[data-fe-action="new-file"]').click();
    await feWin.locator('.fe-create-bar input').fill('explorer-test.md');
    await feWin.locator('button[data-fe-action="create-confirm"]').click();
    await feWin.locator('.fe-node[data-fe-path="/shared/app/explorer-test.md"]').waitFor({ timeout: 20_000 });

    // 8. Forks & Community Gallery (named fork + description + public link option)
    await launch(tabA, '#open-forks');
    const forksWin = tabA.locator('[data-win-kind="forks-gallery"]').first();
    await forksWin.waitFor({ timeout: 15_000 });
    await forksWin.locator('input[placeholder*="description" i]').waitFor({ timeout: 15_000 });
    const publicForkLabel = forksWin.locator('label', { hasText: 'List as a public fork on this page' });
    await publicForkLabel.waitFor({ timeout: 15_000 });
    const publicForkBox = publicForkLabel.locator('input[type="checkbox"]');
    if (!(await publicForkBox.isChecked())) await publicForkBox.check();
    const anonWriteLabel = forksWin.locator('label', { hasText: 'Allow anonymous shared participation' });
    await anonWriteLabel.waitFor({ timeout: 15_000 });
    assert.equal(await anonWriteLabel.locator('input[type="checkbox"]').isChecked(), true, 'listed public forks must default to anonymous shared participation');

    // 9. All packaged continuation apps are present in the standalone kit (including pi coding agent!).
    await tabA.locator('#open-chip8:not([hidden]):not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await tabA.locator('#open-calc:not([hidden]):not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await tabA.locator('#open-diagram:not([hidden]):not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await tabA.locator('#open-kilo:not([hidden]):not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await checkPi(tabA);
    await launch(tabA, '#open-calc');
    const calcWin = tabA.locator('.wm-window.shared[data-app-name="calc-grid"]').first();
    await calcWin.waitFor({ timeout: 60_000 });
    await calcWin.locator('input[aria-label="Cell formula"]').waitFor({ timeout: 30_000 });

    // 10. Signed-in owner clicks #launch-demo: the fork scene opens a shared terminal that the
    // other browser sees running the seeded program, without CODEC_ASSERTION_NON_LOG_TARGET.
    await (await inWelcome(tabA, '#launch-demo')).click();
    await tabB.locator('.wm-window.shared[data-win-kind="terminal"] .cterm-screen', { hasText: '48 passed · 2 failed' })
      .waitFor({ state: 'attached', timeout: 60_000 });

    console.log('# Desktop WM E2E PASSED: Local Sandbox, xterm.js, Canvas2D + Fork + Time-Travel, Data Explorer, Cmd+K Palette, SQLite Studio, CAS Git Viewer, Markdown Preview, Forks Gallery, 9-App Catalog (Calc Grid), and Owner #launch-demo!');
    assert.equal(logs.filter(line => line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')).length, 0, logs.join('\n'));
  } catch (error) {
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        if (process.env.DESKTOP_EVIDENCE) {
          const label = 'peer-'+contexts.indexOf(ctx)+'-tab-'+ctx.pages().indexOf(p);
          await p.screenshot({path:join(process.env.DESKTOP_EVIDENCE,label+'.png'),timeout:5000}).catch(()=>{});
        }
        const diag = await p.evaluate(() => ({
          status: document.getElementById('status')?.textContent ?? null,
          traffic: window.peerTraffic,
          notices: window.fixtureNotices,
          previews: [...document.querySelectorAll('.wm-viewers,.proc-status,.canvas-status')].map(e=>e.textContent),
          canvasMeta: document.querySelector('.canvas-meta')?.textContent ?? null,
          wins: [...document.querySelectorAll('.wm-window')].map(el => ({
            pid: el.dataset.pid,
            kind: el.dataset.winKind,
            app: el.dataset.appName,
            text: el.innerText?.slice(-380),
            hidden: el.hidden,
            meta: el.querySelector('.canvas-meta')?.textContent ?? null,
            scrubberHidden: el.querySelector('.scrubber-bar')?.hidden ?? null,
            syncPillHidden: el.querySelector('.wm-sync-pill')?.hidden ?? null,
            syncPill: el.querySelector('.wm-sync-pill')?.textContent ?? null,
          })),
          localWins: document.querySelectorAll('.wm-window.local').length,
          studioStatus: document.querySelector('.studio-status')?.textContent ?? null,
          shell: document.querySelector('.wm-window.shared[data-win-kind="terminal"] .cterm-screen')?.textContent?.slice(-500),
          sql: document.querySelector('[data-win-kind="sqlite-studio"] .studio-wrap')?.textContent?.slice(0, 400),
          cards: document.querySelectorAll('.proposal-card').length,
        })).catch(() => null);
        const progress = await p.evaluate(async()=> {
          const results=await Promise.race([
            Promise.all([window.fixtureProgress?.(),...(window.fixtureOperations??[]).slice(-3).map(async op=>{
              const i=await op.inspect();
              return [i.finalized,i.materialized?.outcome,i.materialized?.rejectionCode];
            })]),
            new Promise(resolve=>setTimeout(()=>resolve('owner busy'),3000)),
          ]);
          return results;
        }).catch(e=>e.message);
        logs.push('[replica] '+JSON.stringify(progress));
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
async function exercisePeers(owner,visitor) {
  if(lifeTest) return await checkLife(owner,visitor);
  if(calcTest) return await checkCalc(owner,visitor);
  if(directTest) {
    await owner.evaluate(key=>window.fixtureAdmit(key),await visitor.evaluate(()=>window.fixtureKey));
    await visitor.waitForFunction(()=>window.fixtureReader());
    return await checkDirectApps(owner,visitor,true);
  }
  if(dungeon) {
    const window = tab => tab.locator('.wm-window.shared[data-app-name="nethack"]');
    const game = tab => window(tab).frameLocator('iframe:not([inert])').first();
    const key = async (tab,command) => {
      await game(tab).locator('body').evaluate(body=>body.ownerDocument.defaultView.focus());
      await tab.keyboard.press(command);
    };
    const turn = (tab,n) => game(tab).locator('.status').getByText('T:'+n,{exact:true}).waitFor({timeout:60000});
    await owner.evaluate(()=>document.getElementById('open-nethack').click());
    const first=game(owner);
    await first.getByText("Shall I pick character's race",{exact:false}).waitFor();
    await key(owner,'y');
    await first.getByText('Is this ok?',{exact:false}).waitFor();
    await key(owner,'y');
    await turn(owner,1);
    const lore=first.locator('.temporary-windows .text.blocking');
    if(await lore.count())await lore.click();
    await first.getByText('welcome to NetHack!',{exact:false}).waitFor();
    if(await first.locator('.temporary-windows.backdrop').count())await key(owner,'Escape');
    await turn(visitor,1);
    await visitor.evaluate(()=>document.getElementById('open-nethack').click());
    assert.equal(await window(visitor).count(),1);
    await key(owner,'.');
    await turn(owner,2);
    await turn(visitor,2);
    await key(visitor,'.');
    await turn(visitor,3);
    await turn(owner,3);
    await launch(owner, '#open-shared-shell');
    await owner.locator('.wm-window.shared[data-win-kind="terminal"] .xterm').waitFor();
    await owner.setViewportSize({width:800,height:860});
    let downloads=0;
    owner.on('request',r=>{if(new URL(r.url()).pathname.endsWith('/nethack.json'))downloads++});
    await owner.reload();
    await owner.locator('.wm-window.shared[data-win-kind="terminal"] .xterm').waitFor({timeout:60000});
    const tab=owner.locator('.wtab',{hasText:'NetHack'});
    await tab.waitFor();
    assert.equal(await window(owner).count(),0);
    assert.equal(downloads,0);
    await tab.click();
    await turn(owner,3);
    return;
  }
  if(shellTest){
    await launch(visitor, '#open-shared-shell');
    const shell = '.wm-window.shared[data-win-kind="terminal"]';
    const send = async (tab, line) => {
      await tab.locator(shell+' .xterm').click();
      await tab.keyboard.type(line);
      await tab.keyboard.press('Enter');
    };
    const seen = (tab, text) => tab.locator(shell+' .cterm-screen',{hasText:text}).waitFor({state:'attached',timeout:45000});
    await send(visitor,'ls');
    await seen(owner,'sales.csv');
    await send(visitor,'echo 42');
    await seen(visitor,/\n42\r?\n/);
    await seen(owner,/\n42\r?\n/);
    await send(owner,'python');
    await seen(owner,'fresh interpreter');
    await send(owner,'6 * 7 + 1');
    await seen(visitor,/\n43\r?\n/);
    await send(owner,'.exit');
    await seen(owner,'Back in the shell');
    await send(owner,'ls -l');
    await seen(visitor,/\$ ls -l[\s\S]*sales\.csv/);
    await send(owner,'cd /mnt');
    await seen(visitor,'$ cd /mnt');
    await send(visitor,'pwd');
    await seen(owner,/shared:\/mnt\$ pwd\r?\n\/mnt/);
    await send(visitor,'cd /mnt/shared');
    await seen(owner,'$ cd /mnt/shared');
    await send(visitor,'echo test >> shared-once.txt && cat shared-once.txt');
    await seen(owner,/\ntest\r?\n/);
    await owner.reload();
    await seen(owner,/\ntest\r?\n/);
    for(const tab of [owner,visitor]){
      const text = await tab.locator(shell+' .cterm-screen').textContent();
      assert.equal(text.split('>> shared-once.txt').length,2);
      await expect.poll(()=>tab.evaluate(async()=> (await window.fixtureFile('/shared/shared-once.txt'))?.text),
        {timeout:30000}).toBe('test\n');
      assert.doesNotMatch(text,/FOLD_INTERRUPTED|test\r?\ntest/);
    }
    return;
  }
  if(piTest){
    await (await inWelcome(owner, '#hero-agent')).click();
    await owner.locator('.connect-card.featured select').waitFor();
    await checkPi(owner);
    await visitor.locator('.wm-window.shared[data-app-name="pi"] .cterm-screen',{hasText:/pi-e2e\.txt/i}).waitFor({state:'attached',timeout:45000});
    return;
  }
  if(controlsFile)return await checkControls(owner,visitor);
  if(chatTest)return await checkRoom(owner,visitor);
  if(studio)return await checkStudio(owner,visitor);
  if(reconcileGui)return await checkGuiReconciliation(owner,visitor);
  if(packageFile)return await checkPackage(owner,visitor);
  return await checkCoop(owner, visitor);
}

async function checkCoop(a, b) {
  const view = (t) => t.locator('.sim-view').first();
  const control = (t, k) => view(t).locator('[data-sim="' + k + '"]');
  const seat = (t, i) => view(t).locator('[data-seat="' + i + '"]');
  const states = async () => {
    for (const t of [a, b])
      console.log(
        await t.locator('#local-app-status,.sim-readout,.sim-seats,.wm-sync-pill').allTextContents()
      );
  };

  console.log('Both signed in');
  await a.locator('#open-freedoom').evaluate((el) => el.click());
  await seat(a, 0).click();
  await seat(a, 0).filter({ hasText: 'Leave' }).waitFor();
  await seat(b, 1).click();
  await view(b)
    .getByText(/requires page membership/)
    .waitFor();
  assert.match(await seat(b, 1).textContent(), /Join/);
  await a.evaluate((key) => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await checkFabric(a, b);
  await checkDirectApps(a, b);
  await seat(b, 1).click();
  await seat(b, 1).filter({ hasText: 'Leave' }).waitFor();
  console.log('Seat ownership OK');
  await control(a, 'play').waitFor({ timeout: 50000 });
  await states();
  await control(a, 'play').click();
  await view(b).locator('canvas').click();
  // P2's input counts once P1's start reached it (a key pressed before that is dropped)
  await b.waitForFunction(() => document.querySelector('.sim-view').dataset.playing === 'true');
  await b.keyboard.down('ArrowLeft');
  await b.waitForTimeout(500);
  await b.keyboard.up('ArrowLeft');
  await view(a).locator('canvas').click();
  await a.keyboard.down('w');
  await a.waitForTimeout(450);
  await a.keyboard.up('w');
  await a.waitForFunction(() => Number(document.querySelector('.sim-view').dataset.tick) > 185);
  await control(a, 'play').click();
  await a.waitForFunction(() => !document.querySelector('[data-sim="play"]').disabled);
  await b.waitForFunction(() => document.querySelector('.sim-view').dataset.playing === 'false');
  await states();
  const read = (t) => view(t).evaluate((v) => ({ ...v.dataset }));
  const p = await read(a),
    q = await read(b);
  console.log(JSON.stringify({ p, q }));
  assert.equal(p.playing, 'false');
  assert.equal(q.digest, p.digest);
  assert.equal(q.tick, p.tick);
  assert.equal(q.players, p.players);
  assert.ok(JSON.parse(p.players)[0].x !== -192);
  assert.ok(JSON.parse(p.players)[1].angle !== 0);
  await b.locator('.wm-window[data-app-name="freedoom"] .wm-titlebar [data-action="fork"]:enabled').waitFor();
  // An earlier autosave can already have enabled Fork.
  for (const tab of [a, b]) await tab.waitForFunction(
    (d) => document.querySelector('.sim-view').dataset.saved === d, p.digest
  ).catch(async e=>{await states(); console.log('Missing save',await read(tab));throw e;});

  await seat(b, 1).click();
  await control(b, 'replay').click();
  await b.waitForFunction(() => document.querySelector('.sim-view').dataset.verified ||
    /mismatch|invalid|incomplete/i.test(document.querySelector('.sim-readout').textContent));
  await states();
  assert.equal((await read(b)).verified,p.digest);
  console.log('Replay OK');
  await seat(b, 1).click();
  await control(a, 'play').waitFor({ timeout: 50000 });
  await control(a, 'play').click();
  await a.waitForFunction(
    (t) => Number(document.querySelector('.sim-view').dataset.tick) > t + 10,
    Number(p.tick)
  );
  await b.close();
  await a.waitForFunction(
    () => document.querySelector('.sim-view').dataset.playing === 'false',
    {},
    { timeout: 20000 }
  );
  await view(a)
    .getByText(/disconnected|timed out/i)
    .waitFor();
  console.log('Disconnect OK');
}

async function checkLife(a,b) {
  const peers = [a,b];
  const both = fn => Promise.all(peers.map(fn));
  const app = (tab,name) => tab.locator('.wm-window.shared[data-app-name="'+name+'"]');
  const life = tab => app(tab,'life-sim');
  const generation = (tab,n) => life(tab).locator('.canvas-meta',{hasText:new RegExp('^gen '+n+' ·')}).waitFor({timeout:45000});
  const action = (tab,name) => life(tab).locator('[data-life-action="'+name+'"]').click();
  await launch(a, '#open-life');
  await both(tab=>generation(tab,0));
  await action(b,'clear');
  await both(tab=>life(tab).getByText('gen 0 · 0 alive',{exact:true}).waitFor());
  await action(a,'glider');
  await both(tab=>life(tab).getByText('gen 0 · 5 alive',{exact:true}).waitFor());
  await b.context().setOffline(true);
  try {
    await action(a,'step');
    await generation(a,1);
  } finally { await b.context().setOffline(false); }
  await generation(b,1);
  await action(b,'step');
  await both(tab=>life(tab).getByText('gen 2 · 5 alive',{exact:true}).waitFor());
  const guestClose = life(b).locator('[data-action="close"]');
  assert.ok(await guestClose.isDisabled());
  assert.match(await guestClose.getAttribute('title'), /person who opened/);
  await life(a).locator('[data-action="close"]').click();
  await both(tab=>life(tab).waitFor({state:'detached'}));
  console.log('Life caught up after reconnect and the second writer advanced the simulation');
}

async function checkCalc(a,b) {
  const both = fn => Promise.all([a,b].map(fn));
  const grid = tab=>tab.locator('.wm-window.shared[data-app-name="calc-grid"]');
  await launch(a, '#open-calc');
  const formula = tab=>grid(tab).getByLabel('Cell formula');
  await both(tab=>formula(tab).waitFor({timeout:60000}));
  const enter = async (tab,text) => {
    await formula(tab).fill(text);
    await formula(tab).press('Enter');
  };
  await enter(a,'42');
  await expect(formula(b)).toHaveValue('42',{timeout:45000});
  const history=grid(b).getByLabel('App history');
  const firstStep=Number(await history.inputValue());
  await formula(b).fill('77');
  await enter(a,'43');
  await expect(history).toHaveValue(String(firstStep+1),{timeout:45000});
  assert.equal(await formula(b).inputValue(),'77','an incoming sheet change must preserve the draft');
  await formula(b).press('Enter');
  await expect(formula(a)).toHaveValue('77',{timeout:45000});
  await a.reload();
  await expect(formula(a)).toHaveValue('77',{timeout:60000});
  await grid(a).getByRole('button',{name:'Export CSV'}).click();
  const status=grid(a).locator('.canvas-toolbar [role=status]');
  await expect(status).toContainText('/mnt/shared/sheet-');
  const path=(await status.textContent()).match(/\/shared\/sheet-[a-f0-9-]+\.csv/)[0];
  await expect.poll(()=>b.evaluate(async file=>(await window.fixtureFile(file))?.text,path),{timeout:45000}).toMatch(/^77,/);
  console.log('Calc retained the local formula across a peer edit, reopened and exported the final sheet');
}

// The page's peer fabric between two browsers: each tab's presence shows the other, and a fact
// reaches the visitor over its peer link while every fact pull of its Worker is held back.
async function checkFabric(a, b) {
  for (const page of [a, b]) await page.locator('#presence-list .presence-pill').first().waitFor({ state: 'attached', timeout: 60000 });
  console.log('Presence shows both tabs OK');
  const held = [];
  const pulls = /\/_tendril\/log\/(?:.*\/)?(?:pullAfter|getEntriesByFactIds|reconcileUnsequenced|boot)(?:[/?]|$)/;
  await b.context().route(pulls, route => { held.push(route); });
  try {
    const shared = page => page.locator('.wm-window.shared[data-win-kind="view"]');
    assert.equal(await shared(b).count(), 0);
    await launch(a, '#open-data');
    await shared(a).first().waitFor({ timeout: 60000 });
    await shared(b).first().waitFor({ timeout: 60000 });
    // The visitor's Worker does try to pull (the service's change notice follows the write), and
    // every pull since the route went up is held: the window came over its link. The link usually
    // wins the race with the notice, so the held pull may come just after the window.
    await expect.poll(() => held.length, { message: 'no fact pull was held back', timeout: 30000 }).toBeGreaterThan(0);
    console.log('Fact over the peer link OK', { heldPulls: held.length });
    await shared(a).first().locator('[data-action="close"]').click();
  } finally {
    await b.context().unroute(pulls);
    for (const route of held) await route.continue().catch(() => {});
  }
  await b.locator('.wm-window.shared[data-win-kind="view"]').waitFor({ state: 'detached', timeout: 60000 });
}

async function checkDirectApps(a, b, reconnect = false) {
  await checkLiveCanvas(a, b, reconnect);
  for (const [launcher, kind] of [['open-tui','tui'], ['open-data','view']]) {
    await launch(a, '#'+launcher);
    const win = page => page.locator('.wm-window.shared[data-win-kind="'+kind+'"]').first();
    // Both have the window open: each is in its group and sees the other as a viewer
    for (const page of [a,b]) await win(page).locator('.wm-viewers',{hasText:'👥 1'}).waitFor({timeout:60000});
    if (kind === 'view') {
      await win(b).locator('form.cview-form button[type="submit"]', { hasText: 'Add Row' }).click();
      await win(a).locator('.view-meta',{hasText:'7 rows'}).waitFor();
    } else {
      await win(a).locator('.xterm').click();
      await a.keyboard.type('calc 6 * 7');
      await a.keyboard.press('Enter');
      await win(b).locator('.cterm-screen', {hasText:'= 42'}).waitFor();
    }
    await win(a).locator('[data-action="close"]').click();
    for(const page of [a,b]) await win(page).waitFor({state:'detached'});
    console.log('Direct preview link and shared update OK',kind);
  }
}

async function checkLiveCanvas(a, b, reconnect) {
  await launch(a, '#open-canvas');
  const win = page => page.locator('.wm-window.shared[data-win-kind="canvas"]').first();
  const surface = page => win(page).locator('canvas.canvas-surface');
  const viewers = page => win(page).locator('.wm-viewers');
  for (const page of [a, b]) await win(page).locator('.canvas-meta', { hasText: '0 shapes' }).waitFor({ timeout: 60000 });
  // Opening the window is joining its group: no button, each sees the other as a viewer
  for (const page of [a, b]) await viewers(page).filter({ hasText: '👥 1' }).waitFor({ timeout: 60000 });
  const before = await surface(b).evaluate(c => c.toDataURL());
  const liveBefore = directTest ? await a.evaluate(()=>window.peerTraffic.live) : 0;
  await surface(a).evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
  await surface(a).click({position:{x:40,y:40},trial:true});
  const box = await surface(a).boundingBox();
  await a.mouse.move(box.x + 40, box.y + 40);
  await a.mouse.down();
  await a.mouse.move(box.x + 150, box.y + 90, { steps: 6 });
  await b.waitForFunction(pixels => document.querySelector('canvas.canvas-surface').toDataURL() !== pixels, before);
  // The draft crossed before the commit, and over a peer link's live lane
  if (directTest) assert.ok(await a.evaluate(()=>window.peerTraffic.live) > liveBefore, 'the stroke draft went over a peer link');
  assert.equal(await win(b).locator('.canvas-meta', { hasText: '0 shapes' }).count(), 1);
  await a.mouse.up();
  await win(b).locator('.canvas-meta', { hasText: '1 shape · step 1' }).waitFor({ timeout: 60000 });
  if (reconnect) {
    // Saves keep flowing beside the group, and a reload leaves the group and joins it again
    const point = await surface(b).boundingBox();
    await b.mouse.move(point.x+55,point.y+110);
    await b.mouse.down();
    await b.mouse.move(point.x+160,point.y+145,{steps:5});
    await b.mouse.up();
    const two = page => win(page).locator('.canvas-meta',{hasText:'2 shapes · step 2'}).waitFor({timeout:45000});
    await Promise.all([two(a),two(b)]);
    await b.reload();
    await two(b);
    for (const page of [a, b]) await viewers(page).filter({ hasText: '👥 1' }).waitFor({ timeout: 60000 });
    // a draws b's group cursor over the strokes until it fades (8 s); then both canvases match
    await expect.poll(async () => await surface(b).evaluate(c=>c.toDataURL()) === await surface(a).evaluate(c=>c.toDataURL()),
      { message: 'both strokes survive reload', timeout: 20000 }).toBe(true);
  }
  await win(a).locator('[data-action="close"]').click();
  for (const page of [a, b]) await win(page).waitFor({ state: 'detached' });
  console.log('Direct canvas preview, durable commit and leave OK');
}

async function checkPackage(a,b) {
  const view=t=>t.locator('.portable-view').first();
  const control=(t,key)=>view(t).locator('[data-pkg="'+key+'"]');
  const digest=t=>view(t).getAttribute('data-digest');
  const dialogs=[];
  a.on('dialog',d=>{dialogs.push(d.message());d.accept()});
  try {
    await a.evaluate(key=>window.fixtureAdmit(key),await b.evaluate(()=>window.fixtureKey));
    await b.waitForFunction(()=>window.fixtureReader());
    console.log('Installing package');
    await a.locator('#package-file').setInputFiles(packageFile);
    await a.waitForFunction(()=>!document.querySelector('#package-file').disabled);
    console.log(await a.locator('#package-note').textContent());
    assert.ok(dialogs.some(m=>/What this app can do here[\s\S]*Order matters: [^\n]*Zoom in \+ Reset view/.test(m)),
      'the install confirmation shows the package profile');
    const launch=t=>t.locator('#room-packages button').filter({hasText:'Mandelbrot'});
    await launch(b).waitFor();
    assert.equal(await b.locator('#package-install').isVisible(),false);
    await launch(b).click();
    await control(a,'action-0').waitFor();
    const first=await digest(a);
    console.log('Cold launch',first);
    assert.ok((await launch(a).boundingBox()).width>80);
    // Each browser runs its own input. The room has no provider to hand it to.
    assert.equal(await control(a,'offer').count(),0);
    await control(b,'action-0').click();
    for(const t of [a,b])await t.waitForFunction(d=>document.querySelector('.portable-view').dataset.digest!==d,first);
    assert.equal(await view(a).getAttribute('data-executor'),await b.evaluate(()=>window.fixtureKey));
    assert.match(await view(b).innerText(),/Wasm ops/);
    assert.equal(await digest(a),await digest(b));
    const zoomed=await digest(a);
    console.log('Own-browser execution OK');
    await expect.poll(async()=>await view(a).locator('.pkg-card').textContent(),{timeout:20000})
      .toMatch(/Rewind ✓ · Fork ✓ · Merge disjoint edits ✓ · Verified replay ✓[\s\S]*Commute: [^.]*Zoom in \+ Palette/);
    await control(a,'verify').click();
    await view(a).getByText(/state and pixels match/).waitFor();
    assert.match(await view(a).innerText(),/fuel matches/);
    console.log('Independent verified replay OK');
    await control(b,'action-2').click();
    await a.waitForFunction(d=>document.querySelector('.portable-view').dataset.digest===d,first);
    await a.locator('.portable-view').first().scrollIntoViewIfNeeded();
    await control(b,'compare').click();
    const panel = view(b).locator('.pkg-comparison[data-match="different"]');
    await panel.waitFor({ timeout:60_000 });
    assert.match(await panel.innerText(), /Order changes the result/);
    assert.equal(await digest(a), first);
    assert.equal(await digest(b), first);
    await control(b,'hide-comparison').click();
    console.log('Both input orders ran on disposable copies without editing the shared window');
    // Delay the signed submit at the UI boundary. A peer changes the window
    // while this tab's command is still based on the original image.
    const race = async (local, remote, count=1) => {
      const old = await digest(a);
      await b.evaluate(() => window.fixtureGuiHold());
      await control(b,local).click();
      await b.waitForFunction(() => window.fixtureGuiQueued);
      let before = old;
      for(let i=0;i<count;i++){
        await control(a,remote).click();
        await b.waitForFunction(d=>document.querySelector('.portable-view').dataset.digest!==d,before);
        before = await digest(b);
      }
      const intermediate = await digest(b);
      await b.evaluate(() => window.fixtureGuiRelease());
      return intermediate;
    };
    const mode=b.locator('#rebase-mode');
    const choose=async value=>mode.evaluate((el,v)=>{el.value=v;el.dispatchEvent(new Event('change'))},value);
    await choose('strict');
    const once = await race('action-0','action-0',2);
    for (const t of [a,b]) await t.waitForFunction(d => {
      const app = document.querySelector('.portable-view');
      return app.dataset.digest !== d && app.innerText.includes('rebased');
    },once,{timeout:60_000});
    assert.equal(await digest(a),await digest(b));
    // Identical zooms commute, so the package profile path predicts the
    // result once at the head instead of comparing both orders.
    await view(b).getByText(/no order comparison across 2 edits/).waitFor();
    await choose('ordered');
    const tip = await race('action-0','action-2');
    await view(b).getByText(/High trust · Applied after/).waitFor();
    assert.equal(tip,first);
    for(const t of [a,b])await t.waitForFunction(d=>document.querySelector('.portable-view').dataset.digest===d,zoomed);
    await control(b,'hide-comparison').click();
    assert.equal(await digest(a),await digest(b));
    assert.equal(await control(b,'keep').count(),0);
    console.log('Ordered input followed a noncommuting reset in both browsers');
    await choose('strict');
    const reset = await race('action-0','action-2');
    await control(b,'keep').waitFor({timeout:60_000});
    await view(b).getByText(/Zoom in and Reset view never commute/).waitFor();
    assert.equal(reset,first);
    assert.equal(await digest(a),first);
    await b.reload();
    await control(b,'keep').waitFor({timeout:60_000});
    await control(b,'keep').click();
    for (const t of [a,b]) await t.waitForFunction(d => {
      const views = [...document.querySelectorAll('.portable-view')];
      return views.length === 2 && views.some(v=>v.dataset.digest===d) &&
        views.some(v=>v.dataset.digest && v.dataset.digest!==d && v.innerText.includes('Wasm ops') && v.querySelector('[data-pkg="verify"]'));
    },first,{timeout:60_000});
    console.log('Concurrent inputs rebased once, conflicting inputs held for a fork');
    if(process.env.DESKTOP_PACKAGE_SCREENSHOT)await a.screenshot({path:process.env.DESKTOP_PACKAGE_SCREENSHOT});
    await a.locator('#room-packages button[title^="Uninstall"]').click();
    await launch(b).waitFor({state:'detached'});
    await a.locator('.portable-view[data-digest="'+first+'"] [data-pkg="fork"]').click();
    await a.waitForFunction(()=>document.querySelectorAll('.portable-view canvas:not([hidden])').length===3);
    await a.reload();
    await a.waitForFunction(d=>[...document.querySelectorAll('.portable-view')].filter(el=>el.dataset.digest===d && !el.querySelector('canvas').hidden).length===2,first);
    console.log('Release, uninstall, fork and reopen OK');
  }catch(error){
    for(const t of [a,b]) console.log(await t.locator('#package-note,#status,.portable-view,.wm-sync-pill').allTextContents());
    throw error;
  }
}

async function checkGuiReconciliation(a,b) {
  await a.evaluate(key => window.fixtureAdmit(key),await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  const win = page => page.locator('.wm-window.shared[data-app-name="art"]').first();
  const local = page => page.locator('.wm-window.local').filter({has:page.locator('iframe[title="Piskel"]')}).first();
  const frame = async (window, active = true) => (await window.locator(active ?
    'iframe[title="Piskel"]:not([inert])' : 'iframe[title="Piskel"]').first().elementHandle()).contentFrame();
  const pixel = async (window,x,y,active) => (await frame(window,active)).evaluate(([x,y]) =>
    window.pskl.app.piskelController.getCurrentFrame().getPixel(x,y),[x,y]);
  const draw = async (page,x,y,color,window = win(page)) => {
    const surface = window.locator('iframe[title="Piskel"]:not([inert])').first();
    await surface.scrollIntoViewIfNeeded();
    const editor = await frame(window);
    await editor.waitForFunction(([x,y]) => {
      const drawer = globalThis.pskl?.app?.drawingController;
      if (!drawer) return false;
      const point = drawer.getScreenCoordinates(x,y);
      if (!document.elementFromPoint(point.x,point.y)?.closest('#drawing-canvas-container')) return false;
      // The upstream renderer applies a delayed resize after its first layout.
      const key = `${x},${y}:${point.x},${point.y}:${innerWidth},${innerHeight}`;
      if (globalThis.fixturePiskelLayout?.key !== key) globalThis.fixturePiskelLayout = {key,at:performance.now()};
      return performance.now() - globalThis.fixturePiskelLayout.at >= 250;
    },[x,y],{timeout:15000}).catch(async cause => {
      const debug = await editor.evaluate(([x,y]) => {
        const drawer = globalThis.pskl?.app?.drawingController;
        const point = drawer?.getScreenCoordinates(x,y);
        const hit = point && document.elementFromPoint(point.x,point.y);
        const target = document.querySelector('#drawing-canvas-container')?.getBoundingClientRect();
        return { point, hit:hit?.id || hit?.className, viewport:[innerWidth,innerHeight],
          canvas:target && [target.width,target.height], zoom:drawer?.getRenderer().getZoom() };
      },[x,y]).catch(() => null);
      throw Error(`Piskel's (${x}, ${y}) drawing point did not settle: ${JSON.stringify(debug)}`,{cause});
    });
    const at = await editor.evaluate(([x,y,color]) => {
      if (color) window.$.publish('SELECT_PRIMARY_COLOR',[color]);
      const app = window.pskl.app;
      const point = app.drawingController.getScreenCoordinates(x,y);
      return {point,inverse:app.drawingController.getSpriteCoordinates(point.x,point.y),
        prior:app.piskelController.getCurrentFrame().getPixel(x,y)};
    },[x,y,color]);
    assert.deepEqual(at.inverse,{x,y});
    await surface.click({position:at.point});
    const changed = await editor.evaluate(([x,y]) => window.pskl.app.piskelController.getCurrentFrame().getPixel(x,y),[x,y]);
    assert.notEqual(changed,at.prior,`Native Piskel draw at (${x}, ${y}) must change that pixel`);
    return changed;
  };
  const seen = (page,text) => win(page).locator('.local-history output').filter({hasText:text}).waitFor();
  const hold = () => b.evaluate(() => window.fixtureGuiHold());
  const queued = () => b.waitForFunction(() => window.fixtureGuiQueued);
  const release = () => b.evaluate(() => window.fixtureGuiRelease());
  const colorAt = (window,x,y,value) => expect.poll(() => pixel(window,x,y),{timeout:30000}).toBe(value);
  const submittedPixel = (page,x,y) => page.evaluate(async ([x,y]) => {
    const updates = window.fixtureLastGuiUpdate.updates;
    const point = updates.find(update => update.topic === 'wm').input.arguments.point;
    const inline = updates.find(update => update.topic === 'vfs').input.arguments.base64;
    const raw = new Blob([Uint8Array.fromBase64(inline)]);
    const stream = point.gzip ? raw.stream().pipeThrough(new DecompressionStream('gzip')) : raw.stream();
    const state = await new Response(stream).json();
    const url = JSON.parse(state.project.piskel.layers[0]).chunks[0].base64PNG;
    const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(url.split(',')[1])],{type:'image/png'}));
    const canvas = new OffscreenCanvas(bitmap.width,bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap,0,0);
    bitmap.close();
    const [r,g,b,a] = ctx.getImageData(x,y,1,1).data;
    return (r+256*g+65536*b+16777216*a)>>>0;
  },[x,y]);
  await (await inWelcome(a, '[data-studio=art]')).click();
  for (const page of [a,b]) {
    await win(page).locator('.wm-titlebar [data-action=fork]:enabled').waitFor({timeout:45000});
    assert.equal(await pixel(win(page),5,5),0);
  }
  await hold();
  assert.equal(await draw(b,5,5),0xff000000);
  await queued();
  assert.equal(await submittedPixel(b,5,5),0xff000000,'Held edit contains the authored pixel');
  assert.equal(await draw(a,7,9),0xff000000);
  await seen(a,'2 / 2');
  assert.equal(await submittedPixel(a,7,9),0xff000000,'Concurrent accepted edit contains its authored pixel');
  await release();
  for (const page of [a,b]) {
    await seen(page,'3 / 3');
    await colorAt(win(page),5,5,0xff000000);
    await colorAt(win(page),7,9,0xff000000);
  }
  assert.equal(await submittedPixel(b,5,5),0xff000000,'Rebased checkpoint retains the losing author’s pixel');
  await win(b).getByRole('button',{name:'Undo my edit'}).click();
  for (const page of [a,b]) {
    await seen(page,'4 / 4');
    await colorAt(win(page),5,5,0);
    await colorAt(win(page),7,9,0xff000000);
  }
  await hold();
  await draw(b,12,10,'#0000ff');
  await queued();
  const proposal = await pixel(win(b),12,10,false);
  assert.notEqual(proposal,0);
  await draw(a,12,10,'#ff0000');
  await seen(a,'5 / 5');
  const winner = await pixel(win(a),12,10);
  assert.notEqual(winner,proposal);
  await release();
  await win(b).getByRole('button',{name:'Open recovered copy'}).waitFor({timeout:30000});
  await colorAt(win(b),12,10,winner);
  await win(b).getByRole('button',{name:'Open recovered copy'}).click();
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await colorAt(local(b),12,10,proposal);
  await b.reload();
  await seen(b,'5 / 5');
  const shelf = b.locator('#app-copies-group');
  await shelf.evaluate(element => { element.open = true; });
  await shelf.locator('[data-resume]').filter({hasText:'recovered edit'}).evaluate(button => button.click());
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await colorAt(local(b),12,10,proposal);
  await colorAt(win(a),7,9,0xff000000);

  const merge = shelf.locator('button').filter({hasText:'Merge into shared'});
  await merge.evaluate(button => button.click());
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit conflicts');
  await colorAt(win(a),12,10,winner);
  await colorAt(local(b),12,10,proposal);
  // Resolve the overlap privately, then add a separate edit and reconcile it
  // onto the shared window through the ancestor recorded before the reload.
  await draw(b,12,10,'#ff0000',local(b));
  await expect(local(b).locator('.local-history output')).toHaveText('2 / 2');
  await draw(b,14,10,undefined,local(b));
  await expect(local(b).locator('.local-history output')).toHaveText('3 / 3');
  await b.locator('#window-tabs').getByRole('button',{name:'Piskel',exact:true}).click();
  await expect(win(b)).toBeVisible();
  await expect(shelf.locator('[data-resume]').filter({hasText:'recovered edit'})).toContainText('3 points');
  await merge.evaluate(button => button.click());
  // A verified receipt follows the notary watermark, which itself lags by 5 s.
  await seen(a,'6 / 6');
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit merged',{timeout:30000});
  for (const page of [a,b]) {
    await seen(page,'6 / 6');
    await colorAt(win(page),12,10,winner);
    await colorAt(win(page),14,10,winner);
  }
}

async function checkStudio(a,b) {
  await a.evaluate((key) => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  const win = p => p.locator('.wm-window.shared[data-app-name="vector"]').first();
  const content = p => win(p).frameLocator('iframe:not([inert])').first();
  const scene = (p,name) => content(p).locator('.cm-content').filter({hasText:name}).waitFor({timeout:45000});
  for (const selector of ['.brand-art', '.deck-logo']) {
    assert.ok(await a.locator(selector).evaluate(async img => { await img.decode(); return img.naturalWidth > 0; }));
  }
  assert.equal(await a.locator('link[rel=icon]').getAttribute('href'), './chronolog-icon.png');
  const gallery = await inWelcome(a, '.gui-showcase');
  assert.equal(await gallery.locator('button:enabled').count(),5);
  await gallery.screenshot({path:'/tmp/studio-strip.png'});
  await (await inWelcome(a, '[data-studio=vector]')).click();
  await scene(a,'<linearGradient');
  await scene(b,'<linearGradient');
  console.log('Both editors open');
  await content(b).locator('#sample').click();
  await scene(a,'<ellipse');
  assert.ok(await content(a).locator('img').evaluate(img=>img.decode().then(()=>img.naturalWidth>0)));
  await win(a).locator('.local-detail').filter({hasText:'Shared history'}).waitFor();
  await win(a).screenshot({path:'/tmp/studio.png'});
  console.log('Second writer visible');
  await win(a).locator('[data-step=back]').click();
  await scene(a,'<linearGradient');
  await scene(b,'<ellipse');
  await win(a).locator('[data-step=latest]').click();
  await scene(a,'<ellipse');
  const code = content(b).locator('.cm-content');
  await code.press('Control+Home');
  await b.keyboard.insertText('<!-- room edit -->');
  await scene(a,'room edit');
  await win(a).locator('.local-history output').filter({hasText:'3 / 3'}).waitFor();
  await b.locator('#scope-btn-private').evaluate(el=>el.click());
  await (await inWelcome(b, '[data-studio=vector]')).click();
  const local=b.locator('.wm-window:not(.shared)').filter({has:b.locator('iframe[title="Vector Studio"]')}).first();
  await local.frameLocator('iframe').first().locator('.cm-content').filter({hasText:'<linearGradient'}).waitFor();
  assert.equal(await a.locator('iframe[title="Vector Studio"]').count(),1);
  console.log('Local history and private window isolated');
}

const cloudCalls=[];
async function checkRoom(a,b){
  const send=async(tab,text)=>{
    const box=tab.getByRole('textbox',{name:'Message',exact:true});
    await box.fill(text);
    await box.press('Enter');
  };
  const wait=(tab,text)=>tab.waitForFunction(text=>window.tendril?.chat?.snapshot()?.messages?.some(m=>m.text===text&&m.status!=='sending'),text,{timeout:45000});
  const snap=tab=>tab.evaluate(()=>window.tendril.chat.snapshot());
  try{
    await a.evaluate(key=>window.fixtureAdmit(key),await b.evaluate(()=>window.fixtureKey));
    await b.waitForFunction(()=>window.fixtureReader());
    for(const tab of [a,b])await tab.locator('#taskbar [data-launch="open-room-chat"]').click();
    await send(a,'Who wants to try @cloud together?');
    await wait(b,'Who wants to try @cloud together?');
    await b.getByRole('button',{name:/Reply to @/}).first().click();
    await send(b,'I am in!');
    await wait(a,'I am in!');
    const first=(await snap(a)).messages;
    assert.equal(first[1].replyTo,first[0].id);
    await b.getByRole('button',{name:'Add reaction'}).first().click();
    await b.getByRole('button',{name:'React with 👍'}).click();
    await a.waitForFunction(()=>window.tendril.chat.snapshot().messages[0]?.reactions?.[0]?.count===1);
    assert.deepEqual(cloudCalls,[]);
    await a.getByRole('button',{name:'1 ping ↗'}).click();
    await a.getByRole('button',{name:'Ping @bob-wm'}).click();
    const composer=a.getByRole('textbox',{name:'Message',exact:true});
    assert.equal(await composer.inputValue(),'@bob-wm ');
    await composer.pressSequentially('try this');
    await composer.press('Enter');
    await wait(b,'@bob-wm try this');
    const ping=(await snap(b)).messages.at(-1);
    assert.equal(ping.replyTo,first[0].id);
    assert.deepEqual((await snap(b)).pingIds,[ping.id]);
    await a.getByRole('button',{name:'← Room'}).click();
    assert.deepEqual(cloudCalls,[]);
    await send(a,'@cloud Show me a Python example');
    await wait(b,'Here is a short Python example.');
    await wait(a,'Here is a short Python example.');
    assert.deepEqual(cloudCalls,[{name:'ada',text:'@cloud Show me a Python example'}]);
    const file=(await snap(a)).messages.find(m=>m.proposal).proposal;
    assert.match(file.path,/^\/shared\/proposals\/[0-9a-f-]+\/hello.py$/);
    await a.getByText('Review code',{exact:false}).last().click();
    await a.getByRole('button',{name:'Save to shared files'}).click();
    // Poll the resolved text. waitForFunction treats a pending Promise as truthy.
    const peerFile = () => b.evaluate(async path => (await window.fixtureFile(path))?.text, file.path);
    await expect.poll(peerFile, {timeout:45000}).toBe('print(42)');
    if(process.env.DESKTOP_CHAT_SCREENSHOT)await a.screenshot({path:process.env.DESKTOP_CHAT_SCREENSHOT});
    const edited=await a.evaluate(path=>window.fixtureWrite(path,'print(43)'),file.path);
    assert.equal(edited.outcome,'accepted');
    await expect.poll(peerFile, {timeout:45000}).toBe('print(43)');
    const refusal=await b.evaluate(async id=>{
      try{await window.tendril.chat.applyProposal({messageId:id,proposalId:id});return 'unexpected';}
      catch(e){return e.message;}
    },file.id);
    assert.match(refusal,/different file already exists/);
    for(const tab of [a,b])assert.equal((await tab.evaluate(path=>window.fixtureFile(path),file.path)).text,'print(43)');
    await b.getByRole('button',{name:'1 ping ↗'}).click();
    await b.getByText('Here is a short Python example.',{exact:true}).waitFor({state:'hidden'});
    await b.getByRole('button',{name:'← Room'}).click();
    await a.getByRole('button',{name:'Talk to @cloud'}).click();
    await send(a,'First follow-up');
    await wait(b,'@cloud First follow-up');
    await send(a,'Another follow-up');
    await wait(b,'@cloud Another follow-up');
    await a.getByRole('button',{name:'End @cloud chat ×'}).click();
    await send(a,'Back to everyone');
    await wait(b,'Back to everyone');
    assert.deepEqual(cloudCalls.map(call=>call.text),['@cloud Show me a Python example','@cloud First follow-up','@cloud Another follow-up']);
    await a.getByRole('button',{name:'Connect your agent'}).click();
    await a.getByLabel('Agent client').selectOption('codex');
    await a.getByText(/codex mcp add chronolog-room/).first().waitFor();
    await b.reload();
    await wait(b,'Here is a short Python example.');
    assert.equal(cloudCalls.length,3);
    assert.deepEqual((await snap(b)).pingIds,[]);
  }catch(e){
    for(const tab of [a,b]) console.log(JSON.stringify(await snap(tab).catch(()=>null))?.slice(-1500));
    throw e;
  }
}

async function checkControls(a,b) {
  await a.evaluate(key=>window.fixtureAdmit(key), await b.evaluate(()=>window.fixtureKey));
  await b.waitForFunction(()=>window.fixtureWriter());
  const win = t=>t.locator('.wm-window.shared[data-app-name="offline-form"]');
  const field = (t,id)=>win(t).first().frameLocator('iframe[title="Sum"]:not([inert])').locator('#'+id);
  const sum = (t,n)=>expect(field(t,'answer')).toHaveText(String(n),{timeout:45_000});
  await a.locator('#open-offline-form').evaluate(button=>button.click());
  await sum(b,5);
  await field(a,'left').fill('7');
  await sum(b,10);
  await b.evaluate(()=>window.fixtureGuiHold());
  await field(b,'right').fill('9');
  await b.waitForFunction(()=>window.fixtureGuiQueued);
  await field(a,'left').fill('8');
  await sum(a,11);
  await a.waitForFunction(()=>window.fixtureLastGuiUpdate?.updates.at(-1)?.input.arguments.point?.action?.command?.at(-1)==='8');
  await win(a).locator('.wm-sync-pill').waitFor({state:'hidden',timeout:30_000});
  await b.evaluate(()=>window.fixtureGuiRelease());
  await expect(win(b).locator('.local-detail')).not.toContainText('saved on this device');
  await sum(a,17).catch(async error => {
    console.log('Control merge', await win(b).locator('.local-detail').allTextContents());
    throw error;
  });
  await sum(b,17);
  await a.reload();
  await sum(a,17);
  await win(a).locator('[data-step="back"]').click();
  await sum(a,11);
  await sum(b,17);
  await expect(win(a).locator('.wm-titlebar [data-action="fork"]')).toHaveText(/Fork step/);
  await win(a).locator('.wm-titlebar [data-action="fork"]').click();
  await expect(win(b)).toHaveCount(2,{timeout:45_000});
}

// DESKTOP_ANON: two visitors without accounts on a write-anonymous page
async function checkAnonymous(browser, w, contexts, logs) {
  const open = async (name, url) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    contexts.push(ctx);
    ctx.on('page', p => {
      p.on('crash', () => logs.push(`[${name}:pageerror] renderer crashed`));
      p.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
      p.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
    });
    const tab = await ctx.newPage();
    await tab.goto(url);
    // Anyone may write here: Shared is the default without signing in
    await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
    await tab.waitForFunction(() => document.getElementById('app-scope')?.value === 'shared' &&
      document.getElementById('scope-btn-shared')?.disabled === false, null, { timeout: 90_000 });
    return tab;
  };
  const a = await open('anon-a', w.publicUrl);
  // A stable, readable name from the device key
  await expect(a.locator('#status')).toContainText(/guest-[0-9a-f]{4} · Sign in/);
  const nameA = (await a.locator('#status').textContent()).split(' · ')[0];
  await a.reload();
  await expect(a.locator('#status')).toContainText(nameA + ' · Sign in', { timeout: 60_000 });

  // 1. The primary scene opens a shared terminal that runs the seeded program
  await (await inWelcome(a, '#launch-demo')).click();
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  await a.locator(shell + ' .cterm-screen', { hasText: '48 passed · 2 failed' }).waitFor({ state: 'attached', timeout: 90_000 });
  await a.locator(shell + ' .cterm-screen', { hasText: 'Output format [csv/json]?' }).waitFor({ state: 'attached', timeout: 15_000 });
  const winId = await a.locator(shell).first().getAttribute('data-win-id');

  // 2. Invite gives the window's link and a QR code; a cold load of it lands in the window
  await a.locator(shell + ' [data-action="invite"]').first().click();
  const link = await a.locator('.invite-dialog input').inputValue();
  assert.equal(new URL(link).hash, '#/window/' + encodeURIComponent(winId));
  assert.equal(new URL(link).searchParams.has('demo'), false);
  await a.locator('.invite-dialog .invite-qr svg').waitFor();
  await expect(a.locator('.invite-dialog .invite-note')).toContainText('No account needed');
  await a.locator('.invite-dialog button[value=close]').click();
  const b = await open('anon-b', link);
  await b.locator(`.wm-window.focused[data-win-id="${winId}"]`).waitFor({ timeout: 60_000 });
  await b.waitForFunction(() => !location.hash.includes('/window/'));
  await expect(b.locator('#welcome')).toBeHidden();
  await b.locator(shell + ' .cterm-screen', { hasText: '48 passed · 2 failed' }).waitFor({ state: 'attached', timeout: 60_000 });
  const nameB = (await b.locator('#status').textContent()).split(' · ')[0];
  assert.notEqual(nameA, nameB);

  // 3. Both are in the window's group: each sees the other, and B's command reaches A
  for (const tab of [a, b]) await tab.locator(shell + ' .wm-viewers', { hasText: '👥 1' }).waitFor({ timeout: 60_000 });
  await b.locator(shell + ' .xterm').click();
  await b.keyboard.type('echo anon-b-42');
  await b.keyboard.press('Enter');
  await a.locator(shell + ' .cterm-screen', { hasText: /\nanon-b-42\r?\n/u }).waitFor({ state: 'attached', timeout: 45_000 });

  // 4. Links: an app opens shared by default, a closed window says so, a replay plays privately
  await b.goto(new URL('/#/app/life-sim', w.publicUrl).href);
  await b.locator('.wm-window.shared[data-app-name="life-sim"]').first().waitFor({ timeout: 90_000 });
  await a.locator('.wm-window.shared[data-app-name="life-sim"]').first().waitFor({ timeout: 60_000 });
  const replay = await open('anon-replay', new URL('/?demo=replay#fifteen=9.13.11', w.publicUrl).href);
  const tour = replay.locator('.wm-window.local[data-local-app="fifteen"]');
  await expect(tour.locator('.local-history output')).toHaveText('4 / 4', { timeout: 60_000 });
  assert.equal(await replay.locator('.wm-window.shared[data-local-app="fifteen"]').count(), 0);
  await replay.waitForFunction(() => !new URLSearchParams(location.search).has('demo') && !location.hash.includes('fifteen='));

  // 5. Closing a shared program window ends its process for everyone
  const life = a.locator('.wm-window.shared[data-app-name="life-sim"]').first();
  const lifePid = await life.getAttribute('data-pid');
  const lifeWin = await life.getAttribute('data-win-id');
  await life.locator('[data-action="close"]').click();
  await expect(b.locator('.wm-window.shared[data-app-name="life-sim"]')).toHaveCount(0, { timeout: 60_000 });
  await launch(b, '#open-procs');
  const procs = b.locator('.wm-window[data-win-kind="procs"] .proc-table');
  await procs.waitFor({ timeout: 30_000 });
  if (lifePid) await expect(procs.locator('tbody tr', { hasText: lifePid })).toHaveCount(0, { timeout: 60_000 });
  await expect(b.locator('.wm-window[data-win-kind="procs"]')).toContainText(/ended process/);
  // A link to a window that was closed explains itself
  await b.goto(new URL('/#/window/' + encodeURIComponent(lifeWin), w.publicUrl).href);
  await b.getByText('That shared window has been closed').first().waitFor({ timeout: 60_000 });
}

async function checkPi(tabA){
    await tabA.locator('#open-pi:not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await (await inWelcome(tabA, '.tour-actions [data-quick-exp=pi]')).click();
    const piWin = tabA.locator('.wm-window.shared[data-app-name="pi"]').first();
    await piWin.waitFor({ timeout: 60_000 });
    await piWin.locator('.llm-bar').waitFor({ timeout: 15_000 });
    await piWin.locator('.cterm-screen', { hasText: /pi\s+model:/i }).waitFor({ state: 'attached', timeout: 45_000 });
    await piWin.locator('.xterm-rows > div:last-child',{hasText:'pi>'}).waitFor({timeout:15000});
    assert.ok(await piWin.locator('.xt-host').evaluate(host=>{
      const box=host.getBoundingClientRect();
      const screen=host.querySelector('.xterm-screen').getBoundingClientRect();
      return screen.right<=box.right+1 && screen.bottom<=box.bottom+1;
    }), 'Pi screen fits within the split pane');
    if(process.env.DESKTOP_PI_PREVIEW)await piWin.screenshot({path:process.env.DESKTOP_PI_PREVIEW});
    // The page has no built-in model: point Pi at an OpenAI-compatible endpoint that this test answers.
    // It asks to write the named file, then summarizes the tool result.
    await tabA.route('http://127.0.0.1:11434/v1/chat/completions', async route => {
      const body = route.request().postDataJSON();
      const last = body.messages.at(-1);
      const message = last.role === 'tool'
        ? { role: 'assistant', content: `Done: ${String(last.content).split('\n')[0]}` }
        : { role: 'assistant', content: null, tool_calls: [{ id: 'call_write', type: 'function', function: { name: 'write',
          arguments: JSON.stringify({ path: '/mnt/shared/pi-e2e.txt', content: 'Created by pi agent\n' }) } }] };
      await route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { id: 'chatcmpl-e2e', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }] } });
    });
    await piWin.locator('.llm-bar select').selectOption('endpoint');
    await piWin.locator('.xterm').click();
    await tabA.waitForTimeout(150);
    await tabA.keyboard.type('create /mnt/shared/pi-e2e.txt', { delay: 10 });
    await tabA.keyboard.press('Enter');
    await piWin.locator('.cterm-screen', { hasText: /wrote .* bytes to \/mnt\/shared\/pi-e2e\.txt/i }).waitFor({ state: 'attached', timeout: 45_000 });
}
