// Live multi-tab Chromium E2E for Chronolog Desktop (docs/tutorial/templates/desktop):
// - A private shell on a native scratchpad branch, with no shared writes
// - The Shared Terminal taking input from two browser tabs at once and converging in both
// - Game of Life (the shared simulation `life`) converging across tabs, with a take-over from a
//   sealed moment that a guest may start too
// - The Pi agent as the proc-tree program: an O(1) CoW fork a guest makes too, a fork from a past
//   step and a private copy promoted to the shared workspace
// - Shared windows on the other tab's taskbar while maximizing stays local
// The host's OS image fill (minutes on a loaded machine), the workspace and the deploy run once in
// the before hook under their own bound, never on the scenario's clock. Every step prints when it
// starts and ends and a line every 30 s while it runs (e2e-steps.mjs), and the scenario fails by
// name past its deadline with the tabs', the agent's and the host's state, before node:test's own
// timeout could cancel the test silently.
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import { checkChess } from './desktop-chess-scenario.mjs';
import { typeCommand, waitForOutputLine } from './desktop-terminal.mjs';
import { openObservedApp, showWindow, withDialog } from './desktop-windows.mjs';
import { checkNotebook } from './desktop-notebook-scenario.mjs';
import { checkLazy } from './desktop-lazy-scenario.mjs';
import { checkTrust } from './desktop-trust-scenario.mjs';
import { checkOnboard } from './desktop-onboard-scenario.mjs';
import { checkOffline } from './desktop-offline-scenario.mjs';
import { checkTimeTravel } from './desktop-timetravel-scenario.mjs';
import { checkA11y } from './desktop-a11y-scenario.mjs';
import { auditA11y } from './desktop-a11y-audit.mjs';
import { checkMobile, PHONE } from './desktop-mobile-scenario.mjs';
import { checkModeration, openGuest } from './desktop-moderation-scenario.mjs';
import { checkStopped, installStopping, withoutVerifier } from './desktop-stopped-scenario.mjs';
import { checkEgress } from './desktop-egress-scenario.mjs';
import { checkFiles } from './desktop-files-scenario.mjs';
import { checkPrograms, SILENT_STEPS_KEY } from './desktop-programs-scenario.mjs';
import { checkChaos } from './desktop-chaos-scenario.mjs';
import { exitedWithStatus } from './job-exit.mjs';
import { DESKTOP_BROWSER, launchDesktopBrowser } from './desktop-browsers.mjs';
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
import { staleDist } from './dist-provenance.mjs';
import { DIAGNOSTICS_MS, FILL_BOUND_MS, hostImages, provideHostImages, steps, traceBrowser, within, writeStepTrace } from './e2e-steps.mjs';
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.mjs';
import { ownedTempDir } from '../helpers/temp-dir.mjs';

const lifeTest = process.env.DESKTOP_LIFE === '1';
const directTest = process.env.DESKTOP_DIRECT === '1';
const startupTest = process.env.DESKTOP_STARTUP === '1';
const controlsFile = process.env.DESKTOP_CONTROL_APP;
const packageFile=process.env.DESKTOP_PACKAGE;
const reconcileGui = process.env.DESKTOP_GUI_RECONCILE === '1';
const chatTest = process.env.DESKTOP_CHAT === "1";
const piTest = process.env.DESKTOP_PI === '1';
const shellTest = process.env.DESKTOP_SHELL === '1';
const dungeon = process.env.DESKTOP_DUNGEON === '1';
const chessTest = process.env.DESKTOP_CHESS === '1';
const notebookTest = process.env.DESKTOP_NOTEBOOK === '1';
// A visitor with Ada's windows closed folds her terminal and notebook without running or loading them
const lazyTest = process.env.DESKTOP_LAZY === '1';
// Bob sees Ada's command signed, not checked; Verify checks it; the file names its command
const trustTest = process.env.DESKTOP_TRUST === '1';
// Alone: the invitation; then a second device joins and presence shows in the Shared Terminal
const onboardTest = process.env.DESKTOP_ONBOARD === '1';
// Edits made offline wait on the device and sync on reconnect
const offlineTest = process.env.DESKTOP_OFFLINE === '1';
// rm -rf in the Shared Terminal, scrub back, restore, fork from there, and a moment's link on reload
const timeTravelTest = process.env.DESKTOP_TIMETRAVEL === '1';
const a11yTest = process.env.DESKTOP_A11Y === '1';
// Bob on a phone: one window at a time, swipes, the terminal key bar's Ctrl-C (desktop-mobile-scenario.mjs)
const mobileTest = process.env.DESKTOP_MOBILE === '1';
// pip asks its starter's browser before using the network; Revoke; a refusal fetches nothing (desktop-egress-scenario.mjs)
const egressTest = process.env.DESKTOP_EGRESS === '1';
// Long pastes and silent programs (desktop-programs-scenario.mjs), then files a program writes
// over several steps, whoever steps it (desktop-files-scenario.mjs)
const filesTest = process.env.DESKTOP_FILES === '1';
// Two people, a seed and a host that restarts: what was confirmed stays (desktop-chaos-scenario.mjs)
const chaosTest = process.env.DESKTOP_CHAOS === '1';
if (mobileTest && DESKTOP_BROWSER !== 'chromium') throw Error('DESKTOP_MOBILE runs in Chromium (touch input through CDP).');
// Options every browser context gets (desktop-browsers.mjs: DESKTOP_BROWSER=firefox|webkit)
let contextOptions = {};
// Two visitors without accounts on a write-anonymous page: shared by default, links, Invite
const anonTest = process.env.DESKTOP_ANON === '1';
// The owner kicks, bans, undoes and unbans an anonymous guest from Who can do what (desktop-moderation-scenario.mjs)
const moderationTest = process.env.DESKTOP_MODERATION === '1';
// A public page stopped at a command: who sees it, who may take it back (desktop-stopped-scenario.mjs)
const stoppedTest = process.env.DESKTOP_STOPPED === '1';
const coop = !startupTest && !anonTest && !moderationTest && !stoppedTest && (lifeTest || directTest || dungeon || shellTest || piTest || !!controlsFile || chatTest || reconcileGui || chessTest || notebookTest || lazyTest || trustTest || onboardTest || offlineTest || timeTravelTest || a11yTest || mobileTest || egressTest || filesTest || chaosTest || process.env.DESKTOP_COOP === '1' || !!packageFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.DESKTOP_E2E_PORT ?? 8796);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Everything else the before hook does: unpacking, installing, the host, the page's setup, deploy and claim
const SETUP_BOUND_MS = 900_000;
// The browser scenario, from the agent coming online to its last check
const SCENARIO_MS = 900_000;
const { say, step, mark, limit, current } = steps('desktop');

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
// In a Shared VM a launcher opens shared; its context menu (right-click) opens it privately instead
async function launchPrivately(page, selector) {
  await (await inDrawer(page, selector)).click({ button: 'right' });
  await page.locator('.wm-menu [data-item="open-private"]').click();
}
// An item of a window's ⋯ menu (window-menu.mjs): History, Undo my edit, Share a copy…
// (retried: an item such as Undo my edit appears once the window's own edit has settled)
async function windowMenu(win, item) {
  const page = win.page();
  await expect(async () => {
    if (!await page.locator('.wm-menu').count()) await win.locator('.wm-titlebar [data-action="window-menu"]').click();
    const entry = page.locator(`.wm-menu [data-item="${item}"]`);
    if (!await entry.count()) { await page.keyboard.press('Escape'); throw Error(`No ${item} in the window menu yet`); }
    await entry.click();
  }).toPass({ timeout: 30_000 });
}
async function inWelcome(page, selector) {
  if (await page.locator('#welcome').isHidden()) await page.locator('#open-tour').click();
  return page.locator(selector);
}

// The pinned Chronolog archives (scripts/lib/chronolog-archives.mjs)
const chronologArchives = async () => resolveChronologArchives(root);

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
  // The engine and kit come from dist, the page templates from this checkout: both must be one revision
  const stale = staleDist(root);
  if (stale) assert.fail(`Stale dist, so this run would test nothing: ${stale}`);
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const env = { ...process.env };
  delete env.TENDRIL_SANDBOX_ROOT;
  const RUN_MS = 300_000;
  const run = async (command, args) => (await execute(command, args, { cwd: app, env, timeout: RUN_MS, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await step('unpack the engine', RUN_MS, () => run('tar', ['-xzf', archive('engine'), '-C', engine]));
  const host = await step('start the packed host', 120_000, () => startPackedHost({ root, engine, directory, port: PORT }));
  try {
    // The release's OS images, before anything else uses the host (the workspace, like a user's, has no image package)
    await provideHostImages({ step, say }, host);
    await seedGuestAccount(host.accounts, BOB);
    await step('download and unpack the starter workspace', RUN_MS, async () => {
      const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`, { signal: AbortSignal.timeout(60_000) });
      assert.equal(source.status, 200);
      await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
      await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    });
    await cp(join(root, 'docs/tutorial/templates/commons'), join(app, 'templates/commons'), { recursive: true });
    await cp(join(root, 'docs/tutorial/templates/desktop'), join(app, 'templates/desktop'), { recursive: true });
    {
      // These controls are limited to the disposable browser fixture.
      const page = join(app,'templates/desktop/page.mjs');
      const worker = join(app,'templates/desktop/worker-extensions.mjs');
      const methods = 'methods: {';
      const code = await readFile(worker,'utf8');
      assert.ok(code.includes(methods));
      await writeFile(worker,code.replace(methods,methods+`
        'fixture.progress': () => ({
          finality:['authority',...app.session.genesis.domains.map(d => d.domain)].map(domain => app.session.finality(domain)),
          pending: app.status.pendingOperations,
          interrupted: [...app.session.interruptedFolds.keys()],
          online:app.session.online, error:app.status.syncError ?? null, writer:app.status.canAuthor,
        }),`));
      // The page's session (guarded while the History bar shows the past) is what the fixtures use.
      // The hooks go after the whole statement that assigns it, whatever wraps the guard: since
      // 62f85bee it is followRefusals(timeTravel.guard(...), ...), which an exact marker missed.
      const source = await readFile(page, 'utf8');
      const marker = source.match(/^[ \t]*session = [^\n]*timeTravel\.guard\(attachment\.session\)[^\n]*;[ \t]*$/m)?.[0];
      assert.ok(marker, 'page.mjs assigns its session from timeTravel.guard(attachment.session) in one statement');
      // Scenarios about saved GUI points hold one device's next save back and read the last one. The hold
      // wraps the page's session itself, so it needs nothing from how the page hands it on
      const holdSaves = !(controlsFile || reconcileGui || packageFile || chessTest) ? '' : `
        let guiGate;
        window.fixtureGuiHold = () => {
          window.fixtureGuiQueued = false;
          guiGate = new Promise(resolve => { window.fixtureGuiRelease = resolve; });
        };
        const pageSession = session;
        const holdingSubmit = async (update, ...rest) => {
          const savedPoint = update.updates?.find(item => item.topic === 'wm')?.input?.arguments?.point;
          if (savedPoint?.content) window.fixtureLastGuiSave = { point: savedPoint, read: () => pageSession.content.get(savedPoint.content, { cache: true }) };
          // What an app window saves: a checkpoint, or a package's committed step
          if (guiGate && (savedPoint || update.updates?.some(item => item.input?.command === 'commitStep'))) {
            const gate = guiGate;
            guiGate = null;
            window.fixtureGuiQueued = true;
            await gate;
          }
          const op = await pageSession.submit(update, ...rest);
          window.fixtureOperations.push(op);
          return op;
        };
        session = new Proxy(pageSession, { get(target, key) {
          if (key === 'submit') return holdingSubmit;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });`;
      let fixture = source.replace(marker,marker + holdSaves + `
        window.fixtureWrite=(path,text)=>os.file(path).writeText(text);
        window.fixtureKey = session.publicKeyHex;
        // A command recorded without this device trying it first
        window.fixtureRecord=async cmd=>{const op=await session.submit({domain:resolveDesktopDomain(session),operationId:'fixture.'+crypto.randomUUID(),attest:false,
          updates:[{topic:'os/desktop',command:'run',input:{command:{cmd,cwd:'/mnt/shared'}}}]});
          return op.materialized().then(done=>done.outcome,error=>error.code)};
        window.fixtureProgress = async () => ({canWrite:canWrite(),...await session.extensions.call('fixture.progress',[])});
        window.fixtureOperations = [];
        window.fixtureNotices = [];
        // Shared windows as they come and go (pid, ms since load), for a failure's diagnostics
        window.fixtureWinLog = [];
        new MutationObserver(list=>{
          for(const {addedNodes,removedNodes} of list) for(const [nodes,change] of [[addedNodes,'+'],[removedNodes,'-']])
            for(const node of nodes) if(node.matches?.('.wm-window.shared'))
              window.fixtureWinLog.push(change+(node.dataset.pid??node.dataset.winId??'?')+'@'+Math.round(performance.now()));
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
        // The fact ids the page log's history lists for these topics (what a moment link may name)
        window.fixtureFacts = async topics => {
          const ids = [];
          for (let cursor, page; !page || page.more; cursor = page.next) {
            page = await session.history({ topics, limit: 200, ...(cursor ? { cursor } : {}) });
            for (const command of page.commands ?? []) if (!command.withdrawn) ids.push(command.factId);
          }
          return ids;
        };
        window.fixtureWriter = () => session.can('write');
        // The forks the page log's history lists: the child, its fold outcome and whether it is final. Every
        // topic, as each process has its own (proc-tree/<pid>)
        window.fixtureForks = async () => {
          const forks = [];
          for (let cursor, page; !page || page.more; cursor = page.next) {
            page = await session.history({ limit: 200, ...(cursor ? { cursor } : {}) });
            for (const command of page.commands ?? []) for (const part of command.parts ?? []) {
              const args = part.input?.arguments ?? part.input;
              if (!command.withdrawn && part.command === 'fork' && args?.childPid) forks.push({ childPid: args.childPid, outcome: part.outcome ?? null, final: command.final });
            }
          }
          return forks;
        };
        // The wm windows this tab's view holds, and the procs and wm writes its history lists with each part's outcome
        window.fixtureWm = async () => {
          const windows = (snapshot.wm?.list ?? []).map(w => w.id+':'+(w.pid ?? ''));
          const page = await session.history({ topics: ['procs', 'wm'], limit: 40 }).catch(e => ({ error: e.message }));
          const writes = (page.commands ?? []).slice(-24).map(c => [String(c.factId).slice(0, 8), c.final, c.withdrawn ?? false,
            (c.parts ?? []).map(p => { const a = p.input?.arguments ?? p.input ?? {}; return [p.topic, p.command, p.outcome ?? null, p.rejectionCode ?? null, a.childPid ?? a.pid ?? a.id ?? null].join(' '); })]);
          return { windows, writes, error: page.error ?? null, winLog: window.fixtureWinLog.slice(-30) };
        };
        window.fixtureLazy = refs => session.extensions.call('lazy.counters',[refs]);
        window.fixtureProcRoots = () => sharedProcesses().map(p => ({pid:p.pid,checkpointRoot:p.checkpointRoot ?? null}));
        window.fixtureLocalProcs = () => localProcesses().map(p => ({pid:p.pid,status:p.status}));
        // The tree a shared window's process lives in, while the window is open
        window.fixtureProcTopic = pid => snapshot.wm?.list?.find(w => w.pid === pid)?.procTopic ?? null;
        // The process record as the log holds it, whether or not a window shows it
        window.fixtureProcRecord = async (topic, pid) => {
          const view = await session.readView();
          try {
            const proc = await view.query(topic, { query: 'get', arguments: { pid } });
            return proc ? { status: proc.status, exitCode: proc.exitCode ?? null, steps: (proc.stepHistory ?? []).length } : null;
          } finally { view.release?.(); }
        };
      `);
      if (filesTest) {
        const watch = 'createSilenceWatch({';
        assert.ok(fixture.includes(watch));
        fixture = fixture.replace(watch, `${watch}\n    limit: Number(localStorage.getItem('${SILENT_STEPS_KEY}')) || undefined,`);
      }
      if (controlsFile) {
        const catalog = join(app,'templates/desktop/gui-catalog.mjs');
        await cp(controlsFile,join(app,'templates/desktop/offline-form.json'));
        await writeFile(catalog,(await readFile(catalog,'utf8')) +
          "\ncatalog.push({id:'offline-form',title:'Sum',runtime:'controls',project:'json'});\n");
      }
      await writeFile(page,fixture);
    }
    const setupText = await readFile(join(app, 'setup.mjs'), 'utf8');
    await writeFile(join(app, 'setup.mjs'), setupText.replace('console.error(`${error.code??error.name}: ${error.message}`)', 'console.error(error?.stack ?? error)'));
    const pack = async name => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))]));
      return join(directory, result[0].filename);
    };
    await step('install the public archives', 2 * RUN_MS, async () => {
      const chronolog = await chronologArchives();
      if (process.env.DESKTOP_TEST_SESSION) chronolog.session = process.env.DESKTOP_TEST_SESSION;
      await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
        archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
        await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    });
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
    await step('workspace init', RUN_MS, () => node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'desktop-pilot']));
    const page = await step('create the desktop page', RUN_MS, () => node([join(app, 'setup.mjs'), 'new', 'desktop', '--template', 'desktop', '--name', 'Chronolog Desktop', '--icon', '🖥️']));
    await step('init the page', RUN_MS, () => node([join(app, 'setup.mjs'), 'init', 'desktop', '--access', anonTest || moderationTest || stoppedTest ? 'write-anonymous' : 'write']));
    await step('deploy the page', RUN_MS, () => node([join(app, 'setup.mjs'), 'deploy', 'desktop']));
    const record = await jsonFile(join(app, '.tendriller/pages', page.id, 'page.json'));
    const claim = await fetch(record.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` }, signal: AbortSignal.timeout(60_000) });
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
    await within(host.dispose(), 30_000, 'host dispose');
    throw error;
  }
}

const scenarioName = /** @type {[string | boolean | undefined, string][]} */ ([
  [lifeTest, 'Life reconnect and writer handoff'],
  [directTest, 'Direct desktop previews, durable edits and reconnect'],
  [startupTest, 'Desktop private startup, verified handoff and unavailable workspace'],
  [anonTest, 'Desktop anonymous collaboration, links, Invite and closing'],
  [moderationTest, 'Desktop moderation: who can do what, terminals for members, kick, ban with undo, and unban'],
  [stoppedTest, 'Desktop stopped at a command: who sees it, who may take it back, and everyone goes on'],
  [dungeon, 'Shared dungeon'],
  [shellTest, 'Shared shell across two browsers'],
  [piTest, 'Desktop agent connection and shared Pi terminal'],
  [controlsFile, 'Desktop unmodified Wasm control app'],
  [chatTest, 'Desktop room, two peers and reviewed assistant files'],
  [reconcileGui, 'Desktop GUI reconciliation and durable conflict recovery'],
  [chessTest, 'Desktop Chess: shared moves, a refused concurrent move, a verified engine move and a fork'],
  [notebookTest, 'Desktop Notebook: merged cell edits, one shared kernel, and a forked kernel that diverges'],
  [lazyTest, 'Desktop lazy replicas: closed windows fold without running, opening renders, acting runs'],
  [trustTest, 'Desktop trust: a peer result shows signed, Verify checks it, a file names its command'],
  [onboardTest, 'Desktop onboarding: alone invitation, a second device joins, live presence and the tour'],
  [offlineTest, 'Desktop offline: edits wait on the device and sync on reconnect'],
  [timeTravelTest, 'Desktop time travel: rm -rf, scrub back, restore, fork from there, and a link to the moment'],
  [a11yTest, 'Desktop keyboard only (windows, terminal, help, panes, minimise, close, theme), then axe-core, 200% zoom and forced colours'],
  [mobileTest, 'Desktop on a phone: one window at a time, swipes, and the key bar\'s Ctrl-C stops a program'],
  [egressTest, 'Desktop network access: pip asks the browser of who started it, Revoke, and a refusal fetches nothing'],
  [filesTest, 'Desktop programs: a long paste arrives, a silent program asks, and the files one writes are saved, watched, left or private'],
  [chaosTest, 'Desktop chaos: two people, lost networks, closed tabs and host restarts; what was confirmed is kept once'],
  [packageFile, 'Desktop package installation, own-browser steps and recovery'],
  [coop, 'Desktop WM E2E co-op, admission, replay and disconnect'],
  [true, 'Desktop WM E2E private shell, Shared Terminal, Game of Life, forks and promotion'],
]).find(([enabled]) => enabled)[1];

const directory = ownedTempDir('tdesktop-');
let w;
before(async () => { w = await world(directory); }, { timeout: FILL_BOUND_MS + SETUP_BOUND_MS });
after(async () => {
  if (w) await within(w.host.dispose(), 30_000, 'host dispose');
  if (directory.startsWith(join(tmpdir(), 'tdesktop-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
}, { timeout: 90_000 });

test(DESKTOP_BROWSER === 'chromium' ? scenarioName : `${scenarioName} (${DESKTOP_BROWSER})`, { timeout: SCENARIO_MS + DIAGNOSTICS_MS }, async () => {
  limit(SCENARIO_MS);
  let browser, agent, launched;
  const contexts = [];
  const logs = [];
  const assertHealthy = () => assert.deepEqual(logs.filter(line =>
    line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')), []);
  const events = [];
  try {
    await step('the agent comes online', 130_000, async () => {
      agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
      await agent.waitFor(value => value.page === w.pageId && value.canAuthor === true, 'agent online for desktop', 120_000);
    });
    await step(`launch ${DESKTOP_BROWSER}`, 120_000, async () => {
      launched = await launchDesktopBrowser({ port: PORT, chromiumOptions: fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }) });
      ({ browser, contextOptions } = launched);
      traceBrowser(browser);
    });

    const openUser = async (name, token, url) => {
      const ctx = await browser.newContext({ ...contextOptions, viewport: { width: 1280, height: 860 }, ...(mobileTest && name === 'bob' ? PHONE : {}) });
      contexts.push(ctx);
      ctx.on('page', p => {
        p.on('crash', () => logs.push('[browser:pageerror] renderer crashed'));
        p.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
        // A failed response names its URL (a console 404 does not): a page module that fails starts the boot retry
        p.on('response', r => { if (r.status() >= 400 && r.status() !== 429) logs.push(`[${name}:http] ${r.status()} ${r.request().resourceType()} ${r.url().slice(0, 200)}`); });
        p.on('requestfailed', r => logs.push(`[${name}:requestfailed] ${r.resourceType()} ${r.url().slice(0, 200)} ${r.failure()?.errorText ?? ''}`));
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
      if (stoppedTest) await withoutVerifier(ctx);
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
        // A console 404 names no URL; the log does
        if(r.status()===404) logs.push('['+name+':404] '+new URL(r.url()).pathname);
      });
      await tab.goto(url);
      await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      await tab.locator('#status a', { hasText: 'Sign in' }).click();
      await chooseSeparateAccess(tab);
      await tab.waitForFunction(() => (
        !document.querySelector('#status a') &&
        document.documentElement.dataset.osMode === 'shared' &&
        document.getElementById('open-life')?.disabled === false &&
        document.getElementById('open-pi')?.disabled === false
      ), null, { timeout: 90_000 });
      // A regular arrival needs a local decision before interacting with
      // another device's windows. The onboarding scenario exercises that step.
      if (!(onboardTest && name === 'bob') && await tab.locator('#welcome').isVisible())
        await tab.locator('.welcome-enter').click();
      return tab;
    };

    // The scenario, bounded by what is left of SCENARIO_MS; mark() names its stages
    await step(scenarioName, SCENARIO_MS, async () => {
    if (anonTest) {
      mark('anonymous collaboration');
      await checkAnonymous(browser, w, contexts, logs);
      assertHealthy();
      return;
    }
    if (moderationTest) {
      mark('moderation');
      const owner = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl);
      await checkModeration(owner, url => openGuest(browser, url, { contextOptions, contexts, logs }), { publicUrl: w.publicUrl });
      assertHealthy();
      return;
    }

    if (stoppedTest) {
      mark('stopped at a command');
      await installStopping(w, agent);
      const ada = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl), bob = await openUser('bob', BOB.token, w.publicUrl);
      await checkStopped({ ada, bob, shots: process.env.DESKTOP_SHOTS,
        openGuest: () => openGuest(browser, w.publicUrl, { contextOptions, contexts, logs, prepare: withoutVerifier }) });
      assertHealthy();
      return;
    }

    if (coop) {
      // Early returns in individual flows must still fail on either peer's crash.
      const owner = await openUser('ada', FIXTURE_OWNER.token, w.pageUrl);
      if (onboardTest) {
        mark('onboarding');
        // Bob opens the link Ada's invitation shows
        await checkOnboard(owner, link => openUser('bob', BOB.token, link), { launch });
        assertHealthy();
        return;
      }
      if (a11yTest) {
        mark('keyboard and accessibility');
        await checkA11y(owner);
        await auditA11y(owner, { launch });
        assertHealthy();
        return;
      }
      const visitor = await openUser('bob', BOB.token, w.publicUrl);
      mark('two peers');
      const keys = await Promise.all([owner,visitor].map(page=>page.evaluate(()=>window.fixtureKey)));
      for (const key of keys) assert.ok(key,'missing signed browser identity');
      assert.notEqual(.../** @type {[unknown, unknown]} */ (keys));
      await exercisePeers(owner,visitor);
      assertHealthy();
      return;
    }

    mark('0. Zero-sign-in private proof');
    // 0. Zero-sign-in private proof: an anonymous visitor runs the Pi agent, changes its model and O(1) forks it with 0 log writes
    {
      const anonCtx = await browser.newContext({ ...contextOptions, viewport: { width: 1280, height: 860 } });
      contexts.push(anonCtx);
      anonCtx.on('page', p => {
        p.on('crash', () => logs.push('[browser:pageerror] renderer crashed'));
        p.on('pageerror', e => logs.push(`[anon:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[anon:console] ${m.text()}`); });
        p.on('response', r => { if (r.status() >= 400 && r.status() !== 429) logs.push(`[anon:http] ${r.status()} ${r.request().resourceType()} ${r.url().slice(0, 200)}`); });
        p.on('requestfailed', r => logs.push(`[anon:requestfailed] ${r.resourceType()} ${r.url().slice(0, 200)} ${r.failure()?.errorText ?? ''}`));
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
        mark('0.1 a private app before the workspace opens');
        await (await inWelcome(anon, '#try-history')).click();
        const privateApp = anon.locator('.wm-window.local[data-local-app="fifteen"]');
        await privateApp.waitFor();
        await anon.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(mark => /** @type {PerformanceMark} */ (mark).detail.id === 'fifteen'));
        const iframe = privateApp.locator('iframe');
        const puzzle = await (await iframe.elementHandle()).contentFrame();
        const canvas = puzzle.locator('#puzzlecanvas');
        // "Rewind it yourself" opens Fifteen with three recorded moves (desktop-scenes.mjs)
        await expect(privateApp.locator('.local-history output')).toHaveText('4 / 4', { timeout: 30_000 });
        const original = await canvas.evaluate(surface => surface.toDataURL());
        await puzzle.locator('#new').click();
        await puzzle.waitForFunction(previous => /** @type {HTMLCanvasElement} */ (document.querySelector('#puzzlecanvas')).toDataURL() !== previous, original);
        await expect(privateApp.locator('.local-history output')).toHaveText('5 / 5');
        await iframe.evaluate(frame => { frame.dataset.startupFrame = 'unchanged'; });
        assert.equal(await anon.locator('.wm-window.shared').count(), 0);
        // A visitor who cannot write here is in a private VM: every window opens privately
        assert.equal(await anon.evaluate(() => document.documentElement.dataset.osMode), 'private');
        mark('0.2 queued launches');
        await launch(anon, '#open-local-shell');
        await launch(anon, '#open-local-shell');
        await expect(anon.locator('#status')).toContainText('1 queued');
        assert.equal(await anon.locator('.wm-window[data-win-kind="terminal"]').count(), 0);
        assert.equal(writes.length, 0);
      } finally {
        releaseConfiguration();
      }
      mark('0.3 the workspace opens: queued shell, Sign in');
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
        await (await inWelcome(unavailable, '#try-history')).click();
        await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(mark => /** @type {PerformanceMark} */ (mark).detail.id === 'fifteen'));
        await expect(unavailable.locator('.wm-window.local[data-local-app="fifteen"]')).toHaveCount(1);
        await expect(unavailable.locator('html')).toHaveAttribute('data-os-mode', 'private');
        assert.equal(await unavailable.evaluate(() => performance.getEntriesByName('desktop.session-ready').length), 0);
        await (await inDrawer(unavailable, `[data-resume="${savedCopy}"]`)).click();
        const restored = unavailable.locator(`[data-win-id="local-app-${savedCopy}"]`);
        await expect(restored.locator('.local-history output')).toHaveText('5 / 5');
        await restored.locator('iframe:not([inert])').waitFor();
        assertHealthy();
        return;
      }
      mark('0.4 Welcome and launchers ready');
      await anon.locator('#sb-session[data-mode="private"]', { hasText: 'Private VM' }).waitFor({ timeout: 15_000 });
      await (await inWelcome(anon, '.tour-hero h2')).waitFor();
      await anon.locator('.tour-hero h2', { hasText: 'A shared UNIX sandbox for agents and the apps you build.' }).waitFor({ timeout: 15_000 });
      await anon.locator('#launch-demo').waitFor({ timeout: 15_000 });
      await anon.waitForFunction(() => document.getElementById('open-pi')?.disabled === false, null, { timeout: 60_000 });
      // The primary scene for a visitor who cannot write here: a private terminal runs the example
      // program from this browser's own copy, with no shared writes
      mark('0.5 the demo terminal runs Python privately');
      await anon.locator('#launch-demo').click();
      await anon.locator('.wm-window.local[data-win-kind="terminal"] .cterm-screen', { hasText: 'total = 100  # live in memory' })
        .waitFor({ state: 'attached', timeout: 60_000 });
      assert.equal(await anon.locator('.wm-window.shared').count(), 0);
      // Close demo windows so the Pi fork proof starts clean: each goes at once (a closing window
      // is gone from the page well within a second, whatever its process still does), and the
      // program the demo's terminal started ends with its window.
      mark('0.6 close the demo and its processes end');
      const demoProcs = await anon.evaluate(() => window.fixtureLocalProcs());
      assert.ok(demoProcs.some(p => p.status === 'waiting'), JSON.stringify(demoProcs));
      const open = anon.locator('.wm-window:not([hidden]):not(.os-closing)');
      while (await open.count() > 0) {
        const id = await open.first().getAttribute('data-win-id');
        await open.first().locator('button[data-action="close"]').click();
        await anon.locator(`.wm-window[data-win-id="${id}"]`).waitFor({ state: 'detached', timeout: 5_000 });
      }
      await anon.waitForFunction(() => window.fixtureLocalProcs().every(p => ['exited', 'killed'].includes(p.status)), null, { timeout: 30_000 });
      mark('0.7 private Pi, its model and an O(1) fork');
      await launch(anon, '#open-pi');
      const anonPi = anon.locator('.wm-window.local[data-app-name="pi"]').first();
      await anonPi.waitFor({ timeout: 60_000 });
      await piModel(anon, anonPi, 'delta');
      await anonPi.locator('button[data-action="fork"]').click();
      await anon.waitForFunction(() => document.querySelectorAll('.wm-window.local[data-app-name="pi"]').length === 2, null, { timeout: 60_000 });
      mark('0.8 the inspector checkpoint in IndexedDB');
      await anon.locator('#sb-settings').click();
      await anon.locator('#tab-settings').click();
      await anon.locator('#workspace-inspector summary').click();
      const inspector = anon.locator('#inspector-data');
      await inspector.waitFor({ state: 'visible' });
      const checkpoint = /Checkpoint: cas:sha256-([a-f0-9]{64})/u.exec(await inspector.textContent())?.[1];
      assert.ok(checkpoint, 'the scratchpad produces a real checkpoint');
      const matchingKeys = await anon.evaluate(async hash => {
        const databases = (await indexedDB.databases()).filter(db => db.name?.startsWith('chronolog-data:'));
        if (!databases.length) throw new Error('Expected the page owner to use IndexedDB.');
        const hits = [];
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
          for (const key of keys) {
            const s = String(key);
            if (s.includes(hash)) hits.push(s);
          }
        }
        return hits;
      }, checkpoint);
      // Private VM mode persists local checkpoints in IndexedDB strictly inside the isolated `lp/`
      // private-branch overlay and never leaks them into the shared log's `cas/` namespace.
      assert.ok(matchingKeys.length > 0, 'private persisted checkpoint should be saved in local IndexedDB overlay');
      assert.deepEqual(
        matchingKeys.filter(k => !k.startsWith('lp/')),
        [],
        `private checkpoint must stay isolated under lp/, leaked into: ${matchingKeys.join(', ')}`,
      );
      mark('0.9 the phone dock');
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

    const typeInTerm = (page, win, line) => typeCommand(page, win.locator('.xterm'), line);

    mark('1. Private Shell using the same scratchpad as local apps');
    // 1. Private Shell using the same scratchpad as local apps. A member's new windows open shared
    // by default: Ada opens this one privately (the launcher's context menu); the next opens shared.
    assert.equal(await tabA.evaluate(() => document.documentElement.dataset.osMode), 'shared');
    await launchPrivately(tabA, '#open-local-shell');
    const localWin = tabA.locator('.wm-window.local[data-win-kind="terminal"]').first();
    await localWin.waitFor({ timeout: 15_000 });
    await localWin.locator('.xterm').waitFor({ timeout: 15_000 });
    await typeInTerm(tabA, localWin, 'printf "draft-42" > /mnt/shared/draft.txt && cat /mnt/shared/draft.txt');
    await waitForOutputLine(localWin.locator('.cterm-screen'), 'draft-42');
    assert.equal(await localWin.locator('[data-action="publish"]').count(), 0);
    // Tab B must NOT see Tab A's private local ephemeral window!
    assert.equal(await tabB.locator('.wm-window').count(), 0, 'ephemeral local window must stay strictly in Tab A');


    // The Terminal launcher opens the Shared Terminal while new windows open shared.
    await launch(tabB, '#open-local-shell');
    const sharedShell = tabB.locator('.wm-window.shared[data-win-kind="terminal"]').first();
    await sharedShell.locator('.xterm').waitFor({ timeout: 15_000 });

    mark('2. Both members type into the one Shared Terminal at once');
    // 2. Both members type into the one Shared Terminal at once. Input refused only because the
    // other's input moved the shared process and file topics is planned again; both land.
    const sharedShellA = tabA.locator('.wm-window.shared[data-win-kind="terminal"]').first();
    await sharedShellA.locator('.xterm').waitFor({ timeout: 60_000 });
    await Promise.all([
      typeInTerm(tabA, sharedShellA, 'echo from-ada-42'),
      typeInTerm(tabB, sharedShell, 'echo concurrent-42'),
    ]);
    for (const win of [sharedShellA, sharedShell]) {
      for (const line of ['from-ada-42', 'concurrent-42']) {
        await waitForOutputLine(win.locator('.cterm-screen'), line);
      }
    }
    // No input is left refused or held for review once both have settled.
    await sharedShellA.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 30_000 });
    await sharedShell.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 30_000 });

    mark('3. Game of Life');
    // 3. Game of Life (the shared simulation `life`): every tab runs the engine and shows one board
    await launch(tabA, '#open-life');
    const lifeWinA = tabA.locator('.wm-window.shared[data-app-name="life"]').first();
    await lifeWinA.locator('.sim-view').waitFor({ timeout: 60_000 });
    simWindows.life = await lifeWinA.getAttribute('data-win-id');
    const life = simSelector('life');
    const lifeView = tab => tab.locator(life);
    // Game of Life is an inline open-canvas simulation: Bob sees it live right away without an
    // Open gate, and Ada plays from the moment she opens it, with no players panel shown.
    await lifeView(tabB).waitFor({ timeout: 60_000 });
    await tabA.waitForFunction(at => Number(document.querySelector(at)?.dataset.seat) >= 0, life, { timeout: 30_000 });
    await expect(lifeView(tabA).locator('.sim-people')).toBeHidden();
    await lifeView(tabA).locator('[data-sim="pause"]').click();
    for (const tab of [tabA, tabB]) await tab.waitForFunction(at => document.querySelector(at)?.dataset.paused === 'true', life, { timeout: 30_000 });
    const before = (await lifeState(tabA, life)).generation;
    await lifeGeneration(tabB, life, before);
    await lifeView(tabA).locator('[data-sim="step"]').click();
    await lifeGeneration(tabA, life, before + 1);
    // Stepping a paused board ends its segment at once: the stepped moment is sealed as soon as the
    // step's fact folds (simulation-runtime's freeze rule), not when the match clock reaches it
    const steppedTo = Number(await lifeView(tabA).evaluate(view => view.dataset.closed));
    assert.ok(steppedTo > 0, 'the step closed its segment');
    // Tab B renders the same generation
    await lifeGeneration(tabB, life, before + 1);
    // A signed-in guest, not a writer, can watch and rewind the board and take over from a sealed
    // moment: a take-over opens a new shared window, which the wm topic accepts from a guest within its
    // window limit (domain.mjs launch with a source, 99a6f717), as the Desktop's canWrite offers it.
    assert.equal(await tabB.evaluate(() => window.fixtureWriter()), false);
    await lifeView(tabB).locator('[data-sim="rewind"]').click();
    await tabB.waitForFunction(at => document.querySelector(at)?.dataset.scrub, life, { timeout: 60_000 });
    await expect(lifeView(tabB).locator('[data-sim="takeover"]')).toBeEnabled();
    await lifeView(tabB).locator('[data-sim="live"]').click();

    mark('3b. The Pi agent is the proc-tree program');
    // 3b. The Pi agent is the proc-tree program: an O(1) CoW fork of its process. On a page that
    // collaborates by default, a guest who may type into a process may fork it too: its spawn takes the
    // room's process permissions (roomProcessPermissions, 596751b6), which give guests fork with deliver.
    await launch(tabA, '#open-pi');
    const piWinA = tabA.locator('.wm-window.shared[data-app-name="pi"]').first();
    await piWinA.waitFor({ timeout: 60_000 });
    const origPid = await piWinA.getAttribute('data-pid');
    await piModel(tabA, piWinA, 'alpha');
    const piWinB = tabB.locator(`.wm-window.shared[data-pid="${origPid}"]`);
    // Bob plays in Life and typed in the Shared Terminal: Ada's Pi waits in his taskbar, with a notice
    // (stage-arrivals.mjs), until he looks at it
    await showWindow(tabB, await piWinA.getAttribute('data-win-id'), 'Pi');
    await piWinB.locator('.cterm-screen', { hasText: 'model:alpha' }).waitFor({ state: 'attached', timeout: 60_000 });
    await piWinA.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 15_000 });
    const forkButton = piWinB.locator('button[data-action="fork"]');
    const forkedWinB = tabB.locator(`.wm-window.shared[data-app-name="pi"]:not([data-pid="${origPid}"])`).first();
    // Ada lets Bob in while his fork is still on its way to the host. The host judges a guest's write
    // by who it was at the write's author time, so an admission after it takes nothing back (Chronolog
    // 6df87076; before it, the fork vanished from both tabs and from history): the fork lands in both
    // tabs and in the page's history, and nothing is refused (refused-writes.mjs). Everything goes on
    // from there; that it also became final is checked at the end.
    const bobKey = await tabB.evaluate(() => window.fixtureKey);
    assert.equal(await tabB.evaluate(() => window.fixtureWriter()), false);
    await forkButton.click();
    await tabA.evaluate(key => window.fixtureAdmit(key), bobKey);
    await forkedWinB.waitFor({ timeout: 60_000 });
    await forkedWinB.locator('.cterm-screen', { hasText: 'model:alpha' }).waitFor({ state: 'attached', timeout: 60_000 });
    const guestForkPid = await forkedWinB.getAttribute('data-pid');
    await tabB.waitForFunction(() => window.fixtureWriter(), null, { timeout: 60_000 });
    // Not waitForFunction: it takes a promise for a yes
    const guestFork = (tab, final, timeout) => expect.poll(() => tab.evaluate(async pid => (await window.fixtureForks()).filter(f => f.childPid === pid), guestForkPid),
      { timeout }).toEqual([{ childPid: guestForkPid, outcome: 'accepted', final }]);
    for (const tab of [tabA, tabB]) {
      await guestFork(tab, expect.any(Boolean), 30_000);
      // In Ada's tab Bob's fork waits in her taskbar: she plays in Life and works in her Pi
      await tab.locator(`.wm-window.shared[data-pid="${guestForkPid}"]`).waitFor({ state: 'attached', timeout: 30_000 });
    }
    await expect(tabB.locator('#sb-refused')).toBeHidden();

    // Change the FORKED agent's model -> the fork says beta while the original keeps alpha
    await piModel(tabB, forkedWinB, 'beta');
    // The forked window is usable on provisional state: the input shows at once and the pill
    // clears as soon as it is signed into the session (saved, so it survives the reload below).
    // Nothing waits for settlement, and the pill never says so.
    // History stays hidden until asked for: its ⋯ menu offers it once the fork has two steps
    await windowMenu(forkedWinB, 'history');
    await forkedWinB.locator('.scrubber-bar:not([hidden])').waitFor({ timeout: 15_000 });
    await forkedWinB.locator('.wm-sync-pill').waitFor({ state: 'hidden', timeout: 15_000 });
    assert.ok(!(await tabB.evaluate(() => window.fixtureNotices)).some(text => /settlement/u.test(text)),
      'saved input is never shown as awaiting settlement');
    assert.equal(await piWinA.locator('.cterm-screen', { hasText: 'model:beta' }).count(), 0);

    // Time-Travel Frame Scrubber: scrub the forked window back locally (0 log facts), fork that step and return to Live
    const forkedPid = await forkedWinB.getAttribute('data-pid');
    await tabB.reload();
    const reloadedFork = tabB.locator(`.wm-window.shared[data-pid="${forkedPid}"]`);
    const scrubberB = reloadedFork.locator('.scrubber-bar:not([hidden])');
    await windowMenu(reloadedFork, 'history');
    await scrubberB.waitFor({ timeout: 15_000 });
    await scrubberB.locator('input[type="range"]').evaluate(el => {
      el.value = '0';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await reloadedFork.locator('.wm-titlebar button[data-action="fork"]', { hasText: 'Fork step' }).click();
    await tabA.locator('[data-app-name="pi"] .wm-title', { hasText: 'fork at step' }).waitFor({ state: 'attached', timeout: 45_000 });
    await scrubberB.locator('button', { hasText: 'Live' }).click();
    await reloadedFork.locator('.cterm-screen', { hasText: 'model:beta' }).waitFor({ state: 'attached', timeout: 15_000 });
    // Leave one Pi window for step 9: the owner closes every copy, and their processes end
    for (const id of await tabA.locator('.wm-window.shared[data-app-name="pi"]').evaluateAll(wins => wins.map(win => win.dataset.winId))) {
      await tabA.locator(`.wm-window[data-win-id="${id}"] [data-action="close"]`).evaluate(button => button.click());
    }
    await expect(tabB.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });

    mark('3c. Now a writer');
    // 3c. Now a writer, B takes over from the latest sealed moment: a second shared board starts
    // there at the stepped generation, and the original goes on without it
    await lifeView(tabB).waitFor({ timeout: 60_000 });
    mark('3c.1 B sees the stepped moment sealed');
    await tabB.waitForFunction(([at, tick]) => Number(document.querySelector(at)?.dataset.sealed) >= tick, [life, steppedTo], { timeout: 15_000 });
    mark('3c.2 rewind and take over');
    await lifeView(tabB).evaluate(view => { delete view.dataset.scrub; });
    await lifeView(tabB).locator('[data-sim="rewind"]').click();
    await tabB.waitForFunction(at => document.querySelector(at)?.dataset.scrub, life, { timeout: 60_000 });
    await expect(lifeView(tabB).locator('[data-sim="takeover"]')).toBeEnabled({ timeout: 30_000 });
    await lifeView(tabB).locator('[data-sim="takeover"]').click();
    mark('3c.3 the copy runs in both tabs');
    const lifeCopy = `.wm-window.shared[data-app-name="life"]:not([data-win-id="${simWindows.life}"]) .sim-view`;
    // Bob's copy takes his stage. For Ada it is someone else's window: an idle stage place, or her
    // taskbar with a notice while she uses the stage (stage-arrivals.mjs); she looks at it there.
    // Inline Game of Life mounts live in Ada's tab without an observed-window Open gate.
    const copyId = await tabB.locator(lifeCopy).first().evaluate(view => view.closest('.wm-window').dataset.winId);
    await showWindow(tabA, copyId, 'Game of Life');
    for (const tab of [tabA, tabB]) await lifeGeneration(tab, lifeCopy, before + 1);
    await lifeView(tabB).locator('[data-sim="live"]').click();
    // Ada looked at the copy: her taskbar (or stacked menu) brings the original back
    mark('3c.4 back to the original, which steps on');
    await showWindow(tabA, simWindows.life, 'Game of Life');
    await lifeView(tabA).locator('[data-sim="step"]').click();
    await lifeGeneration(tabB, life, before + 2);
    await lifeGeneration(tabB, lifeCopy, before + 1);

    mark("4. Shared windows reach the other tab's taskbar");
    // 4. Shared windows reach the other tab's taskbar, while maximizing stays local per tab!
    await tabA.locator('.wm-window.focused [data-action="maximize"]').click();
    await expect(tabA.locator('#desktop')).toHaveClass(/layout-focus/);
    await expect(tabB.locator('#desktop')).not.toHaveClass(/layout-focus/);
    await tabA.locator('.wm-window.focused [data-action="maximize"]').click();
    await expect(tabA.locator('#desktop')).not.toHaveClass(/layout-focus/);
    await tabB.waitForFunction(
      () => [...document.querySelectorAll('#window-tabs .wtab:not([data-tab-win-id="welcome"])')]
        .reduce((n, el) => n + Math.max(1, Number(el.querySelector('b')?.textContent) || 1), 0) >= 3,
      null,
      { timeout: 30_000 },
    );

    mark('5. Promote an actual private checkpoint into the shared workspace');
    // 5. Promote an actual private checkpoint into the shared workspace, without replaying its steps.
    await launchPrivately(tabA, '#open-pi');
    const privatePi = tabA.locator('.wm-window.local[data-app-name="pi"]').first();
    await privatePi.waitFor({ timeout: 60_000 });
    await piModel(tabA, privatePi, 'gamma');
    // A private window keeps its scope; its ⋯ menu shares a copy of it with the Shared VM
    await windowMenu(privatePi, 'share-copy');
    const sharedCopy = tabB.locator('.wm-window.shared[data-app-name="pi"]').filter({ hasText: 'shared copy' });
    // Ada's copy reaches Bob's stage or, while he uses it, his taskbar with a notice
    await sharedCopy.waitFor({ state: 'attached', timeout: 45_000 });
    await showWindow(tabB, await sharedCopy.getAttribute('data-win-id'), 'Pi');
    await sharedCopy.locator('.xterm:visible').click();
    await tabB.keyboard.type('/model', { delay: 10 });
    await tabB.keyboard.press('Enter');
    await sharedCopy.locator('.cterm-screen', { hasText: 'Current model: gamma' }).waitFor({ state: 'attached', timeout: 45_000 });
    await tabA.locator('.wm-window.shared[data-app-name="pi"] [data-action="close"]').first().evaluate(button => button.click());
    await expect(tabB.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });
    await privatePi.locator('[data-action="close"]').evaluate(button => button.click());

    mark('6. The Quick Command Palette opens Files');
    // 6. The Quick Command Palette opens Files.
    await tabA.click('#open-palette');
    await tabA.locator('#cmd-palette:not([hidden])').waitFor({ timeout: 10_000 });
    await tabA.fill('#palette-input', 'Files');
    await tabA.locator('.palette-item', { hasText: 'Files' }).first().click();

    // Dedicated VFS File Explorer (tree + CodeMirror 6 + create file)
    const feWin = tabA.locator('[data-win-kind="file-explorer"]').first();
    await feWin.waitFor({ timeout: 15_000 });
    await feWin.locator('.fe-node[data-fe-path="/shared/app/page.tsx"]').waitFor({ timeout: 15_000 });
    await feWin.locator('.cm-editor').waitFor({ timeout: 15_000 });
    await feWin.locator('button[data-fe-action="new-file"]').click();
    await feWin.locator('.fe-create-bar input').fill('explorer-test.md');
    await feWin.locator('button[data-fe-action="create-confirm"]').click();
    await feWin.locator('.fe-node[data-fe-path="/shared/app/explorer-test.md"]').waitFor({ timeout: 20_000 });

    mark('8. Forks & Community Gallery');
    // 8. Forks & Community Gallery (named fork + description + public link option)
    await launch(tabA, '#open-forks');
    const forksWin = tabA.locator('[data-win-kind="forks-gallery"]').first();
    await forksWin.waitFor({ timeout: 15_000 });
    // A short flow: a filled-in name and Fork; description and listing wait under Options
    await expect(forksWin.getByLabel('New page name')).not.toHaveValue('', { timeout: 15_000 });
    await expect(forksWin.getByRole('button', { name: 'Fork', exact: true })).toBeVisible();
    await expect(forksWin.locator('input[placeholder*="description" i]')).toBeHidden();
    await forksWin.locator('details.options > summary').click();
    await forksWin.locator('input[placeholder*="description" i]').waitFor({ timeout: 15_000 });
    const publicForkLabel = forksWin.locator('label', { hasText: 'List as a public fork on this page' });
    await publicForkLabel.waitFor({ timeout: 15_000 });
    const publicForkBox = publicForkLabel.locator('input[type="checkbox"]');
    if (!(await publicForkBox.isChecked())) await publicForkBox.check();
    const anonWriteLabel = forksWin.locator('label', { hasText: 'Allow anonymous shared participation' });
    await anonWriteLabel.waitFor({ timeout: 15_000 });
    assert.equal(await anonWriteLabel.locator('input[type="checkbox"]').isChecked(), true, 'listed public forks must default to anonymous shared participation');

    mark('9. Pi Agent');
    // 9. Pi Agent, the other packaged continuation app, answers in a shared terminal.
    await checkPi(tabA);

    mark('10. Signed-in owner clicks #launch-demo');
    // 10. Signed-in owner clicks #launch-demo: the fork scene opens a shared terminal that the
    // other browser sees running the seeded program, without CODEC_ASSERTION_NON_LOG_TARGET.
    await (await inWelcome(tabA, '#launch-demo')).click();
    await tabB.locator('.wm-window.shared[data-win-kind="terminal"] .cterm-screen', { hasText: 'total = 100  # live in memory' })
      .waitFor({ state: 'attached', timeout: 60_000 });

    mark("11. The guest's fork is final in both tabs");
    // 11. The host settles a Desktop's writes two minutes behind (osSettlement) and signs at most every
    // 10 s; nothing above waited for it. Bob's fork from 3b, written as a guest, is final and still accepted.
    for (const tab of [tabA, tabB]) await guestFork(tab, true, 180_000);

    // TENDRIL_SCREENSHOTS=<dir> saves how the desktop looks, for design review.
    if (process.env.TENDRIL_SCREENSHOTS) for (const [i, tab] of [tabA, tabB].entries()) await tab.screenshot({ path: `${process.env.TENDRIL_SCREENSHOTS}/desktop-${i}.png` });

    console.log('# Desktop WM E2E PASSED: private shell, Shared Terminal, Game of Life + take-over, Pi fork + Time-Travel + promotion, Cmd+K Palette, Files, Forks Gallery, Pi Agent and Owner #launch-demo!');
    assert.equal(logs.filter(line => line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')).length, 0, logs.join('\n'));
    });
  } catch (error) {
    // What needs no page first: a tab busy in a long task cannot hold the rest back
    console.error(`Failed at step "${current()}": ${/** @type {Error | undefined} */ (error)?.message ?? error}`);
    console.error('agent events:', events.slice(-20).map(e => JSON.stringify(e)).join('\n'));
    if (agent?.stderr?.()) console.error('agent stderr:', agent.stderr());
    console.error('host OS images:', JSON.stringify(await within(hostImages(w.host.service), 15_000, 'host OS images')));
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        if (process.env.DESKTOP_EVIDENCE) {
          const label = 'peer-'+contexts.indexOf(ctx)+'-tab-'+ctx.pages().indexOf(p);
          await p.screenshot({path:join(process.env.DESKTOP_EVIDENCE,label+'.png'),timeout:5000}).catch(()=>{});
        }
        const diag = await within(p.evaluate(() => ({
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
          shell: document.querySelector('.wm-window.shared[data-win-kind="terminal"] .cterm-screen')?.textContent?.slice(-500),
          cards: document.querySelectorAll('.proposal-card').length,
        })).catch(() => null), 5_000, 'page state');
        const progress = await within(p.evaluate(async()=> {
          const results=await Promise.race([
            Promise.all([window.fixtureProgress?.(),...(window.fixtureOperations??[]).slice(-3).map(async op=>{
              const i=await op.inspect();
              return [i.finalized,i.materialized?.outcome,i.materialized?.rejectionCode];
            })]),
            new Promise(resolve=>setTimeout(()=>resolve('owner busy'),3000)),
          ]);
          return results;
        }).catch(e=>e.message), 5_000, 'replica progress');
        logs.push('[replica] '+JSON.stringify(progress));
        logs.push('[wm] '+JSON.stringify(await within(p.evaluate(() => window.fixtureWm?.()).catch(e => e.message), 8_000, 'wm state')));
        if (diag) logs.push(`[diag] ${JSON.stringify(diag)}`);
      }
    }
    // Every page error, then the latest other lines; a repeated browser notice is printed once
    const noise = /focus-without-user-activation/u;
    const errors = logs.filter(line => line.includes(':pageerror]'));
    const rest = logs.filter(line => !line.includes(':pageerror]') && !noise.test(line)).slice(-60);
    console.error('browser logs:', [...errors, ...rest].join('\n'));
    throw error;
  } finally {
    await writeStepTrace().catch(() => {});
    await within(Promise.all(contexts.map(c => c.close().catch(() => {}))), 10_000, 'contexts close');
    await within(agent?.stop(), 25_000, 'agent stop');
    await within(launched ? launched.close() : browser?.close(), 15_000, 'browser close');
  }
});
async function exercisePeers(owner,visitor) {
  if(lifeTest) return await checkLife(owner,visitor);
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
    // The game's bundle is several MB: a visitor sees its card until they open it
    await openObservedApp(window(visitor));
    await turn(visitor,1);
    await visitor.evaluate(()=>document.getElementById('open-nethack').click());
    assert.equal(await window(visitor).count(),1);
    await key(owner,'.');
    await turn(owner,2);
    await turn(visitor,2);
    await key(visitor,'.');
    await turn(visitor,3);
    await turn(owner,3);
    await launch(owner, '#open-local-shell');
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
    await launch(visitor, '#open-local-shell');
    const shell = '.wm-window.shared[data-win-kind="terminal"]';
    const send = (tab, line) => typeCommand(tab, tab.locator(shell+' .xterm:visible'), line);
    const seen = (tab, text) => tab.locator(shell+' .cterm-screen',{hasText:text}).waitFor({state:'attached',timeout:45000});
    // The program's own output row, not the typed command that holds the same text
    const row = (tab, line) => waitForOutputLine(tab.locator(shell+' .cterm-screen'), line, {timeout:45000});
    await send(visitor,'ls');
    await seen(owner,'sales.csv');
    await send(visitor,'echo 42');
    await row(visitor,'42');
    await row(owner,'42');
    // A terminal program runs as a foreground job of the shared window: one screen for both.
    await send(owner,'sqlite3');
    await seen(visitor,/memory ?->/);
    await send(owner,'select 6 * 7 + 1;');
    await seen(visitor,/\b43\b/);
    await send(owner,'.quit');
    await seen(visitor,exitedWithStatus('sqlite3',0));
    await send(owner,'ls -l');
    await seen(visitor,/\$ ls -l[\s\S]*sales\.csv/);
    await send(owner,'cd /mnt');
    await seen(visitor,'$ cd /mnt');
    await send(visitor,'pwd');
    await seen(owner,/shared:\/mnt\$ pwd\r?\n\/mnt/);
    await send(visitor,'cd /mnt/shared');
    await seen(owner,'$ cd /mnt/shared');
    await send(visitor,'echo test >> shared-once.txt && cat shared-once.txt');
    await row(owner,'test');
    await owner.reload();
    await row(owner,'test');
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
    await owner.locator('.connect-dialog').waitFor();
    await checkPi(owner);
    await visitor.locator('.wm-window.shared[data-app-name="pi"] .cterm-screen',{hasText:/pi-e2e\.txt/i}).waitFor({state:'attached',timeout:45000});
    return;
  }
  if(controlsFile)return await checkControls(owner,visitor);
  if(chatTest)return await checkRoom(owner,visitor);
  if(reconcileGui)return await checkGuiReconciliation(owner,visitor);
  if(chessTest)return await checkChess(owner,visitor,{launch});
  if(notebookTest)return await checkNotebook(owner,visitor,{launch});
  if(lazyTest)return await checkLazy(owner,visitor,{launch});
  if(mobileTest)return await checkMobile(owner,visitor,{launch});
  if(egressTest)return await checkEgress(owner,visitor,{launch});
  if(filesTest){
    await checkPrograms(owner,{launch,launchPrivately});
    return await checkFiles(owner,visitor,{launch,launchPrivately});
  }
  if(chaosTest)return await checkChaos({ada:owner,bob:visitor},{host:w.host,launch});
  if(trustTest)return await checkTrust(owner,visitor,{launch});
  if(offlineTest)return await checkOffline(owner,visitor,{launch});
  if(timeTravelTest)return await checkTimeTravel(owner,visitor,{launch});
  if(packageFile)return await checkPackage(owner,visitor);
  return await checkCoop(owner, visitor);
}

// The shared simulations have no host and no start button: every viewer runs the engine, every
// seat sends its own inputs and commits them to the log. Replicas must agree on the final digest
// at every sealed boundary they both reached.
// Each app's original window, by id once known (a take-over opens a second one)
const simWindows = {};
const simSelector = app => (simWindows[app] ? '.wm-window[data-win-id="' + simWindows[app] + '"]'
  : '.wm-window[data-app-name="' + app + '"]') + ' .sim-view';
// Life's Clear board sits behind the board's ⋯ (More options), with Speed
async function clearLife(view) {
  const clear = view.locator('[data-sim="clear"]');
  if (!await clear.isVisible()) await view.getByRole('button', { name: 'More options' }).click();
  await clear.click();
}
function simView(t, app) { return t.locator(simSelector(app)).first(); }
const simData = (t, app) => simView(t, app).evaluate(v => ({ ...v.dataset }));
// Which place the log gave this tab: `data-seat` on the view is a test hook for it, -1 while it watches.
// People never see places: opening a window joins without naming one, and the log picks any free one
const sitsAt = (t, app, slot) => t.waitForFunction(([at, slot]) => document.querySelector(at)?.dataset.seat === String(slot),
  [simSelector(app), slot], { timeout: 30000 });
// Life is an open canvas: it has no seat buttons (its lobby stays hidden). Opening the window sits its
// opener down, and anyone else sits by pressing a control or the board (simulation-view
// `ensureOpenCanvasSeat`). `selector` is the view; its `data-seat` is the slot, -1 while it watches
const holdsSeat = (t, selector) => t.waitForFunction(at => Number(document.querySelector(at)?.dataset.seat) >= 0, selector,
  { timeout: 30000 });
// The players, Stop playing, Verify and the connection readout sit behind the bar's ⋯ (More options). It toggles,
// so press it only while it is closed
async function openMore(view) {
  const more = view.getByRole('button', { name: 'More options', exact: true });
  if (await more.getAttribute('aria-expanded') === 'false') await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
}
// Life's engine state as a view shows it: every seat reads the same board
async function lifeState(tab, selector) {
  return JSON.parse(await tab.locator(selector).first().evaluate(view => view.dataset.players ?? '[{}]'))[0];
}
const lifeGeneration = (tab, selector, n) => expect.poll(async () =>
  (await lifeState(tab, selector).catch(() => ({}))).generation, { timeout: 60_000 }).toBe(n);
async function agreeOnFinal(a, b, app, after) {
  const final = (t) => simView(t, app).evaluate((v, after) => {
    const ticks = [...(v.simFinals?.keys() ?? [])].filter(t => t > after);
    return ticks.length ? [ticks.at(-1), v.simFinals.get(ticks.at(-1))] : null;
  }, after);
  let pair;
  await expect.poll(async () => {
    const [p, q] = await Promise.all([final(a), final(b)]);
    if (!p || !q) return false;
    const tick = Math.min(p[0], q[0]);
    const digests = await Promise.all([a, b].map(t => simView(t, app).evaluate((v, tick) => v.simFinals.get(tick), tick)));
    pair = { tick, digests };
    return digests.every(Boolean);
  }, { timeout: 60000 }).toBe(true);
  assert.equal(pair.digests[0], pair.digests[1], app + ' replicas disagree at tick ' + pair.tick);
  return pair;
}

async function checkCoop(a, b) {
  const app = 'freedoom';
  const view = (t) => simView(t, app);
  const control = (t, k) => view(t).locator('[data-sim="' + k + '"]');
  // The ⋯ panel's roster: one entry per person playing, by name and colour; no buttons
  const players = (t) => view(t).locator('.sim-people .sim-roster .sim-player');
  const states = async () => {
    for (const t of [a, b])
      console.log(await t.locator('#local-app-status,.sim-readout,.sim-people .sim-roster,.wm-sync-pill').allTextContents());
  };
  // What a person reads or hears of the game never names a place: no seat, no P1 or P2
  const NO_PLACES = /\bP\d+\b|\bseats?\b/iu;
  const noPlaces = async (t) => {
    for (const text of await view(t).locator('.sim-bar, .sim-people, .sim-overlay, .sim-feed').allInnerTexts())
      assert.doesNotMatch(text, NO_PLACES, text);
    const labels = await view(t).locator('[aria-label], [title]').evaluateAll(els =>
      els.map(e => (e.getAttribute('aria-label') ?? '') + ' ' + (e.getAttribute('title') ?? '')));
    for (const label of labels) assert.doesNotMatch(label, NO_PLACES, label);
    await expect(view(t).locator('[data-seat], [data-invite-seat], [data-sim="ready"], [data-sim="start"]')).toHaveCount(0);
  };

  console.log('Both signed in');
  await a.locator('#open-freedoom').evaluate((el) => el.click());
  simWindows[app] = await a.locator('.wm-window[data-app-name="freedoom"]').first().getAttribute('data-win-id');
  const at0 = simSelector(app);
  // Opening the window made its opener a player: there is no button to press, and a join that names no
  // place takes any free one (simulation-view `claimSeatAutomatically`). The match waits for Play
  await sitsAt(a, app, 0);
  await expect(control(a, 'play')).toBeVisible({ timeout: 60000 });
  await expect(view(a).locator('.sim-role')).toContainText("You're playing");
  await expect(view(a).locator('.sim-overlay-roster .sim-player[data-you="true"] .sim-player-name')).toHaveText('You');
  await a.evaluate((key) => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await checkFabric(a, b);
  await checkDirectApps(a, b);
  // B sees A's game as a card first: a 14 MB bundle downloads only when B opens it. The card says who
  // plays and that there is room, never places; one ▶ Join Game loads it, and opening the view makes
  // B a player as it makes an opener one (sim-lobby `seatsItself`, mounting), with no further press.
  // The other half of that rule, gaining write access while the view is already mounted, cannot
  // happen here (B reads nothing of the private room before it is admitted): sim-lobby.test.mjs covers it
  const card = b.locator('.wm-window.shared[data-app-name="freedoom"] .observed-card');
  await card.waitFor({ state: 'attached', timeout: 60000 });
  await expect(card.locator('.observed-facts')).toContainText(/ is playing · room for 3 more/u, { timeout: 30000 });
  assert.doesNotMatch(await card.textContent(), /\bP\d+\b|\bseats?\b/iu, 'the card never names places');
  const join = card.locator('[data-action="open-observed"]');
  await expect(join).toHaveText('▶ Join Game');
  await join.evaluate(el => el.click());
  await sitsAt(b, app, 1);
  await expect(view(b).locator('.sim-role')).toContainText("You're playing");
  await openMore(view(b));
  await openMore(view(a));
  // Both see both people playing, by name and colour, with no buttons and no places
  for (const t of [a, b]) {
    await expect(players(t)).toHaveCount(2, { timeout: 30000 });
    await expect(view(t).locator('.sim-people .sim-player[data-you="true"] .sim-player-name')).toHaveText('You');
    await expect(players(t).locator('button')).toHaveCount(0);
    await expect(players(t).first()).toHaveAttribute('title', /^green/);
    await expect(players(t).nth(1)).toHaveAttribute('title', /^indigo/);
    await noPlaces(t);
  }
  // One invite to the game, never one per place: before the match starts it asks for friends
  await expect(view(a).locator('.sim-invite')).toContainText('Invite up to 2 friends to play together in real time', { timeout: 30000 });
  await expect(control(a, 'invite')).toHaveText('Invite friends');
  await expect(view(a).locator('.sim-people button', { hasText: /Invite/ })).toHaveCount(1);
  // Sound: on for a player (doom-sound.mjs)
  for (const t of [a, b]) await expect(control(t, 'sound')).toHaveAttribute('aria-pressed', 'true', { timeout: 30000 });
  console.log('Players OK');
  // A new match holds its clock until a player presses Play: nothing advances, and no input is taken, before that
  for (const t of [a, b]) {
    await expect(control(t, 'play')).toBeVisible({ timeout: 30000 });
    await expect(view(t).locator('canvas.sim-live')).toHaveAttribute('data-input', 'off');
  }
  const heldAt = Number((await simData(a, app)).tick ?? 0);
  await a.waitForTimeout(1500);
  assert.equal(Number((await simData(a, app)).tick ?? 0), heldAt, 'the clock holds until a player presses Play');
  for (const t of [a, b]) await control(t, 'play').click();
  for (const t of [a, b]) await expect(view(t).locator('canvas.sim-live')).toHaveAttribute('data-input', 'on', { timeout: 30000 });
  for (const t of [a, b]) await t.waitForFunction((at) => Number(document.querySelector(at)?.dataset.tick) > 35, at0, { timeout: 30000 });
  await expect(control(a, 'play')).toBeHidden({ timeout: 30000 });
  console.log('Play OK');
  // Both play at once; nobody starts the match
  await view(b).locator('canvas.sim-live').click();
  await b.keyboard.down('ArrowLeft');
  await b.waitForTimeout(500);
  await b.keyboard.up('ArrowLeft');
  await view(a).locator('canvas.sim-live').click();
  await a.keyboard.down('w');
  await a.waitForTimeout(450);
  await a.keyboard.up('w');
  const at = simSelector(app);
  await a.waitForFunction((at) => Number(document.querySelector(at).dataset.sealed) > 280, at, { timeout: 60000 });
  await states();
  const agreed = await agreeOnFinal(a, b, app, 280);
  console.log('Freedoom final digests agree', JSON.stringify(agreed));
  // The connection readout shows the engine's own numbers
  const net = await view(a).locator('.sim-net').evaluate(n => ({ ...n.dataset, text: n.textContent }));
  assert.equal(net.delay, String(Math.round(2000 / 35)));
  assert.match(net.text, /input delay 57 ms/);
  assert.ok(['good', 'fair', 'poor'].includes(net.level), JSON.stringify(net));
  console.log('Connection readout', JSON.stringify(net));
  const p = await simData(a, app);
  assert.ok(JSON.parse(p.players)[0].x !== -192, 'P1 moved');
  assert.ok(JSON.parse(p.players)[1].angle !== 0, 'P2 turned');
  // Verify: a separate engine rebuilds the sealed stretch and checks every recorded digest
  await openMore(view(b));
  await control(b, 'verify').click();
  await b.waitForFunction((at) => document.querySelector(at).dataset.verified ||
    /Mismatch/.test(document.querySelector(at + ' .sim-readout').textContent), at, { timeout: 120000 });
  await states();
  assert.ok((await simData(b, app)).verified, 'Verify replayed the sealed tape');
  console.log('Verify OK');
  // Rewind to a sealed moment and take over from there: a second shared window, the original stays
  await control(a, 'rewind').click();
  await a.waitForFunction((at) => document.querySelector(at).dataset.scrub, at, { timeout: 60000 });
  await control(a, 'takeover').click();
  // A's copy reaches B as someone else's new window: on an idle stage place, or in B's taskbar with
  // a notice while B uses the stage. Either way it never takes the place of the game B plays in
  const original = t => t.locator(`.wm-window[data-win-id="${simWindows[app]}"]`);
  await expect.poll(async () => await b.locator('.wm-window[data-app-name="freedoom"]').count() === 2 ||
    await b.locator('.os-toast', { hasText: /opened Doom Clone/u }).count() > 0, { timeout: 30000 }).toBe(true);
  await expect(original(b)).toBeVisible();
  await expect(view(b).locator('.sim-role')).toContainText("You're playing");
  await control(a, 'live').click();
  console.log('Take over OK');
  await checkLifeTogether(a, b);
  // B still has its game on stage: Life came while B played, and B looking at Life kept the game
  // beside it. A opened Life itself, which took A's stage: A switches back to the original match
  await expect(original(b)).toBeVisible();
  await showWindow(a, simWindows[app], 'Doom Clone');
  // B stops playing mid-match: A is told and B watches: no input, sound off until B turns it on, A
  // alone in the roster, B counted among the watchers
  await openMore(view(b));
  await openMore(view(a));
  await control(b, 'stop').click();
  await b.waitForFunction((at) => document.querySelector(at)?.dataset.role === 'spectator', at, { timeout: 30000 });
  await expect(view(b).locator('.sim-role')).toHaveText(/^Watching/);
  await expect(view(b).locator('canvas.sim-live')).toHaveAttribute('data-input', 'off');
  await expect(control(b, 'stop')).toBeHidden();
  await expect(control(b, 'sound')).toHaveAttribute('aria-pressed', 'false');
  await view(a).locator('.sim-feed li', { hasText: /left/ }).waitFor({ timeout: 30000 });
  for (const t of [a, b]) await expect(players(t)).toHaveCount(1, { timeout: 30000 });
  await expect(view(b).locator('.sim-people .sim-watchers')).toHaveText(/^\d+ watching$/);
  for (const t of [a, b]) await noPlaces(t);
  // Nothing makes B a player again by itself: it watches until it presses Join
  await b.waitForTimeout(1500);
  assert.equal((await simData(b, app)).seat, '-1', 'a watcher who stopped playing stays a watcher');
  console.log('Stop playing OK');
  // ▶ Join Game: B plays again at once (the match is on, so input goes straight in), both in the roster
  await expect(control(b, 'join')).toHaveText('▶ Join Game');
  await control(b, 'join').click();
  await b.waitForFunction((at) => Number(document.querySelector(at)?.dataset.seat) >= 0, at, { timeout: 30000 });
  await expect(view(b).locator('canvas.sim-live')).toHaveAttribute('data-input', 'on', { timeout: 30000 });
  for (const t of [a, b]) await expect(players(t)).toHaveCount(2, { timeout: 30000 });
  await expect(control(b, 'sound')).toHaveAttribute('aria-pressed', 'true');
  await control(b, 'sound').click();
  await expect(control(b, 'sound')).toHaveAttribute('aria-pressed', 'false');
  console.log('Join again OK');
  // No host: when P2's browser goes, P1's match keeps running
  const before = Number((await simData(a, app)).tick);
  await b.close();
  await a.waitForFunction(([at, t]) => Number(document.querySelector(at).dataset.tick) > t + 70, [at, before], { timeout: 20000 });
  console.log('Leaderless OK');
}

// Two peers paint the same board live; the replicas agree on every sealed generation
async function checkLifeTogether(a, b) {
  const app = 'life';
  const view = (t) => simView(t, app);
  await a.locator('#open-life').evaluate((el) => el.click());
  // A's own window takes A's stage. For B it is someone else's: an idle stage place, or B's taskbar
  // while B uses the stage (stage-arrivals.mjs); B looks at it by choice
  await a.locator('.wm-window[data-app-name="life"] .sim-view').first().waitFor({ timeout: 30000 });
  simWindows[app] = await a.locator('.wm-window[data-app-name="life"]').first().getAttribute('data-win-id');
  await showWindow(b, simWindows[app], 'Game of Life');
  await view(b).waitFor({ timeout: 30000 });
  const at = simSelector(app);
  // Opening the window sat A down. B sits by pressing the board, which draws nothing until B holds a seat
  // (B's own window may have sat it down already: windows opened together each sit in log order)
  await holdsSeat(a, at);
  const seatOf = t => view(t).evaluate(v => Number(v.dataset.seat));
  if (await seatOf(b) < 0) {
    const pad = view(b).locator('canvas.sim-live');
    await pad.waitFor({ timeout: 60000 });
    const padBox = await pad.boundingBox();
    await b.mouse.click(padBox.x + padBox.width * 0.5, padBox.y + padBox.height * 0.5);
  }
  await holdsSeat(b, at);
  // Each tab shows its own join at once; two joins made together take their places in log order, which
  // both tabs learn a moment later
  await expect.poll(async () => new Set([await seatOf(a), await seatOf(b)]).size, { message: 'each player sits at its own seat', timeout: 30000 }).toBe(2);
  await view(a).locator('[data-sim="pause"]').click();
  await b.waitForFunction((at) => document.querySelector(at).dataset.paused === 'true', at, { timeout: 20000 });
  await clearLife(view(b));
  // A draws a line while B stamps a glider at the same time
  const box = await view(a).locator('canvas.sim-live').boundingBox();
  await a.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await a.mouse.down();
  await a.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 8 });
  await a.mouse.up();
  await view(b).locator('[data-tool="glider"]').click();
  const target = await view(b).locator('canvas.sim-live').boundingBox();
  await b.mouse.click(target.x + target.width * 0.7, target.y + target.height * 0.3);
  await view(b).locator('[data-sim="step"]').click();
  // B's pointer shows on A's board (window presence), and A's feed says who paused and stamped
  await b.mouse.move(target.x + target.width * 0.4, target.y + target.height * 0.6);
  await a.locator('.wm-window.shared[data-app-name="life"] .live-cursor').first().waitFor({ timeout: 20000 });
  await view(a).locator('.sim-feed li', { hasText: 'stamped a glider' }).waitFor({ timeout: 20000 });
  // The feed is the board's one place for who did what: B hears that A paused it
  await view(b).locator('.sim-feed li', { hasText: / paused$/u }).waitFor({ timeout: 20000 });
  const sealed = Number((await simData(a, app)).tick);
  await expect.poll(async () => JSON.parse((await simData(b, app)).players ?? '[{}]')[0].alive, { timeout: 20000 }).toBeGreaterThan(5);
  const agreed = await agreeOnFinal(a, b, app, sealed + 48);
  console.log('Life final digests agree', JSON.stringify(agreed));
  // Resumed on both boards, so whoever reads `paused` next does not read the old pause
  await view(a).locator('[data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(at => document.querySelector(at)?.dataset.paused === 'false', at, { timeout: 20000 });
  console.log('Life together OK');
}

// DESKTOP_LIFE: two writers on one Game of Life. One goes offline while the other steps, catches up
// on reconnect, steps it again, takes over from a sealed moment, and only the opener may close it.
async function checkLife(a, b) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureWriter(), null, { timeout: 60000 });
  await checkLifeTogether(a, b);
  const life = simSelector('life');
  const view = tab => tab.locator(life);
  if (await view(a).evaluate(v => v.dataset.paused) !== 'true') await view(a).locator('[data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(at => document.querySelector(at)?.dataset.paused === 'true', life, { timeout: 20000 });
  // A glider gun stamped by B: both boards hold exactly its 36 cells, and A's feed names B
  await clearLife(view(b));
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({}))).alive, { timeout: 30000 }).toBe(0);
  await view(b).locator('[data-tool="gun"]').click();
  const board = await view(b).locator('canvas.sim-live').boundingBox();
  await b.mouse.move(board.x + board.width / 2, board.y + board.height / 2);
  await expect(view(b).locator('canvas.sim-ghost')).toBeVisible();
  await b.mouse.click(board.x + board.width / 2, board.y + board.height / 2);
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({}))).alive, { timeout: 30000 }).toBe(36);
  await view(a).locator('.sim-feed li', { hasText: 'stamped a glider gun' }).waitFor({ timeout: 30000 });
  await view(b).locator('[data-tool="draw"]').click();
  console.log('Life gun stamp OK');
  // Keyboard play: the arrows move a drawing cursor (Shift: 8 cells), Space flips the cell under it
  await b.mouse.move(0, 0);
  await view(b).locator('canvas.sim-live').focus();
  await b.keyboard.press('ArrowDown');
  for (let i = 0; i < 4; i++) await b.keyboard.press('Shift+ArrowDown');
  await expect(view(b).locator('canvas.sim-ghost')).toBeVisible();
  await b.keyboard.press('Space');
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({}))).alive, { timeout: 30000 }).toBe(37);
  await b.keyboard.press('Space');
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({}))).alive, { timeout: 30000 }).toBe(36);
  console.log('Life keyboard cursor OK');
  const start = (await lifeState(a, life)).generation;
  await lifeGeneration(b, life, start);
  await b.context().setOffline(true);
  try {
    for (let n = 1; n <= 3; n++) {
      await view(a).locator('[data-sim="step"]').click();
      await lifeGeneration(a, life, start + n);
    }
  } finally { await b.context().setOffline(false); }
  await lifeGeneration(b, life, start + 3);
  await view(b).locator('[data-sim="step"]').click();
  for (const tab of [a, b]) await lifeGeneration(tab, life, start + 4);
  const steppedAt = Number(await view(b).evaluate(v => v.dataset.tick));
  const agreed = await agreeOnFinal(a, b, 'life', steppedAt);
  console.log('Life caught up after reconnect', JSON.stringify(agreed));
  // B takes over from the latest sealed moment; the copy starts at the stepped generation
  await b.waitForFunction(([at, tick]) => Number(document.querySelector(at)?.dataset.sealed) > tick, [life, steppedAt], { timeout: 60000 });
  await view(b).evaluate(v => { delete v.dataset.scrub; });
  await view(b).locator('[data-sim="rewind"]').click();
  await b.waitForFunction(at => document.querySelector(at)?.dataset.scrub, life, { timeout: 60000 });
  await view(b).locator('[data-sim="takeover"]').click();
  const copy = `.wm-window.shared[data-app-name="life"]:not([data-win-id="${simWindows.life}"]) .sim-view`;
  for (const tab of [a, b]) await lifeGeneration(tab, copy, start + 4);
  await view(b).locator('[data-sim="live"]').click();
  await view(a).locator('[data-sim="step"]').click();
  await lifeGeneration(b, life, start + 5);
  await lifeGeneration(b, copy, start + 4);
  // Only the opener (or an administrator) closes a shared window, and it closes for everyone
  const original = tab => tab.locator(`.wm-window[data-win-id="${simWindows.life}"]`);
  const guestClose = original(b).locator('[data-action="close"]');
  assert.ok(await guestClose.isDisabled());
  assert.match(await guestClose.getAttribute('title'), /person who opened/);
  await original(a).locator('[data-action="close"]').evaluate(button => button.click());
  for (const tab of [a, b]) await original(tab).waitFor({ state: 'detached' });
  delete simWindows.life;
  console.log('Life take-over and close OK');
}

// The page's peer fabric between two browsers: each tab's presence shows the other, and a fact
// reaches the visitor over its peer link while every fact pull of its Worker is held back.
async function checkFabric(a, b) {
  for (const page of [a, b]) await page.locator('#presence-list .presence-pill').first().waitFor({ state: 'attached', timeout: 60000 });
  console.log('Presence shows both tabs OK');
  const held = [];
  const pulls = /\/_tendril\/log\/(?:.*\/)?(?:pullAfter|getEntriesByFactIds|reconcileUnsequenced|boot)(?:[/?]|$)/;
  // Every fact pull the visitor starts, and whether it ended: a pull that began before the route
  // went up is not held, and it could carry the write as well as the link
  const open = new Set();
  let answeredWhileHeld = 0, holding = false;
  const started = request => { if (pulls.test(request.url())) open.add(request); };
  const failed = request => { open.delete(request); };
  // A pull answered once the hold began (one begun before this listener too) could carry the write
  const answered = request => { open.delete(request); if (holding && pulls.test(request.url())) answeredWhileHeld += 1; };
  b.context().on('request', started);
  b.context().on('requestfinished', answered);
  b.context().on('requestfailed', failed);
  await b.context().route(pulls, route => { held.push(route); });
  try {
    // Once the pulls begun before the route have ended, every pull is held until the end
    const heldRequests = () => new Set(held.map(route => route.request()));
    await expect.poll(() => [...open].filter(request => !heldRequests().has(request)).length,
      { message: 'a fact pull begun before the hold is still open', timeout: 30000 }).toBe(0);
    holding = true;
    const shared = page => page.locator('.wm-window.shared[data-win-kind="terminal"]');
    assert.equal(await shared(b).count(), 0);
    await launch(a, '#open-local-shell');
    await shared(a).first().waitFor({ timeout: 60000 });
    await shared(b).first().waitFor({ timeout: 60000 });
    // No pull was answered since the hold began, so the window came over the link. Whether the Worker
    // pulls at all after the write depends on what the link had already delivered when the
    // service's change notice came (it held 1 or 0 in runs); a count of held pulls proves nothing
    assert.equal(answeredWhileHeld, 0, 'no fact pull was answered while pulls were held');
    console.log('Fact over the peer link OK', { heldPulls: held.length });
    await shared(a).first().locator('[data-action="close"]').click();
  } finally {
    b.context().off('request', started);
    b.context().off('requestfinished', answered);
    b.context().off('requestfailed', failed);
    await b.context().unroute(pulls);
    for (const route of held) await route.continue().catch(() => {});
  }
  await b.locator('.wm-window.shared[data-win-kind="terminal"]').waitFor({ state: 'detached', timeout: 60000 });
}

async function checkDirectApps(a, b, reconnect = false) {
  await checkLiveCanvas(a, b, reconnect);
  // The Terminal launcher opens the Shared Terminal while new windows open shared
  await launch(a, '#open-local-shell');
  const win = page => page.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  // Both have the window open: each is in its group and sees the other as a viewer
  for (const page of [a,b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({timeout:60000});
  await typeCommand(a, win(a).locator('.xterm:visible'), 'echo direct-42');
  await waitForOutputLine(win(b).locator('.cterm-screen'), 'direct-42', {timeout:30000});
  await win(a).locator('[data-action="close"]').click();
  for(const page of [a,b]) await win(page).waitFor({state:'detached'});
  console.log('Direct preview link and shared update OK terminal');
}

// Game of Life live between two writers: opening the window joins its group, a seat's inputs cross
// as group signals over a peer link's live lane, and its committed inputs survive a reload
async function checkLiveCanvas(a, b, reconnect) {
  await launch(a, '#open-life');
  const win = page => page.locator('.wm-window.shared[data-app-name="life"]').first();
  const life = '.wm-window.shared[data-app-name="life"] .sim-view';
  const view = page => page.locator(life).first();
  const alive = (page, n) => expect.poll(async () => (await lifeState(page, life).catch(() => ({}))).alive, { timeout: 60000 }).toBe(n);
  for (const page of [a, b]) await view(page).waitFor({ timeout: 60000 });
  // Opening the window is joining its group: no button, each sees the other as a viewer
  for (const page of [a, b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({ timeout: 60000 });
  // Opening the window made its opener a player: an open canvas has no players panel
  await holdsSeat(a, life);
  await expect(view(a).locator('.sim-people')).toBeHidden();
  await view(a).locator('[data-sim="pause"]').click();
  for (const page of [a, b]) await page.waitForFunction(at => document.querySelector(at)?.dataset.paused === 'true', life, { timeout: 20000 });
  await clearLife(view(a));
  for (const page of [a, b]) await alive(page, 0);
  // The seat's inputs cross as group signals over a peer link's live lane, not as saved steps
  const liveBefore = directTest ? await a.evaluate(()=>window.peerTraffic.live) : 0;
  const surface = view(a).locator('canvas.sim-live');
  await surface.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
  const box = await surface.boundingBox();
  await a.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  if (directTest) await expect.poll(() => a.evaluate(()=>window.peerTraffic.live), { message: 'the inputs went over a peer link', timeout: 15000 })
    .toBeGreaterThan(liveBefore);
  for (const page of [a, b]) await alive(page, 1);
  if (reconnect) {
    // Commits keep flowing beside the group, and a reload leaves the group and joins it again
    const drawnAt = Number(await view(a).evaluate(v => v.dataset.tick));
    await a.waitForFunction(([at, tick]) => Number(document.querySelector(at)?.dataset.sealed) > tick, [life, drawnAt], { timeout: 60000 });
    await b.reload();
    await alive(b, 1);
    for (const page of [a, b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({ timeout: 60000 });
  }
  await win(a).locator('[data-action="close"]').evaluate(button => button.click());
  for (const page of [a, b]) await win(page).waitFor({ state: 'detached' });
  console.log('Direct Life group, committed inputs and leave OK');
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
  // Excalidraw keyed merge: elements by id through the format lens checkpoint.
  const title = 'Excalidraw';
  const win = page => page.locator('.wm-window.shared[data-app-name="excalidraw"]').first();
  const local = page => page.locator('.wm-window.local').filter({has:page.locator(`iframe[title="${title}"]`)}).first();
  const frame = async (window, active = true) => (await window.locator(active ?
    `iframe[title="${title}"]:not([inert])` : `iframe[title="${title}"]`).first().elementHandle()).contentFrame();
  // The view exposes Excalidraw's own API inside its sandbox as excalidrawAPI.
  const editor = async (window, active) => {
    const content = await frame(window,active);
    await content.waitForFunction(() => globalThis.excalidrawAPI?.getSceneElements().some(e => e.id === 'merge'),
      null,{timeout:45000});
    return content;
  };
  const scene = async (window,active) => (await editor(window,active)).evaluate(() =>
    Object.fromEntries(globalThis.excalidrawAPI.getSceneElements().map(e => [e.id,{type:e.type,strokeColor:e.strokeColor}])));
  const stroke = (window,id,value,active) => expect.poll(async () => (await scene(window,active))[id]?.strokeColor,{timeout:30000}).toBe(value);
  const present = (window,id,yes=true) => expect.poll(async () => !!(await scene(window))[id],{timeout:30000}).toBe(yes);
  // Pan to empty canvas, choose a tool and drag with the pointer.
  const draw = async (page,tool,window = win(page)) => {
    const surface = window.locator(`iframe[title="${title}"]:not([inert])`).first();
    await surface.scrollIntoViewIfNeeded();
    const content = await editor(window);
    const before = await content.evaluate(tool => {
      const api = globalThis.excalidrawAPI;
      api.updateScene({appState:{scrollX:-3000,scrollY:-3000}});
      api.setActiveTool({type:tool});
      return api.getSceneElements().map(e => e.id);
    },tool);
    const box = await surface.boundingBox();
    const at = (x,y) => [box.x + box.width*x, box.y + box.height*y];
    await page.mouse.move(...at(0.35,0.35));
    await page.mouse.down();
    await page.mouse.move(...at(0.55,0.55),{steps:8});
    await page.mouse.up();
    const id = await (await content.waitForFunction(([before,tool]) => globalThis.excalidrawAPI.getSceneElements()
      .find(e => e.type === tool && !before.includes(e.id))?.id,[before,tool],{timeout:15000})).jsonValue();
    assert.ok(id,`Native Excalidraw ${tool} drag must add an element`);
    return id;
  };
  // A property edit through the same API Excalidraw's own collaboration uses.
  const restyle = async (window,id,color) => (await editor(window)).evaluate(([id,color]) => {
    const api = globalThis.excalidrawAPI;
    api.updateScene({captureUpdate:'IMMEDIATELY', elements:api.getSceneElementsIncludingDeleted().map(e => e.id !== id ? e :
      {...e,strokeColor:color,version:e.version+1,versionNonce:Math.floor(Math.random()*2**31),updated:Date.now()})});
  },[id,color]);
  // The history bar stays hidden until History is chosen; its counter still counts the window's points
  const seen = (page,text) => win(page).locator('.local-history output').filter({hasText:text}).waitFor({state:'attached'});
  // The latest history entry, as the history slider announces it (the bar stays hidden until asked for)
  const described = (page,text) => expect(win(page).locator('.local-history input[type=range]')).toHaveAttribute('aria-valuetext',new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} · `),{timeout:30000});
  const hold = () => b.evaluate(() => window.fixtureGuiHold());
  const queued = () => b.waitForFunction(() => window.fixtureGuiQueued);
  const release = () => b.evaluate(() => window.fixtureGuiRelease());
  const submitted = page => page.evaluate(async () => {
    const { point, read } = window.fixtureLastGuiSave;
    const raw = new Blob([await read()]);
    const stream = point.gzip ? raw.stream().pipeThrough(new DecompressionStream('gzip')) : raw.stream();
    const doc = await new Response(stream).json();
    return {type:doc.type, keyed:Object.keys(doc.keyed), ids:doc.elements.map(e => e.id)};
  });
  await launch(a,'#open-excalidraw');
  await win(a).waitFor({timeout:45000});
  await showWindow(b,await win(a).getAttribute('data-win-id'),title);
  for (const page of [a,b]) {
    await openObservedApp(win(page));
    await stroke(win(page),'merge','#1e1e1e');
    await seen(page,'1 / 1');
  }
  // Two peers add different shapes at once: both land, in a valid order.
  await hold();
  const rectangle = await draw(b,'rectangle');
  await queued();
  const held = await submitted(b);
  assert.deepEqual([held.type,held.keyed,held.ids.includes(rectangle)],['excalidraw',['elements','files'],true]);
  const ellipse = await draw(a,'ellipse');
  await seen(a,'2 / 2');
  await described(a,'Added ellipse');
  await release();
  for (const page of [a,b]) {
    await seen(page,'3 / 3');
    await present(win(page),rectangle);
    await present(win(page),ellipse);
  }
  await described(a,'Merged · Added rectangle');
  assert.ok((await submitted(b)).ids.includes(ellipse),'The merged checkpoint keeps the concurrent shape');
  await windowMenu(win(b),'undo-edit');
  for (const page of [a,b]) {
    await seen(page,'4 / 4');
    await present(win(page),rectangle,false);
    await present(win(page),ellipse);
  }
  // The same property of one shape: the later edit is kept for review.
  await hold();
  await restyle(win(b),'merge','#1971c2');
  await queued();
  await restyle(win(a),'merge','#e03131');
  await seen(a,'5 / 5');
  await described(a,"Restyled diamond 'Merge by'");
  await release();
  await win(b).getByRole('button',{name:'Open recovered copy'}).waitFor({timeout:30000});
  await stroke(win(b),'merge','#e03131');
  await win(b).getByRole('button',{name:'Open recovered copy'}).click();
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await stroke(local(b),'merge','#1971c2');
  await b.reload();
  await seen(b,'5 / 5');
  const shelf = b.locator('#app-copies-group');
  await shelf.evaluate(element => { element.open = true; });
  await shelf.locator('[data-resume]').filter({hasText:'recovered edit'}).evaluate(button => button.click());
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await stroke(local(b),'merge','#1971c2');
  await present(win(a),ellipse);

  const merge = shelf.locator('button').filter({hasText:'Merge into shared'});
  await merge.evaluate(button => button.click());
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit conflicts');
  await expect(b.locator('#local-app-status')).toContainText('both changed strokeColor');
  await stroke(win(a),'merge','#e03131');
  await stroke(local(b),'merge','#1971c2');
  // Resolve the overlap privately, add a separate shape and merge through
  // the ancestor recorded before the reload.
  await restyle(local(b),'merge','#e03131');
  await expect(local(b).locator('.local-history output')).toHaveText('2 / 2');
  const diamond = await draw(b,'diamond',local(b));
  await expect(local(b).locator('.local-history output')).toHaveText('3 / 3');
  await b.locator(`#window-tabs [data-tab-win-id="${await win(b).getAttribute('data-win-id')}"]`).click();
  await expect(win(b)).toBeVisible();
  await expect(shelf.locator('[data-resume]').filter({hasText:'recovered edit'})).toContainText('3 points');
  await merge.evaluate(button => button.click());
  await seen(a,'6 / 6');
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit merged',{timeout:30000});
  for (const page of [a,b]) {
    await seen(page,'6 / 6');
    await stroke(win(page),'merge','#e03131');
    await present(win(page),diamond);
    await present(win(page),ellipse);
  }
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
    // Signed in, both have Tendriller's own dock in the taskbar's tray: Page options, and one Chat
    for(const tab of [a,b]){
      await tab.locator('tendril-utility [aria-controls="page-options"]').waitFor();
      assert.equal(await tab.locator('#taskbar [data-launch="open-room-chat"]').isVisible(),false);
      if(process.env.DESKTOP_DOCK_SCREENSHOT)await tab.screenshot({path:process.env.DESKTOP_DOCK_SCREENSHOT});
      await tab.locator('tendril-utility .dock-talk').click();
    }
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
    await a.getByRole('button',{name:/^Ping /}).last().click();
    const composer=a.getByRole('textbox',{name:'Message',exact:true});
    // The name Bob shows here, which the composer addresses
    const address=await composer.inputValue();
    assert.match(address,/^@\S+ $/);
    await composer.pressSequentially('try this');
    await composer.press('Enter');
    await wait(b,address+'try this');
    const ping=(await snap(b)).messages.at(-1);
    assert.equal(ping.replyTo,first[0].id);
    assert.deepEqual((await snap(b)).pingIds,[ping.id]);
    await a.getByRole('button',{name:'← Room'}).click();
    assert.deepEqual(cloudCalls,[]);
    await send(a,'@cloud Show me a Python example');
    await wait(b,'Here is a short Python example.');
    await wait(a,'Here is a short Python example.');
    assert.deepEqual(cloudCalls,[{name:'ada',text:'@cloud Show me a Python example'}]);
    // @cloud answers through the person who asked: a relay, labeled with who posted it
    const relayed=(await snap(b)).messages.find(m=>m.file);
    assert.equal(relayed.relay.handle,'cloud');
    assert.ok(relayed.relay.by && relayed.relay.by!=='cloud','the relay names the person who posted it');
    const file={id:relayed.id,path:`/shared/proposals/${relayed.id}/hello.py`};
    assert.match(file.path,/^\/shared\/proposals\/[0-9a-f-]+\/hello.py$/);
    await a.getByText('Review file',{exact:true}).last().click();
    await a.getByRole('button',{name:'Save to shared files'}).click();
    // Poll the resolved text. waitForFunction treats a pending Promise as truthy.
    const peerFile = () => b.evaluate(async path => (await window.fixtureFile(path))?.text, file.path);
    await expect.poll(peerFile, {timeout:45000}).toBe('print(42)');
    if(process.env.DESKTOP_CHAT_SCREENSHOT)await a.screenshot({path:process.env.DESKTOP_CHAT_SCREENSHOT});
    const edited=await a.evaluate(path=>window.fixtureWrite(path,'print(43)'),file.path);
    assert.equal(edited.outcome,'accepted');
    await expect.poll(peerFile, {timeout:45000}).toBe('print(43)');
    // Saving the same answer from another tab never overwrites the edited file
    await b.getByText('Review file',{exact:true}).last().click();
    await b.getByRole('button',{name:'Save to shared files'}).click();
    await b.getByText(/different file already exists/).waitFor();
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
    await a.getByRole('button',{name:'Copy prompt',exact:true}).waitFor();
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
  await a.waitForFunction(()=>window.fixtureLastGuiSave?.point.action?.command?.at(-1)==='8');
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
  await windowMenu(win(a),'history');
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
    const ctx = await browser.newContext({ ...contextOptions, viewport: { width: 1280, height: 860 } });
    contexts.push(ctx);
    ctx.on('page', p => {
      p.on('crash', () => logs.push(`[${name}:pageerror] renderer crashed`));
      p.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
      p.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
    });
    const tab = await ctx.newPage();
    await tab.goto(url);
    // Anyone may write here: Shared is the default without signing in
    await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 }).catch(async error => {
      // What the status bar shows instead: its markup, the VM scope and the session chip
      console.log('Anonymous status', await tab.evaluate(() => JSON.stringify({ status: document.getElementById('status')?.outerHTML,
        mode: document.documentElement.dataset.osMode, chip: document.getElementById('sb-session')?.textContent?.trim() })));
      throw error;
    });
    await tab.waitForFunction(() => document.documentElement.dataset.osMode === 'shared', null, { timeout: 90_000 });
    return tab;
  };
  const a = await open('anon-a', w.publicUrl);
  // A stable, readable name from the device key, such as "Calm Otter 3f", shown in the session popover
  const youAre = /you are ([A-Z][a-z]+ [A-Z][a-z]+ [0-9a-f]{2})$/u;
  await expect(a.locator('#session-pop-sub')).toHaveText(youAre, { timeout: 30_000 });
  const nameA = (await a.locator('#session-pop-sub').textContent()).match(youAre)[1];
  await a.reload();
  await expect(a.locator('#session-pop-sub')).toHaveText(new RegExp(`you are ${nameA}$`, 'u'), { timeout: 60_000 });
  await expect(a.locator('#status a', { hasText: 'Sign in' })).toBeVisible();

  // 1. The primary scene opens a shared terminal that runs the seeded program
  await (await inWelcome(a, '#launch-demo')).click();
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  await a.locator(shell + ' .cterm-screen', { hasText: 'total = 100  # live in memory' }).waitFor({ state: 'attached', timeout: 90_000 });
  await a.locator(shell + ' .cterm-screen', { hasText: '>>>' }).waitFor({ state: 'attached', timeout: 15_000 });
  const winId = await a.locator(shell).first().getAttribute('data-win-id');

  // A plain arrival in an occupied room keeps Welcome through sync and
  // reload until this visitor chooses to enter. The invitation below skips it.
  const reader = await open('anon-reader', w.publicUrl);
  const task = reader.locator('#window-tabs .wtab.shared').first();
  await expect(task).toBeVisible({ timeout: 60_000 });
  await expect(reader.locator('#welcome')).toBeVisible();
  await expect(reader.locator(shell)).toHaveCount(0);
  await reader.reload();
  await expect(task).toBeVisible({ timeout: 60_000 });
  await expect(reader.locator('#welcome')).toBeVisible();
  await reader.locator('.welcome-enter').click();
  await expect(reader.locator(shell).first()).toBeVisible({ timeout: 60_000 });
  await reader.reload();
  await expect(reader.locator(shell).first()).toBeVisible({ timeout: 60_000 });
  await expect(reader.locator('#welcome')).toBeHidden();
  await reader.context().close();

  // 2. Invite gives the window's link and a QR code; a cold load of it lands in the window
  await a.locator(shell + ' [data-action="invite"]').first().click();
  const link = await withDialog(async () => a.locator('.invite-dialog'), async () => {
    const link = await a.locator('.invite-dialog input').inputValue();
    assert.equal(new URL(link).hash, '#/window/' + encodeURIComponent(winId));
    assert.equal(new URL(link).searchParams.has('demo'), false);
    await a.locator('.invite-dialog .invite-qr svg').waitFor();
    await expect(a.locator('.invite-dialog .invite-note')).toContainText('No account needed');
    return link;
  }, () => a.locator('.invite-dialog button[value=close]').click());
  const b = await open('anon-b', link);
  await b.locator(`.wm-window.focused[data-win-id="${winId}"]`).waitFor({ timeout: 60_000 });
  await b.waitForFunction(() => !location.hash.includes('/window/'));
  await expect(b.locator('#welcome')).toBeHidden();
  await b.locator(shell + ' .cterm-screen', { hasText: 'total = 100  # live in memory' }).waitFor({ state: 'attached', timeout: 60_000 });
  await expect(b.locator('#session-pop-sub')).toHaveText(youAre, { timeout: 30_000 });
  const nameB = (await b.locator('#session-pop-sub').textContent()).match(youAre)[1];
  assert.notEqual(nameA, nameB);

  // 3. Both are in the window's group: each sees the other, and B's command reaches A
  for (const tab of [a, b]) await tab.locator(shell + ' .wm-viewers[data-count="1"]').waitFor({ timeout: 60_000 });
  await typeCommand(b, b.locator(shell + ' .xterm:visible'), 'print("anon-b-" + str(6 * 7))');
  await waitForOutputLine(a.locator(shell + ' .cterm-screen'), 'anon-b-42', { timeout: 45_000 });

  // 4. Links: an app opens shared by default, a closed window says so, a replay plays privately
  await b.goto(new URL('/#/app/life', w.publicUrl).href);
  await b.locator('.wm-window.shared[data-app-name="life"] .sim-view').first().waitFor({ timeout: 90_000 });
  await a.locator('.wm-window.shared[data-app-name="life"] .sim-view').first().waitFor({ timeout: 60_000 });
  // Anyone may play here: an anonymous visitor takes a seat and steps the shared board
  const lifeB = '.wm-window.shared[data-app-name="life"] .sim-view';
  // Opening the link sat the visitor down (it opened the window): an open canvas has no seat buttons
  await holdsSeat(b, lifeB);
  await b.locator(lifeB + ' [data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(at => document.querySelector(at)?.dataset.paused === 'true', lifeB, { timeout: 30_000 });
  const generation = (await lifeState(b, lifeB)).generation;
  await b.locator(lifeB + ' [data-sim="step"]').click();
  for (const tab of [a, b]) await lifeGeneration(tab, lifeB, generation + 1);
  await b.goto(new URL('/#/app/pi', w.publicUrl).href);
  await b.locator('.wm-window.shared[data-app-name="pi"]').first().waitFor({ timeout: 90_000 });
  // B's Pi reaches A while A's stage holds windows A uses (its shell, and Life, where a writer plays
  // from the moment the board opens): it waits in A's taskbar, with a notice that lasts seconds
  // (stage-arrivals.mjs), and A looks at it from there
  await showWindow(a, await b.locator('.wm-window.shared[data-app-name="pi"]').first().getAttribute('data-win-id'), 'Pi Agent');
  const replay = await open('anon-replay', new URL('/?demo=replay#fifteen=9.13.11', w.publicUrl).href);
  const tour = replay.locator('.wm-window.local[data-local-app="fifteen"]');
  await expect(tour.locator('.local-history output')).toHaveText('4 / 4', { timeout: 60_000 });
  assert.equal(await replay.locator('.wm-window.shared[data-local-app="fifteen"]').count(), 0);
  await replay.waitForFunction(() => !new URLSearchParams(location.search).has('demo') && !location.hash.includes('fifteen='));

  // 5. Closing a shared program window ends its process for everyone (B opened Pi, so B may close it)
  const pi = b.locator('.wm-window.shared[data-app-name="pi"]').first();
  const piPid = await pi.getAttribute('data-pid');
  const piWin = await pi.getAttribute('data-win-id');
  assert.ok(piPid, 'the Pi window shows a process');
  const piTopic = await b.evaluate(pid => window.fixtureProcTopic(pid), piPid);
  assert.ok(piTopic, 'the Pi window names the tree its process lives in');
  await pi.locator('[data-action="close"]').evaluate(button => button.click());
  await expect(a.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });
  await launch(b, '#open-procs');
  const procs = b.locator('.wm-window[data-win-kind="procs"] .proc-table');
  await procs.waitFor({ timeout: 30_000 });
  await expect(procs.locator('tbody tr', { hasText: piPid })).toHaveCount(0, { timeout: 60_000 });
  // Process Manager reads the trees open windows show, and lists a running process no window shows
  // from the room's running index ("running · no window", tr[data-windowless]). The close ended this
  // one and took it off the index in the same fact, so it is neither listed nor counted as ended.
  await expect(procs.locator(`tbody tr[data-windowless][data-pid="${piPid}"]`)).toHaveCount(0);
  // The process itself ended for everyone, and its record stays in the log with its history for
  // forks (desktop-domain.test.mjs): both tabs read it as killed.
  for (const tab of [b, a]) {
    await expect.poll(() => tab.evaluate(([topic, pid]) => window.fixtureProcRecord(topic, pid), [piTopic, piPid]), { timeout: 60_000 })
      .toMatchObject({ status: 'killed' });
    assert.ok((await tab.evaluate(([topic, pid]) => window.fixtureProcRecord(topic, pid), [piTopic, piPid])).steps >= 1, 'the ended process keeps its history');
  }
  // A link to a window that was closed explains itself
  await b.goto(new URL('/#/window/' + encodeURIComponent(piWin), w.publicUrl).href);
  await b.getByText('That shared window has been closed').first().waitFor({ timeout: 60_000 });
}

// Type `/model <name>` into a Pi window; its header then names that model
async function piModel(page, win, name) {
  await win.locator('.cterm-screen', { hasText: /pi\s+model:/u }).waitFor({ state: 'attached', timeout: 60_000 });
  await win.locator('.xterm:visible').click();
  await page.keyboard.type('/model ' + name, { delay: 10 });
  await page.keyboard.press('Enter');
  await win.locator('.cterm-screen', { hasText: 'model:' + name }).waitFor({ state: 'attached', timeout: 60_000 });
}

async function checkPi(tabA){
    await tabA.locator('#open-pi:not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
    await (await inWelcome(tabA, '[data-quick-exp="pi"]')).click();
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
    // Pi opens on a one-line status and its terminal; the provider settings sit behind the gear
    await expect(piWin.locator('.llm-bar .llm-status')).toHaveText(/^LFM3-1\.7B · /);
    await expect(piWin.locator('.llm-settings')).toBeHidden();
    await piWin.getByRole('button', { name: 'Pi model settings' }).click();
    await piWin.getByRole('combobox', { name: 'Pi model provider' }).selectOption('endpoint');
    await expect(piWin.locator('.llm-bar .llm-status')).toHaveText('qwen2.5-coder:1.5b · via 127.0.0.1:11434');
    await piWin.locator('.xterm:visible').click();
    await tabA.waitForTimeout(150);
    await tabA.keyboard.type('create /mnt/shared/pi-e2e.txt', { delay: 10 });
    await tabA.keyboard.press('Enter');
    await piWin.locator('.cterm-screen', { hasText: /wrote .* bytes to \/mnt\/shared\/pi-e2e\.txt/i }).waitFor({ state: 'attached', timeout: 45_000 });
    await expect(piWin.locator('.llm-bar .llm-status')).toHaveText('qwen2.5-coder:1.5b · ready', { timeout: 30_000 });
    await expect(piWin.locator('.llm-settings .llm-detail')).toHaveText('Endpoint ready (200)');
}
