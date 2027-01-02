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
import { chromium, expect, type Browser, type BrowserContext, type Frame, type Locator, type Page, type Route } from '@playwright/test';
import { checkChess } from './desktop-chess-scenario.ts';
import { typeCommand, waitForOutputLine } from './desktop-terminal.ts';
import { openObservedApp, showWindow, withDialog } from './desktop-windows.ts';
import { checkNotebook } from './desktop-notebook-scenario.ts';
import { checkA11y } from './desktop-a11y-scenario.ts';
import { auditA11y } from './desktop-a11y-audit.ts';
import { checkMobile, PHONE } from './desktop-mobile-scenario.ts';
import { checkModeration, openGuest } from './desktop-moderation-scenario.ts';
import { checkPrivateFork } from './desktop-private-fork-scenario.ts';
import { checkStopped, installStopping, withoutVerifier } from './desktop-stopped-scenario.ts';
import { checkFiles } from './desktop-files-scenario.ts';
import { checkGames } from './desktop-games-scenario.ts';
import { checkPrograms, SILENT_STEPS_KEY } from './desktop-programs-scenario.ts';
import { checkChaos } from './desktop-chaos-scenario.ts';
import { exitedWithStatus } from './job-exit.ts';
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
} from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { staleDist } from './dist-provenance.ts';
import { DIAGNOSTICS_MS, FILL_BOUND_MS, hostImages, provideHostImages, steps, within } from './e2e-steps.ts';
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

type PackedHost = Awaited<ReturnType<typeof startPackedHost>>;
type AccountsDb = NonNullable<PackedHost['accounts']>;
type AgentHandle = ReturnType<typeof startAgentProgram>;
type AgentEvents = Parameters<typeof startAgentProgram>[0]['events'];

interface GuestUser {
  account: string;
  email: string;
  token: string;
}

interface WorldState {
  host: PackedHost;
  app: string;
  preload: string;
  cli: string;
  node: <T = Record<string, unknown>>(args: string[]) => Promise<T>;
  pageUrl: string;
  publicUrl: string;
  pageId: string;
}

interface ExcalidrawElement {
  id: string;
  type: string;
  strokeColor?: string;
  version: number;
  versionNonce: number;
  updated: number;
}

interface ExcalidrawAPI {
  getSceneElements: () => ExcalidrawElement[];
  getSceneElementsIncludingDeleted: () => ExcalidrawElement[];
  updateScene: (scene: Record<string, unknown>) => void;
  setActiveTool: (tool: { type: string }) => void;
}

type DesktopFixtureWindow = Window & typeof globalThis & {
  peerTraffic: { sent: number; live: number };
  fixtureKey: string;
  fixtureAdmit: (key: string) => unknown;
  fixtureReader: () => boolean;
  fixtureWriter: () => boolean;
  fixtureFile: (path: string) => Promise<{ text?: string } | null>;
  fixtureForks: () => Promise<{ childPid: string; outcome: string | null; final: boolean }[]>;
  fixtureWm?: () => Promise<unknown>;
  fixtureProgress?: () => Promise<unknown>;
  fixtureOperations?: { inspect: () => Promise<{ finalized: unknown; materialized?: { outcome?: string; rejectionCode?: string } }> }[];
  fixtureNotices?: string[];
  fixtureLocalProcs: () => { pid: string; status: string }[];
  fixtureProcTopic: (pid: string) => string | null;
  fixtureProcRecord: (topic: string | null, pid: string) => Promise<{ status: string; exitCode: number | null; steps: number } | null>;
  fixtureGuiHold: () => void;
  fixtureGuiQueued?: boolean;
  fixtureGuiRelease: () => void;
}


const lifeTest = process.env.DESKTOP_LIFE === '1';
const directTest = process.env.DESKTOP_DIRECT === '1';
const startupTest = process.env.DESKTOP_STARTUP === '1';
const reconcileGui = process.env.DESKTOP_GUI_RECONCILE === '1';
const piTest = process.env.DESKTOP_PI === '1';
const shellTest = process.env.DESKTOP_SHELL === '1';
const dungeon = process.env.DESKTOP_DUNGEON === '1';
const chessTest = process.env.DESKTOP_CHESS === '1';
const notebookTest = process.env.DESKTOP_NOTEBOOK === '1';
const a11yTest = process.env.DESKTOP_A11Y === '1';
// Bob on a phone: one window at a time, swipes, the terminal key bar's Ctrl-C (desktop-mobile-scenario.mjs)
const mobileTest = process.env.DESKTOP_MOBILE === '1';
// Long pastes and silent programs (desktop-programs-scenario.mjs), then files a program writes
// over several steps, whoever steps it (desktop-files-scenario.mjs)
const filesTest = process.env.DESKTOP_FILES === '1';
// Two people, a seed and a host that restarts: what was confirmed stays (desktop-chaos-scenario.mjs)
const chaosTest = process.env.DESKTOP_CHAOS === '1';
// Two visitors without accounts on a write-anonymous page: shared by default, links, Invite
const anonTest = process.env.DESKTOP_ANON === '1';
// The owner kicks, bans, undoes and unbans an anonymous guest from Who can do what (desktop-moderation-scenario.mjs)
const moderationTest = process.env.DESKTOP_MODERATION === '1';
// A public page stopped at a command: who sees it, who may take it back (desktop-stopped-scenario.mjs)
const stoppedTest = process.env.DESKTOP_STOPPED === '1';
// A visitor without an account forks an earlier moment privately, and goes back (desktop-private-fork-scenario.mjs)
const forkTest = process.env.DESKTOP_FORK === '1';
// The live games as processes of the OS, and how they play (desktop-games-scenario.ts)
const gamesTest = process.env.DESKTOP_GAMES === 'freedoom' || process.env.DESKTOP_GAMES === 'life' ? process.env.DESKTOP_GAMES : null;
const coop = !startupTest && !forkTest && !anonTest && !moderationTest && !stoppedTest && (lifeTest || directTest || dungeon || shellTest || piTest || reconcileGui || chessTest || notebookTest || a11yTest || mobileTest || filesTest || chaosTest || process.env.DESKTOP_COOP === '1');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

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
async function inDrawer(page: Page, selector: string): Promise<Locator> {
  if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').click();
  return page.locator(selector);
}
async function launch(page: Page, selector: string, options?: Parameters<Locator['click']>[0]): Promise<void> {
  await (await inDrawer(page, selector)).click(options);
}
// In a Shared VM a launcher opens shared; its context menu (right-click) opens it privately instead
async function launchPrivately(page: Page, selector: string): Promise<void> {
  const item = page.locator('.wm-menu [data-item="open-private"]');
  // The menu is offered once the workspace has opened and says this device may write: just after a
  // reload a right-click still does nothing, so it is made again
  await expect(async () => {
    await (await inDrawer(page, selector)).click({ button: 'right' });
    await expect(item).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  await item.click();
}
// An item of a window's ⋯ menu (window-menu.mjs): History, Undo my edit, Share a copy…
// (retried: an item such as Undo my edit appears once the window's own edit has settled)
async function windowMenu(win: Locator, item: string): Promise<void> {
  const page = win.page();
  await expect(async () => {
    if (!await page.locator('.wm-menu').count()) await win.locator('.wm-titlebar [data-action="window-menu"]').click();
    const entry = page.locator(`.wm-menu [data-item="${item}"]`);
    if (!await entry.count()) { await page.keyboard.press('Escape'); throw Error(`No ${item} in the window menu yet`); }
    await entry.click();
  }).toPass({ timeout: 30_000 });
}
async function inWelcome(page: Page, selector: string): Promise<Locator> {
  if (await page.locator('#welcome').isHidden()) await page.locator('#open-tour').click();
  return page.locator(selector);
}

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function seedGuestAccount(accounts: AccountsDb, user: Readonly<GuestUser>): Promise<void> {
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

async function world(directory: string): Promise<WorldState> {
  // The engine and kit come from dist, the page templates from this checkout: both must be one revision
  const stale = staleDist(root);
  if (stale) assert.fail(`Stale dist, so this run would test nothing: ${stale}`);
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string): string => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TENDRIL_SANDBOX_ROOT;
  const RUN_MS = 300_000;
  const run = async (command: string, args: string[]): Promise<string> =>
    String((await execute(command, args, { cwd: app, env, timeout: RUN_MS, maxBuffer: 64 * 1024 * 1024 })).stdout);
  await step('unpack the engine', RUN_MS, () => run('tar', ['-xzf', archive('engine'), '-C', engine]));
  const host = await step('start the packed host', 120_000, () => startPackedHost({ root, engine, directory, port: PORT }));
  try {
    // The release's OS images, before anything else uses the host (the workspace, like a user's, has no image package)
    await provideHostImages({ step, say }, host);
    assert.ok(host.accounts);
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
      const page = join(app,'templates/desktop/page.ts');
      const worker = join(app,'templates/desktop/worker-extensions.ts');
      const methods = 'methods: {';
      const code = await readFile(worker,'utf8');
      assert.ok(code.includes(methods));
      await writeFile(worker,code.replace(methods,methods+`
        'fixture.progress': () => ({
          finality:['authority',...app.session.domains.map(d => d.domain)].map(domain => app.session.finality(domain)),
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
      const holdSaves = !(reconcileGui || chessTest) ? '' : `
        let guiGate;
        window.fixtureGuiHold = () => {
          window.fixtureGuiQueued = false;
          guiGate = new Promise(resolve => { window.fixtureGuiRelease = resolve; });
        };
        const pageSession = session;
        const holdingSubmit = async (update, ...rest) => {
          const savedPoint = update.updates?.find(item => item.topic === 'wm')?.input?.arguments?.point;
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
        window.fixtureRecord=async cmd=>{const op=await session.submit({operationId:'fixture.'+crypto.randomUUID(),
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
        window.fixtureReader = () => session.can('read');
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
      await writeFile(page,fixture);
    }
    const setupText = await readFile(join(app, 'setup.ts'), 'utf8');
    await writeFile(join(app, 'setup.ts'), setupText.replace('console.error(`${error.code??error.name}: ${error.message}`)', 'console.error(error?.stack ?? error)'));
    const pack = async (name: string): Promise<string> => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))])) as { filename: string }[];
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
    const node = async <T = Record<string, unknown>>(args: string[]): Promise<T> =>
      JSON.parse(await run(process.execPath, ['--import', setupPreload, ...args])) as T;
    await step('workspace init', RUN_MS, () => node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'desktop-pilot']));
    const page = await step('create the desktop page', RUN_MS, () => node<{ id: string }>([join(app, 'setup.ts'), 'new', 'desktop', '--template', 'desktop', '--name', 'Chronolog Desktop', '--icon', '🖥️']));
    await step('init the page', RUN_MS, () => node([join(app, 'setup.ts'), 'init', 'desktop', '--access', anonTest || forkTest || moderationTest || stoppedTest ? 'write-anonymous' : 'write']));
    await step('deploy the page', RUN_MS, () => node([join(app, 'setup.ts'), 'deploy', 'desktop']));
    const record = await jsonFile<{ open_url: string; page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    const claim = await fetch(record.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` }, signal: AbortSignal.timeout(60_000) });
    if (claim.status !== 303) {
      const body = await claim.text().catch(() => '');
      assert.equal(claim.status, 303, `claim failed (${record.open_url}): ${body.slice(0, 400)}`);
    }
    await claim.body?.cancel();
    assert.ok(host.accounts);
    const ownershipStmt = host.accounts.prepare('SELECT owner_account FROM tendrils WHERE id = ?').bind(page.id) as unknown as {
      first: () => Promise<{ owner_account?: string } | null>;
    };
    const ownership = await ownershipStmt.first();
    assert.equal(ownership?.owner_account, FIXTURE_OWNER.account);
    const publicUrl = new URL('/', record.page_url).href;
    return { host, app, preload, cli, node, pageUrl: record.page_url, publicUrl, pageId: page.id };
  } catch (error) {
    await within(host.dispose(), 30_000, 'host dispose');
    throw error;
  }
}

const scenarioName = ([
  [lifeTest, 'Life reconnect and writer handoff'],
  [directTest, 'Direct desktop previews, durable edits and reconnect'],
  [startupTest, 'Desktop private startup, verified handoff and unavailable workspace'],
  [anonTest, 'Desktop anonymous collaboration, links, Invite and closing'],
  [gamesTest === 'freedoom', 'Freedoom at 35 steps a second, a process that kill ends and a reload keeps'],
  [gamesTest === 'life', 'Life as a process, on two screens'],
  [forkTest, 'Desktop private fork: an earlier moment, private work, back to shared, on a desktop and a phone'],
  [moderationTest, 'Desktop moderation: who can do what, terminals for members, kick, ban with undo, and unban'],
  [stoppedTest, 'Desktop stopped at a command: who sees it, who may take it back, and everyone goes on'],
  [dungeon, 'Shared dungeon'],
  [shellTest, 'Shared shell across two browsers'],
  [piTest, 'Desktop agent connection and shared Pi terminal'],
  [reconcileGui, 'Desktop GUI reconciliation and durable conflict recovery'],
  [chessTest, 'Desktop Chess: shared moves, a refused concurrent move, a verified engine move and a fork'],
  [notebookTest, 'Desktop Notebook: merged cell edits, one shared kernel, and a forked kernel that diverges'],
  [a11yTest, 'Desktop keyboard only (windows, terminal, help, panes, minimise, close, theme), then axe-core, 200% zoom and forced colours'],
  [mobileTest, 'Desktop on a phone: one window at a time, swipes, and the key bar\'s Ctrl-C stops a program'],
  [filesTest, 'Desktop programs: a long paste arrives, a silent program asks, and the files one writes are saved, watched, left or private'],
  [chaosTest, 'Desktop chaos: two people, lost networks, closed tabs and host restarts; what was confirmed is kept once'],
  [coop, 'Desktop WM E2E co-op, admission, replay and disconnect'],
  [true, 'Desktop WM E2E private shell, Shared Terminal, Game of Life, forks and promotion'],
] as [string | boolean | undefined, string][]).find(([enabled]) => enabled)![1];

const directory = ownedTempDir('tdesktop-');
let w: WorldState | undefined;
before(async () => { w = await world(directory); }, { timeout: FILL_BOUND_MS + SETUP_BOUND_MS });
after(async () => {
  if (w) await within(w.host.dispose(), 30_000, 'host dispose');
  if (directory.startsWith(join(tmpdir(), 'tdesktop-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
}, { timeout: 90_000 });

test(scenarioName, { timeout: SCENARIO_MS + DIAGNOSTICS_MS }, async () => {
  const worldState = w!;
  limit(SCENARIO_MS);
  let browser: Browser | undefined;
  let agent: AgentHandle | undefined;
  const contexts: BrowserContext[] = [];
  const logs: string[] = [];
  const assertHealthy = (): void => assert.deepEqual(logs.filter(line =>
    line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')), []);
  const events: AgentEvents = [];
  try {
    await step('the agent comes online', 130_000, async () => {
      agent = startAgentProgram({ cwd: worldState.app, preload: worldState.preload, cli: worldState.cli, events });
      await agent.waitFor(value => value.page === worldState.pageId && value.canAuthor === true, 'agent online for desktop', 120_000);
    });
    await step('launch Chromium', 120_000, async () => {
      browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
    });

    const openUser = async (name: string, token: string, url: string): Promise<Page> => {
      const ctx = await browser!.newContext({ viewport: { width: 1280, height: 860 }, ...(mobileTest && name === 'bob' ? PHONE : {}) });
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
      if (directTest) await ctx.addInitScript(() => {
        // Observe native sends without introducing a second transport: group signals ride the
        // peer links' live lane
        const dw = window as DesktopFixtureWindow;
        dw.peerTraffic = { sent: 0, live: 0 };
        const send = RTCDataChannel.prototype.send;
        RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: string | Blob | ArrayBuffer | ArrayBufferView): void {
          const result = Reflect.apply(send, this, [data]);
          dw.peerTraffic.sent++;
          if (this.label === 'chronolog.live') dw.peerTraffic.live++;
          return result;
        };
      });
      if (stoppedTest) await withoutVerifier(ctx);
      const tab = await ctx.newPage();
      ctx.on('response', r => {
        if (r.status() === 429) logs.push('[' + name + ':backpressure] ' + new URL(r.url()).pathname.split('/').pop() + ' ' + r.headers()['retry-after']);
        // A console 404 names no URL; the log does
        if (r.status() === 404) logs.push('[' + name + ':404] ' + new URL(r.url()).pathname);
      });
      await tab.goto(url);
      await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
      await tab.locator('#status a', { hasText: 'Sign in' }).click();
      await chooseSeparateAccess(tab);
      await tab.waitForFunction(() => (
        !document.querySelector('#status a') &&
        document.documentElement.dataset.osMode === 'shared' &&
        (document.getElementById('open-life') as HTMLButtonElement | null)?.disabled === false &&
        (document.getElementById('open-pi') as HTMLButtonElement | null)?.disabled === false
      ), null, { timeout: 90_000 });
      // A regular arrival needs a local decision before interacting with
      // another device's windows.
      if (await tab.locator('#welcome').isVisible())
        await tab.locator('.welcome-enter').click();
      return tab;
    };

    // The scenario, bounded by what is left of SCENARIO_MS; mark() names its stages
    await step(scenarioName, SCENARIO_MS, async () => {
    if (anonTest) {
      mark('anonymous collaboration');
      await checkAnonymous(browser!, worldState, contexts, logs);
      assertHealthy();
      return;
    }
    if (forkTest) {
      const shots = process.env.DESKTOP_FORK_SHOTS;
      const specs: readonly (readonly [string, import('@playwright/test').BrowserContextOptions])[] = [
        ['desktop', { viewport: { width: 1280, height: 860 } }],
        ['phone', PHONE],
        ['other', { viewport: { width: 1280, height: 860 } }],
      ];
      const [desktop, phone, other] = await Promise.all(specs.map(async ([name, size]) => {
        const ctx = await browser!.newContext(size);
        contexts.push(ctx);
        const tab = await ctx.newPage();
        tab.on('crash', () => logs.push(`[${name}:pageerror] renderer crashed`));
        tab.on('pageerror', e => logs.push(`[${name}:pageerror] ${e.message}`));
        tab.on('console', m => { if (m.type() === 'error') logs.push(`[${name}:console] ${m.text()}`); });
        await tab.goto(worldState.publicUrl);
        await tab.waitForFunction(() => document.documentElement.dataset.osMode === 'shared', null, { timeout: 90_000 });
        return tab;
      }));
      for (const [name, a] of Object.entries({ desktop: desktop!, phone: phone! })) {
        await checkPrivateFork({ a, b: other!, mark: stage => mark(`${name}: ${stage}`), shot: async stage => { if (shots) await a.screenshot({ path: join(shots, `${name}-${stage}.png`) }); } })
          .catch(async error => { if (shots) await a.screenshot({ path: join(shots, `${name}-failed.png`) }).catch(() => {}); throw error; });
      }
      assertHealthy();
      return;
    }
    if (moderationTest) {
      mark('moderation');
      const owner = await openUser('ada', FIXTURE_OWNER.token, worldState.pageUrl);
      await checkModeration(owner, url => openGuest(browser!, url, { contexts, logs }), { publicUrl: worldState.publicUrl });
      assertHealthy();
      return;
    }

    if (stoppedTest) {
      mark('stopped at a command');
      await installStopping(worldState, agent!);
      const ada = await openUser('ada', FIXTURE_OWNER.token, worldState.pageUrl);
      const bob = await openUser('bob', BOB.token, worldState.publicUrl);
      await checkStopped({ ada, bob,
        openGuest: () => openGuest(browser!, worldState.publicUrl, { contexts, logs, prepare: withoutVerifier }) });
      assertHealthy();
      return;
    }

    if (gamesTest !== null) {
      mark('the games');
      const ada = await openUser('ada', FIXTURE_OWNER.token, worldState.pageUrl);
      const openBob = async () => {
        const bob = await openUser('bob', BOB.token, worldState.publicUrl);
        await ada.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), await bob.evaluate(() => (window as DesktopFixtureWindow).fixtureKey));
        await bob.waitForFunction(() => (window as DesktopFixtureWindow).fixtureReader());
        return bob;
      };
      await checkGames({ browser: browser!, ada, openBob, launch, mark, game: gamesTest, shots: process.env.TENDRIL_SCREENSHOTS ?? null });
      assertHealthy();
      return;
    }

    if (coop) {
      // Early returns in individual flows must still fail on either peer's crash.
      const owner = await openUser('ada', FIXTURE_OWNER.token, worldState.pageUrl);
      if (a11yTest) {
        mark('keyboard and accessibility');
        await checkA11y(owner);
        await auditA11y(owner, { launch });
        assertHealthy();
        return;
      }
      const visitor = await openUser('bob', BOB.token, worldState.publicUrl);
      mark('two peers');
      const keys = await Promise.all([owner, visitor].map(page => page.evaluate(() => (window as DesktopFixtureWindow).fixtureKey)));
      for (const key of keys) assert.ok(key, 'missing signed browser identity');
      assert.notEqual(keys[0], keys[1]);
      await exercisePeers(owner,visitor);
      assertHealthy();
      return;
    }

    mark('0. Zero-sign-in private proof');
    // 0. Zero-sign-in private proof: an anonymous visitor runs the Pi agent, changes its model and O(1) forks it with 0 log writes
    {
      const anonCtx = await browser!.newContext({ viewport: { width: 1280, height: 860 } });
      contexts.push(anonCtx);
      anonCtx.on('page', p => {
        p.on('crash', () => logs.push('[browser:pageerror] renderer crashed'));
        p.on('pageerror', e => logs.push(`[anon:pageerror] ${e.message}`));
        p.on('console', m => { if (m.type() === 'error') logs.push(`[anon:console] ${m.text()}`); });
        p.on('response', r => { if (r.status() >= 400 && r.status() !== 429) logs.push(`[anon:http] ${r.status()} ${r.request().resourceType()} ${r.url().slice(0, 200)}`); });
        p.on('requestfailed', r => logs.push(`[anon:requestfailed] ${r.resourceType()} ${r.url().slice(0, 200)} ${r.failure()?.errorText ?? ''}`));
      });
      const anon = await anonCtx.newPage();
      const writes: string[] = [];
      anon.on('request', request => {
        if (/\/_tendril\/log\/submitEntr(?:y|ies)$/u.test(new URL(request.url()).pathname)) writes.push(request.url());
      });
      let releaseConfiguration: () => void = () => {};
      const configurationGate = new Promise<void>(resolve => { releaseConfiguration = resolve; });
      const holdConfiguration = async (route: Route): Promise<void> => {
        await configurationGate;
        await route.continue();
      };
      await anon.route('**/configuration.json', holdConfiguration);
      try {
        await anon.goto(worldState.publicUrl, { waitUntil: 'domcontentloaded' });
        await anon.waitForFunction(() => performance.getEntriesByName('desktop.interactive').length === 1);
        mark('0.1 a private app before the workspace opens');
        await (await inWelcome(anon, '#try-history')).click();
        const privateApp = anon.locator('.wm-window.local[data-local-app="fifteen"]');
        await privateApp.waitFor();
        await anon.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(entry => (entry as PerformanceMark).detail.id === 'fifteen'));
        const iframe = privateApp.locator('iframe');
        const puzzle = (await (await iframe.elementHandle())!.contentFrame())!;
        const canvas = puzzle.locator('#puzzlecanvas');
        // "Rewind it yourself" opens Fifteen with three recorded moves (desktop-scenes.mjs)
        await expect(privateApp.locator('.local-history output')).toHaveText('4 / 4', { timeout: 30_000 });
        const original = await canvas.evaluate(surface => (surface as HTMLCanvasElement).toDataURL());
        await puzzle.locator('#new').click();
        await puzzle.waitForFunction(previous => (document.querySelector('#puzzlecanvas') as HTMLCanvasElement).toDataURL() !== previous, original);
        await expect(privateApp.locator('.local-history output')).toHaveText('5 / 5');
        await iframe.evaluate(frameEl => { (frameEl as HTMLElement).dataset.startupFrame = 'unchanged'; });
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
      const savedCopy = (await privateApp.getAttribute('data-win-id'))!.slice('local-app-'.length);
      await privateApp.locator('[data-action="close"]').click();
      if (startupTest) {
        // The first tab warms the page's offline Service Worker once it is ready; a page it
        // controls gets configuration.json from it, past this page's route. Retire it first:
        // an unregistered worker controls no new navigation.
        await anon.evaluate(async () => {
          for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
        });
        const unavailable = await anonCtx.newPage();
        let rejectConfiguration: () => void = () => {};
        const rejectGate = new Promise<void>(resolve => { rejectConfiguration = resolve; });
        await unavailable.route('**/configuration.json', async route => {
          await rejectGate;
          await route.fulfill({ status: 404 });
        });
        try {
          await unavailable.goto(worldState.publicUrl, { waitUntil: 'domcontentloaded' });
          await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.interactive').length === 1);
          await launch(unavailable, '#open-local-shell');
          await expect(unavailable.locator('#status')).toContainText('1 queued');
        } finally {
          rejectConfiguration();
        }
        await expect(unavailable.locator('#status')).toContainText('workspace unavailable · queued launches cancelled');
        assert.equal(await unavailable.locator('.wm-window[data-win-kind="terminal"]').count(), 0);
        await (await inWelcome(unavailable, '#try-history')).click();
        await unavailable.waitForFunction(() => performance.getEntriesByName('desktop.app-ready').some(entry => (entry as PerformanceMark).detail.id === 'fifteen'));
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
      await anon.locator('#sb-session[data-mode="private"]', { hasText: 'Personal' }).waitFor({ timeout: 15_000 });
      await (await inWelcome(anon, '#launch-demo')).waitFor({ timeout: 15_000 });
      await anon.waitForFunction(() => (document.getElementById('open-pi') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 60_000 });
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
      const demoProcs = await anon.evaluate(() => (window as DesktopFixtureWindow).fixtureLocalProcs());
      assert.ok(demoProcs.some(p => p.status === 'waiting'), JSON.stringify(demoProcs));
      const open = anon.locator('.wm-window:not([hidden]):not(.os-closing)');
      while (await open.count() > 0) {
        const id = await open.first().getAttribute('data-win-id');
        await open.first().locator('button[data-action="close"]').click();
        await anon.locator(`.wm-window[data-win-id="${id}"]`).waitFor({ state: 'detached', timeout: 5_000 });
      }
      await anon.waitForFunction(() => (window as DesktopFixtureWindow).fixtureLocalProcs().every(p => ['exited', 'killed'].includes(p.status)), null, { timeout: 30_000 });
      mark('0.7 private Pi, its model and an O(1) fork');
      await launch(anon, '#open-pi');
      const anonPi = anon.locator('.wm-window.local[data-app-name="pi"]').first();
      await anonPi.waitFor({ timeout: 60_000 });
      await piModel(anon, anonPi, 'delta');
      await anonPi.locator('button[data-action="fork"]').click();
      await anon.waitForFunction(() => document.querySelectorAll('.wm-window.local[data-app-name="pi"]').length === 2, null, { timeout: 60_000 });
      assert.equal(writes.length, 0, 'none of the private work wrote to the shared log');
      await anonCtx.close();
    }

    const tabA = await openUser('ada', FIXTURE_OWNER.token, worldState.pageUrl);
    const tabB = await openUser('bob', BOB.token, worldState.publicUrl);

    const typeInTerm = (page: Page, win: Locator, line: string): Promise<void> => typeCommand(page, win.locator('.xterm'), line);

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
    // 3. Game of Life, a process that runs live: every tab runs it and shows one board
    await launch(tabA, '#open-life');
    const lifeWinA = tabA.locator('.wm-window.shared[data-app-name="life"]').first();
    await lifeWinA.locator('.sim-view').waitFor({ timeout: 60_000 });
    simWindows.life = await lifeWinA.getAttribute('data-win-id');
    const life = simSelector('life');
    const lifeView = (tab: Page): Locator => tab.locator(life);
    // Game of Life is open to everybody: Bob sees it live right away without an
    // Open gate, and Ada plays from the moment she opens it, with no players panel shown.
    await lifeView(tabB).waitFor({ timeout: 60_000 });
    await tabA.waitForFunction(at => Number((document.querySelector(at) as HTMLElement | null)?.dataset.seat) >= 0, life, { timeout: 30_000 });
    await expect(lifeView(tabA).locator('.sim-people')).toBeHidden();
    await lifeView(tabA).locator('[data-sim="pause"]').click();
    for (const tab of [tabA, tabB]) await tab.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.paused === 'true', life, { timeout: 30_000 });
    const before = (await lifeState(tabA, life)).generation!;
    await lifeGeneration(tabB, life, before);
    await lifeView(tabA).locator('[data-sim="step"]').click();
    await lifeGeneration(tabA, life, before + 1);
    const steppedTo = Number(await lifeView(tabA).evaluate(view => (view as HTMLElement).dataset.tick));
    assert.ok(steppedTo > 0, 'the step was played');
    // Tab B renders the same generation
    await lifeGeneration(tabB, life, before + 1);
    // Tab B has the board open, so it doesn't rest: the step is in the log once its stretch is full
    // (240 ticks at 12 a second), and until then there is nothing to rewind
    await tabB.waitForFunction(([at, tick]) => Number((document.querySelector(at) as HTMLElement | null)?.dataset.sealed) >= tick,
      [life, steppedTo] as const, { timeout: 90_000 });
    // A signed-in guest, not a writer, can watch and rewind the board and take over from a sealed
    // moment: a take-over opens a new shared window, which the wm topic accepts from a guest within its
    // window limit (domain.mjs launch with a source, 99a6f717), as the Desktop's canWrite offers it.
    assert.equal(await tabB.evaluate(() => (window as DesktopFixtureWindow).fixtureWriter()), false);
    await lifeView(tabB).locator('[data-sim="rewind"]').click();
    await tabB.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.scrub, life, { timeout: 60_000 });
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
    const bobKey = await tabB.evaluate(() => (window as DesktopFixtureWindow).fixtureKey);
    assert.equal(await tabB.evaluate(() => (window as DesktopFixtureWindow).fixtureWriter()), false);
    await forkButton.click();
    await tabA.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), bobKey);
    await forkedWinB.waitFor({ timeout: 60_000 });
    await forkedWinB.locator('.cterm-screen', { hasText: 'model:alpha' }).waitFor({ state: 'attached', timeout: 60_000 });
    const guestForkPid = await forkedWinB.getAttribute('data-pid');
    await tabB.waitForFunction(() => (window as DesktopFixtureWindow).fixtureWriter(), null, { timeout: 60_000 });
    // Not waitForFunction: it takes a promise for a yes
    const guestFork = (tab: Page, final: unknown, timeout: number) =>
      expect.poll(() => tab.evaluate(async pid => (await (window as DesktopFixtureWindow).fixtureForks()).filter(f => f.childPid === pid), guestForkPid),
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
    assert.equal(await piWinA.locator('.cterm-screen', { hasText: 'model:beta' }).count(), 0);

    // Time-Travel Frame Scrubber: scrub the forked window back locally (0 log facts), fork that step and return to Live
    const forkedPid = await forkedWinB.getAttribute('data-pid');
    await tabB.reload();
    const reloadedFork = tabB.locator(`.wm-window.shared[data-pid="${forkedPid}"]`);
    const scrubberB = reloadedFork.locator('.scrubber-bar:not([hidden])');
    await windowMenu(reloadedFork, 'history');
    await scrubberB.waitFor({ timeout: 15_000 });
    await scrubberB.locator('input[type="range"]').evaluate(el => {
      (el as HTMLInputElement).value = '0';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await reloadedFork.locator('.wm-titlebar button[data-action="fork"]', { hasText: 'Fork step' }).click();
    await tabA.locator('[data-app-name="pi"] .wm-title', { hasText: 'fork at step' }).waitFor({ state: 'attached', timeout: 45_000 });
    await scrubberB.locator('button', { hasText: 'Live' }).click();
    await reloadedFork.locator('.cterm-screen', { hasText: 'model:beta' }).waitFor({ state: 'attached', timeout: 15_000 });
    // Leave one Pi window for step 9: the owner closes every copy, and their processes end
    for (const id of await tabA.locator('.wm-window.shared[data-app-name="pi"]').evaluateAll(wins => wins.map(win => (win as HTMLElement).dataset.winId))) {
      await tabA.locator(`.wm-window[data-win-id="${id}"] [data-action="close"]`).evaluate(button => (button as HTMLElement).click());
    }
    await expect(tabB.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });

    mark('3c. Now a writer');
    // 3c. Now a writer, B takes over from the latest sealed moment: a second shared board starts
    // there at the stepped generation, and the original goes on without it
    await lifeView(tabB).waitFor({ timeout: 60_000 });
    mark('3c.1 B sees the stepped moment sealed');
    await tabB.waitForFunction(([at, tick]) => Number((document.querySelector(at as string) as HTMLElement | null)?.dataset.sealed) >= (tick as number), [life, steppedTo], { timeout: 15_000 });
    mark('3c.2 rewind and take over');
    await lifeView(tabB).evaluate(view => { delete (view as HTMLElement).dataset.scrub; });
    await lifeView(tabB).locator('[data-sim="rewind"]').click();
    await tabB.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.scrub, life, { timeout: 60_000 });
    await expect(lifeView(tabB).locator('[data-sim="takeover"]')).toBeEnabled({ timeout: 30_000 });
    await lifeView(tabB).locator('[data-sim="takeover"]').click();
    mark('3c.3 the copy runs in both tabs');
    const lifeCopy = `.wm-window.shared[data-app-name="life"]:not([data-win-id="${simWindows.life}"]) .sim-view`;
    // Bob's copy takes his stage. For Ada it is someone else's window: an idle stage place, or her
    // taskbar with a notice while she uses the stage (stage-arrivals.mjs); she looks at it there.
    // Inline Game of Life mounts live in Ada's tab without an observed-window Open gate.
    const copyId = await tabB.locator(lifeCopy).first().evaluate(view => (view.closest('.wm-window') as HTMLElement).dataset.winId ?? null);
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
    await tabA.locator('.wm-window.shared[data-app-name="pi"] [data-action="close"]').first().evaluate(button => (button as HTMLElement).click());
    await expect(tabB.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });
    await privatePi.locator('[data-action="close"]').evaluate(button => (button as HTMLElement).click());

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

    assert.equal(logs.filter(line => line.includes(':pageerror]') || line.includes('CODEC_ASSERTION_NON_LOG_TARGET')).length, 0, logs.join('\n'));
    });
  } catch (error) {
    // What needs no page first: a tab busy in a long task cannot hold the rest back
    console.error(`Failed at step "${current()}": ${error instanceof Error ? error.message : String(error)}`);
    console.error('agent events:', events.slice(-20).map(e => JSON.stringify(e)).join('\n'));
    if (agent?.stderr?.()) console.error('agent stderr:', agent.stderr());
    console.error('host OS images:', JSON.stringify(await within(hostImages(worldState.host.service), 15_000, 'host OS images')));
    for (const ctx of contexts) {
      for (const p of ctx.pages()) {
        if (process.env.DESKTOP_EVIDENCE) {
          const label = 'peer-'+contexts.indexOf(ctx)+'-tab-'+ctx.pages().indexOf(p);
          await p.screenshot({path:join(process.env.DESKTOP_EVIDENCE,label+'.png'),timeout:5000}).catch(()=>{});
        }
        const diag = await within(p.evaluate(() => {
          const dw = window as DesktopFixtureWindow;
          return {
            status: document.getElementById('status')?.textContent ?? null,
            traffic: dw.peerTraffic,
            notices: dw.fixtureNotices,
            // Which of this page's writes were refused, and why
            refused: [...document.querySelectorAll('#refused-list li')].map(li => li.textContent),
            previews: [...document.querySelectorAll('.wm-viewers,.proc-status,.canvas-status')].map(e=>e.textContent),
            canvasMeta: document.querySelector('.canvas-meta')?.textContent ?? null,
            wins: [...document.querySelectorAll('.wm-window')].map(el => {
              const h = el as HTMLElement;
              return {
                pid: h.dataset.pid,
                kind: h.dataset.winKind,
                app: h.dataset.appName,
                text: h.innerText?.slice(-380),
                hidden: h.hidden,
                meta: h.querySelector('.canvas-meta')?.textContent ?? null,
                scrubberHidden: h.querySelector<HTMLElement>('.scrubber-bar')?.hidden ?? null,
                syncPillHidden: h.querySelector<HTMLElement>('.wm-sync-pill')?.hidden ?? null,
                syncPill: h.querySelector('.wm-sync-pill')?.textContent ?? null,
              };
            }),
            localWins: document.querySelectorAll('.wm-window.local').length,
            shell: document.querySelector('.wm-window.shared[data-win-kind="terminal"] .cterm-screen')?.textContent?.slice(-500),
            cards: document.querySelectorAll('.proposal-card').length,
          };
        }).catch(() => null), 5_000, 'page state');
        const progress = await within(p.evaluate(async()=> {
          const dw = window as DesktopFixtureWindow;
          const results=await Promise.race([
            Promise.all([dw.fixtureProgress?.(),...(dw.fixtureOperations??[]).slice(-3).map(async op=>{
              const i=await op.inspect();
              return [i.finalized,i.materialized?.outcome,i.materialized?.rejectionCode];
            })]),
            new Promise(resolve=>setTimeout(()=>resolve('owner busy'),3000)),
          ]);
          return results;
        }).catch((e: unknown)=>e instanceof Error ? e.message : String(e)), 5_000, 'replica progress');
        logs.push('[replica] '+JSON.stringify(progress));
        logs.push('[wm] '+JSON.stringify(await within(p.evaluate(() => (window as DesktopFixtureWindow).fixtureWm?.()).catch((e: unknown) => e instanceof Error ? e.message : String(e)), 8_000, 'wm state')));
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
    await within(Promise.all(contexts.map(c => c.close().catch(() => {}))), 10_000, 'contexts close');
    await within(agent?.stop(), 25_000, 'agent stop');
    await within(browser?.close(), 15_000, 'browser close');
  }
});
async function exercisePeers(owner: Page, visitor: Page): Promise<void> {
  const worldState = w!;
  if (lifeTest) return await checkLife(owner, visitor);
  if (directTest) {
    await owner.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), await visitor.evaluate(() => (window as DesktopFixtureWindow).fixtureKey));
    await visitor.waitForFunction(() => (window as DesktopFixtureWindow).fixtureReader());
    return await checkDirectApps(owner, visitor, true);
  }
  if (dungeon) {
    const win = (tab: Page) => tab.locator('.wm-window.shared[data-app-name="nethack"]');
    const game = (tab: Page) => win(tab).frameLocator('iframe:not([inert])').first();
    const key = async (tab: Page, command: string) => {
      await game(tab).locator('body').evaluate(body => body.ownerDocument.defaultView?.focus());
      await tab.keyboard.press(command);
    };
    const turn = (tab: Page, n: number) => game(tab).locator('.status').getByText('T:' + n, { exact: true }).waitFor({ timeout: 60000 });
    await owner.evaluate(() => document.getElementById('open-nethack')?.click());
    const first = game(owner);
    await first.getByText("Shall I pick character's race", { exact: false }).waitFor();
    await key(owner, 'y');
    await first.getByText('Is this ok?', { exact: false }).waitFor();
    await key(owner, 'y');
    await turn(owner, 1);
    const lore = first.locator('.temporary-windows .text.blocking');
    if (await lore.count()) await lore.click();
    await first.getByText('welcome to NetHack!', { exact: false }).waitFor();
    if (await first.locator('.temporary-windows.backdrop').count()) await key(owner, 'Escape');
    // The game's bundle is several MB: a visitor sees its card until they open it
    await openObservedApp(win(visitor));
    await turn(visitor, 1);
    await visitor.evaluate(() => document.getElementById('open-nethack')?.click());
    assert.equal(await win(visitor).count(), 1);
    await key(owner, '.');
    await turn(owner, 2);
    await turn(visitor, 2);
    await key(visitor, '.');
    await turn(visitor, 3);
    await turn(owner, 3);
    await launch(owner, '#open-local-shell');
    await owner.locator('.wm-window.shared[data-win-kind="terminal"] .xterm').waitFor();
    await owner.setViewportSize({ width: 800, height: 860 });
    let downloads = 0;
    owner.on('request', r => { if (new URL(r.url()).pathname.endsWith('/nethack.json')) downloads++; });
    await owner.reload();
    await owner.locator('.wm-window.shared[data-win-kind="terminal"] .xterm').waitFor({ timeout: 60000 });
    const tab = owner.locator('.wtab', { hasText: 'NetHack' });
    await tab.waitFor();
    assert.equal(await win(owner).count(), 0);
    assert.equal(downloads, 0);
    await tab.click();
    await turn(owner, 3);
    return;
  }
  if (shellTest) {
    await launch(visitor, '#open-local-shell');
    const shell = '.wm-window.shared[data-win-kind="terminal"]';
    const send = (tab: Page, line: string) => typeCommand(tab, tab.locator(shell + ' .xterm:visible'), line);
    const seen = (tab: Page, text: string | RegExp) => tab.locator(shell + ' .cterm-screen', { hasText: text }).waitFor({ state: 'attached', timeout: 45000 });
    // The program's own output row, not the typed command that holds the same text
    const row = (tab: Page, line: string) => waitForOutputLine(tab.locator(shell + ' .cterm-screen'), line, { timeout: 45000 });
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
    for (const tab of [owner, visitor]) {
      const text = (await tab.locator(shell + ' .cterm-screen').textContent()) ?? '';
      assert.equal(text.split('>> shared-once.txt').length, 2);
      await expect.poll(() => tab.evaluate(async () => (await (window as DesktopFixtureWindow).fixtureFile('/shared/shared-once.txt'))?.text),
        { timeout: 30000 }).toBe('test\n');
      assert.doesNotMatch(text, /FOLD_INTERRUPTED|test\r?\ntest/);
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
  if(reconcileGui)return await checkGuiReconciliation(owner,visitor);
  if(chessTest)return await checkChess(owner,visitor,{launch});
  if(notebookTest)return await checkNotebook(owner,visitor,{launch});
  if(mobileTest)return await checkMobile(owner,visitor,{launch});
  if(filesTest){
    await checkPrograms(owner,{launch,launchPrivately});
    return await checkFiles(owner,visitor,{launch,launchPrivately});
  }
  if (chaosTest) return await checkChaos({ ada: owner, bob: visitor }, { host: worldState.host, launch });
  return await checkCoop(owner, visitor);
}

// A game that runs live has no host: everybody who plays or watches runs its process, players send
// their inputs to each other, and the log gets a stretch of them at a time. Whoever runs the
// stretches in the log again must come to what the log says.
// Each app's original window, by id once known (a take-over opens a second one)
const simWindows: Record<string, string | null> = {};
const simSelector = (app: string): string => (simWindows[app] ? '.wm-window[data-win-id="' + simWindows[app] + '"]'
  : '.wm-window[data-app-name="' + app + '"]') + ' .sim-view';
// Life's Clear board sits behind the board's ⋯ (More options), with Speed
async function clearLife(view: Locator): Promise<void> {
  const clear = view.locator('[data-sim="clear"]');
  if (!await clear.isVisible()) await view.getByRole('button', { name: 'More options' }).click();
  await clear.click();
}
function simView(t: Page, app: string): Locator { return t.locator(simSelector(app)).first(); }
const simData = (t: Page, app: string): Promise<Record<string, string | undefined>> =>
  simView(t, app).evaluate(v => ({ ...(v as HTMLElement).dataset }));
// Which place the log gave this tab: `data-seat` on the view is a test hook for it, -1 while it watches.
// People never see places: opening a window joins without naming one, and the log picks any free one
const sitsAt = (t: Page, app: string, slot: number) =>
  t.waitForFunction(([at, s]) => (document.querySelector(at as string) as HTMLElement | null)?.dataset.seat === String(s),
    [simSelector(app), slot], { timeout: 30000 });
// Life is an open canvas: it has no seat buttons (its lobby stays hidden). Opening the window sits its
// opener down, and anyone else sits by pressing a control or the board (live-view.ts
// `sit`). `selector` is the view; its `data-seat` is the slot, -1 while it watches
const holdsSeat = (t: Page, selector: string) =>
  t.waitForFunction(at => Number((document.querySelector(at) as HTMLElement | null)?.dataset.seat) >= 0, selector,
    { timeout: 30000 });
// The players, Stop playing, Verify and the connection readout sit behind the bar's ⋯ (More options). It toggles,
// so press it only while it is closed
async function openMore(view: Locator): Promise<void> {
  const more = view.getByRole('button', { name: 'More options', exact: true });
  if (await more.getAttribute('aria-expanded') === 'false') await more.click();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
}
// Life's engine state as a view shows it: every seat reads the same board
async function lifeState(tab: Page, selector: string): Promise<{ generation?: number; alive?: number }> {
  return JSON.parse((await tab.locator(selector).first().evaluate(view => (view as HTMLElement).dataset.players ?? '[{}]')) as string)[0] as { generation?: number; alive?: number };
}
const lifeGeneration = (tab: Page, selector: string, n: number | undefined) => expect.poll(async () =>
  (await lifeState(tab, selector).catch(() => ({} as { generation?: number }))).generation, { timeout: 60_000 }).toBe(n);
// Both tabs run what the log has of the game again (Verify), past `afterTick`: each comes to what the
// log says, and both to the same
async function agreeOnLog(a: Page, b: Page, app: string, afterTick: number): Promise<string> {
  for (const t of [a, b]) {
    await t.waitForFunction(([sel, tick]) => Number((document.querySelector(sel as string) as HTMLElement | null)?.dataset.sealed) > (tick as number),
      [simSelector(app), afterTick], { timeout: 60000 });
    await openMore(simView(t, app));
  }
  let said: (string | undefined)[] = [];
  await expect.poll(async () => {
    said = await Promise.all([a, b].map(async t => {
      await simView(t, app).evaluate(v => { delete (v as HTMLElement).dataset.verified; });
      await simView(t, app).locator('[data-sim="verify"]').click();
      await expect(simView(t, app).locator('[data-sim="verify"]')).toBeEnabled({ timeout: 60000 });
      return (await simData(t, app)).verified;
    }));
    return said.every(Boolean) && said[0] === said[1] ? 'the same' : said.join(' and ');
  }, { timeout: 120000, message: app + ': both replicas come to' }).toBe('the same');
  return said[0]!;
}

async function checkCoop(a: Page, b: Page): Promise<void> {
  const app = 'freedoom';
  const view = (t: Page) => simView(t, app);
  const control = (t: Page, k: string) => view(t).locator('[data-sim="' + k + '"]');
  // The ⋯ panel's roster: one entry per person playing, by name and colour; no buttons
  const players = (t: Page) => view(t).locator('.sim-people .sim-roster .sim-player');
  const states = async () => {
    for (const t of [a, b])
      console.log(await t.locator('#local-app-status,.sim-readout,.sim-people .sim-roster,.wm-sync-pill').allTextContents());
  };
  console.log('Both signed in');
  await a.locator('#open-freedoom').evaluate(el => (el as HTMLElement).click());
  simWindows[app] = await a.locator('.wm-window[data-app-name="freedoom"]').first().getAttribute('data-win-id');
  const at0 = simSelector(app);
  // Opening the window starts the game's process and shows its first picture. Nobody plays before Play
  await expect(control(a, 'play')).toBeVisible({ timeout: 90000 });
  await expect(view(a).locator('canvas.sim-live')).toHaveAttribute('data-input', 'off');
  assert.equal((await simData(a, app)).tick, undefined, 'the game holds until a player presses Play');
  await a.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), await b.evaluate(() => (window as DesktopFixtureWindow).fixtureKey));
  await b.waitForFunction(() => (window as DesktopFixtureWindow).fixtureReader());
  await checkFabric(a, b);
  await checkDirectApps(a, b);
  // B sees A's game with the picture the log has of it; the game itself is downloaded when B plays or
  // watches. ▶ Play sits each of them down on a free seat, the log picking which
  await showWindow(b, simWindows[app], 'Freedoom');
  await expect(control(b, 'play')).toBeVisible({ timeout: 60000 });
  assert.equal((await simData(b, app)).tick, undefined, 'B runs nothing before it plays');
  await control(a, 'play').click();
  await sitsAt(a, app, 0);
  await expect(control(b, 'play')).toHaveText('▶ Join Game', { timeout: 60000 });
  await control(b, 'play').click();
  await sitsAt(b, app, 1);
  await openMore(view(b));
  await openMore(view(a));
  // Both see both people playing
  for (const t of [a, b]) {
    await expect(view(t).locator('.sim-role')).toContainText("You're playing");
    await expect(players(t)).toHaveCount(2, { timeout: 30000 });
    await expect(view(t).locator('.sim-people .sim-player[data-you="true"] .sim-player-name')).toHaveText('You');
    await expect(view(t).locator('canvas.sim-live')).toHaveAttribute('data-input', 'on', { timeout: 30000 });
    await t.waitForFunction(at => Number((document.querySelector(at) as HTMLElement | null)?.dataset.tick) > 35, at0, { timeout: 30000 });
    await expect(control(t, 'play')).toBeHidden({ timeout: 30000 });
  }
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
  await a.waitForFunction(sel => Number((document.querySelector(sel) as HTMLElement).dataset.sealed) > 280, at, { timeout: 60000 });
  await states();
  console.log('Freedoom: both come to what the log says', await agreeOnLog(a, b, app, 280));
  const p = await simData(a, app);
  const parsedPlayers = JSON.parse(p.players ?? '[]') as { x: number; angle: number }[];
  assert.ok(parsedPlayers[0].x !== -192, 'P1 moved');
  assert.ok(parsedPlayers[1].angle !== 0, 'P2 turned');
  // Rewind to a sealed moment and take over from there: a second shared window, the original stays
  await control(a, 'rewind').click();
  await a.waitForFunction(sel => (document.querySelector(sel) as HTMLElement).dataset.scrub, at, { timeout: 60000 });
  await control(a, 'takeover').click();
  // A's copy reaches B as someone else's new window: on an idle stage place, or in B's taskbar with
  // a notice while B uses the stage. Either way it never takes the place of the game B plays in
  const original = (t: Page) => t.locator(`.wm-window[data-win-id="${simWindows[app]}"]`);
  await expect.poll(async () => await b.locator('.wm-window[data-app-name="freedoom"]').count() === 2 ||
    await b.locator('.os-toast', { hasText: /opened Freedoom/u }).count() > 0, { timeout: 30000 }).toBe(true);
  await expect(original(b)).toBeVisible();
  await expect(view(b).locator('.sim-role')).toContainText("You're playing");
  await control(a, 'live').click();
  console.log('Take over OK');
  await checkLifeTogether(a, b);
  // B still has its game on stage: Life came while B played, and B looking at Life kept the game
  // beside it. A opened Life itself, which took A's stage: A switches back to the original match
  await expect(original(b)).toBeVisible();
  await showWindow(a, simWindows[app], 'Freedoom');
  // B stops playing mid-match: A is told and B watches: no input, sound off until B turns it on, A
  // alone in the roster, B counted among the watchers
  await openMore(view(b));
  await openMore(view(a));
  await control(b, 'stop').click();
  await b.waitForFunction(sel => (document.querySelector(sel) as HTMLElement | null)?.dataset.role === 'spectator', at, { timeout: 30000 });
  await expect(view(b).locator('.sim-role')).toHaveText(/^Watching/);
  await expect(view(b).locator('canvas.sim-live')).toHaveAttribute('data-input', 'off');
  await expect(control(b, 'stop')).toBeHidden();
  await view(a).locator('.sim-feed li', { hasText: /left/ }).waitFor({ timeout: 30000 });
  for (const t of [a, b]) await expect(players(t)).toHaveCount(1, { timeout: 30000 });
  await expect(view(b).locator('.sim-people .sim-watchers')).toHaveText(/^\d+ watching$/);
  // Nothing makes B a player again by itself: it watches until it presses Join
  await b.waitForTimeout(1500);
  assert.equal((await simData(b, app)).seat, '-1', 'a watcher who stopped playing stays a watcher');
  console.log('Stop playing OK');
  // ▶ Join Game: B plays again at once (the match is on, so input goes straight in), both in the roster
  await control(b, 'join').click();
  await b.waitForFunction(sel => Number((document.querySelector(sel) as HTMLElement | null)?.dataset.seat) >= 0, at, { timeout: 30000 });
  await expect(view(b).locator('canvas.sim-live')).toHaveAttribute('data-input', 'on', { timeout: 30000 });
  for (const t of [a, b]) await expect(players(t)).toHaveCount(2, { timeout: 30000 });
  console.log('Join again OK');
  // No host: when P2's browser goes, P1's match keeps running
  const before = Number((await simData(a, app)).tick);
  await b.close();
  await a.waitForFunction(([sel, t]) => Number((document.querySelector(sel as string) as HTMLElement).dataset.tick) > (t as number) + 70, [at, before], { timeout: 20000 });
  console.log('Leaderless OK');
}

// Two peers paint the same board live; the replicas agree on every sealed generation
async function checkLifeTogether(a: Page, b: Page): Promise<void> {
  const app = 'life';
  const view = (t: Page) => simView(t, app);
  await a.locator('#open-life').evaluate(el => (el as HTMLElement).click());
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
  const seatOf = (t: Page) => view(t).evaluate(v => Number((v as HTMLElement).dataset.seat));
  if (await seatOf(b) < 0) {
    const pad = view(b).locator('canvas.sim-live');
    await pad.waitFor({ timeout: 60000 });
    const padBox = (await pad.boundingBox())!;
    await b.mouse.click(padBox.x + padBox.width * 0.5, padBox.y + padBox.height * 0.5);
  }
  await holdsSeat(b, at);
  // Each tab shows its own join at once; two joins made together take their places in log order, which
  // both tabs learn a moment later
  await expect.poll(async () => new Set([await seatOf(a), await seatOf(b)]).size, { message: 'each player sits at its own seat', timeout: 30000 }).toBe(2);
  await view(a).locator('[data-sim="pause"]').click();
  await b.waitForFunction(sel => (document.querySelector(sel) as HTMLElement).dataset.paused === 'true', at, { timeout: 20000 });
  await clearLife(view(b));
  // A draws a line while B stamps a glider at the same time
  const box = (await view(a).locator('canvas.sim-live').boundingBox())!;
  await a.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await a.mouse.down();
  await a.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 8 });
  await a.mouse.up();
  await view(b).locator('[data-tool="glider"]').click();
  const target = (await view(b).locator('canvas.sim-live').boundingBox())!;
  await b.mouse.click(target.x + target.width * 0.7, target.y + target.height * 0.3);
  await view(b).locator('[data-sim="step"]').click();
  // B's pointer shows on A's board (window presence), and A's feed says who paused and stamped
  await b.mouse.move(target.x + target.width * 0.4, target.y + target.height * 0.6);
  await a.locator('.wm-window.shared[data-app-name="life"] .live-cursor').first().waitFor({ timeout: 20000 });
  await view(a).locator('.sim-feed li', { hasText: 'stamped a glider' }).waitFor({ timeout: 20000 }).catch(async (error: unknown) => {
    // Whether A ran past the tick B stamped at (`rollback`): a late input is run again without its events
    for (const [who, tab] of [['A', a], ['B', b]] as const) {
      console.error(`Life ${who}:`, await simData(tab, app), await view(tab).locator('.sim-feed').innerText().catch(() => ''));
    }
    throw error;
  });
  // The feed is the board's one place for who did what: B hears that A paused it
  await view(b).locator('.sim-feed li', { hasText: / paused$/u }).waitFor({ timeout: 20000 });
  const sealed = Number((await simData(a, app)).tick);
  await expect.poll(async () => (JSON.parse((await simData(b, app)).players ?? '[{}]') as { alive: number }[])[0].alive, { timeout: 20000 }).toBeGreaterThan(5);
  // Neither lost its seat: nobody pressed Stop playing, and a watcher's Verify compares less than a player's
  for (const [who, tab] of [['A', a], ['B', b]] as const) assert.ok(await seatOf(tab) >= 0, `${who} still sits: ${await view(tab).locator('.sim-feed').innerText().catch(() => '')}`);
  console.log('Life: both come to what the log says', await agreeOnLog(a, b, app, sealed));
  // Resumed on both boards, so whoever reads `paused` next does not read the old pause
  await view(a).locator('[data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(sel => (document.querySelector(sel) as HTMLElement | null)?.dataset.paused === 'false', at, { timeout: 20000 });
  console.log('Life together OK');
}

// DESKTOP_LIFE: two writers on one Game of Life. One goes offline while the other steps, catches up
// on reconnect, steps it again, takes over from a sealed moment, and only the opener may close it.
async function checkLife(a: Page, b: Page): Promise<void> {
  await a.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), await b.evaluate(() => (window as DesktopFixtureWindow).fixtureKey));
  await b.waitForFunction(() => (window as DesktopFixtureWindow).fixtureWriter(), null, { timeout: 60000 });
  await checkLifeTogether(a, b);
  const life = simSelector('life');
  const view = (tab: Page) => tab.locator(life);
  if (await view(a).evaluate(v => (v as HTMLElement).dataset.paused) !== 'true') await view(a).locator('[data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(sel => (document.querySelector(sel) as HTMLElement | null)?.dataset.paused === 'true', life, { timeout: 20000 });
  // A glider gun stamped by B: both boards hold exactly its 36 cells, and A's feed names B
  await clearLife(view(b));
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({} as { alive?: number }))).alive, { timeout: 30000 }).toBe(0);
  await view(b).locator('[data-tool="gun"]').click();
  const board = (await view(b).locator('canvas.sim-live').boundingBox())!;
  await b.mouse.move(board.x + board.width / 2, board.y + board.height / 2);
  await expect(view(b).locator('canvas.sim-ghost')).toBeVisible();
  await b.mouse.click(board.x + board.width / 2, board.y + board.height / 2);
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({} as { alive?: number }))).alive, { timeout: 30000 }).toBe(36);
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
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({} as { alive?: number }))).alive, { timeout: 30000 }).toBe(37);
  await b.keyboard.press('Space');
  for (const tab of [a, b]) await expect.poll(async () => (await lifeState(tab, life).catch(() => ({} as { alive?: number }))).alive, { timeout: 30000 }).toBe(36);
  console.log('Life keyboard cursor OK');
  const start = (await lifeState(a, life)).generation!;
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
  const steppedAt = Number(await view(b).evaluate(v => (v as HTMLElement).dataset.tick));
  console.log('Life caught up after reconnect', await agreeOnLog(a, b, 'life', steppedAt));
  // B takes over from the latest sealed moment; the copy starts at the stepped generation
  await b.waitForFunction(([at, tick]) => Number((document.querySelector(at as string) as HTMLElement | null)?.dataset.sealed) > (tick as number), [life, steppedAt], { timeout: 60000 });
  await view(b).evaluate(v => { delete (v as HTMLElement).dataset.scrub; });
  await view(b).locator('[data-sim="rewind"]').click();
  await b.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.scrub, life, { timeout: 60000 });
  await view(b).locator('[data-sim="takeover"]').click();
  const copy = `.wm-window.shared[data-app-name="life"]:not([data-win-id="${simWindows.life}"]) .sim-view`;
  for (const tab of [a, b]) await lifeGeneration(tab, copy, start + 4);
  await view(b).locator('[data-sim="live"]').click();
  await view(a).locator('[data-sim="step"]').click();
  await lifeGeneration(b, life, start + 5);
  await lifeGeneration(b, copy, start + 4);
  // Only the opener (or an administrator) closes a shared window, and it closes for everyone
  const original = (tab: Page) => tab.locator(`.wm-window[data-win-id="${simWindows.life}"]`);
  const guestClose = original(b).locator('[data-action="close"]');
  assert.ok(await guestClose.isDisabled());
  await original(a).locator('[data-action="close"]').evaluate(button => (button as HTMLElement).click());
  for (const tab of [a, b]) await original(tab).waitFor({ state: 'detached' });
  delete simWindows.life;
  console.log('Life take-over and close OK');
}

// The page's peer fabric between two browsers: each tab's presence shows the other, and a fact
// reaches the visitor over its peer link while every fact pull of its Worker is held back.
async function checkFabric(a: Page, b: Page): Promise<void> {
  for (const page of [a, b]) await page.locator('#presence-list .presence-pill').first().waitFor({ state: 'attached', timeout: 60000 });
  console.log('Presence shows both tabs OK');
  const held: Route[] = [];
  const pulls = /\/_tendril\/log\/(?:.*\/)?(?:pullAfter|getEntriesByFactIds|reconcileUnsequenced|boot)(?:[/?]|$)/;
  // Every fact pull the visitor starts, and whether it ended: a pull that began before the route
  // went up is not held, and it could carry the write as well as the link
  const open = new Set<unknown>();
  let answeredWhileHeld = 0;
  let holding = false;
  const started = (request: { url: () => string }) => { if (pulls.test(request.url())) open.add(request); };
  const failed = (request: unknown) => { open.delete(request); };
  // A pull answered once the hold began (one begun before this listener too) could carry the write
  const answered = (request: { url: () => string }) => { open.delete(request); if (holding && pulls.test(request.url())) answeredWhileHeld += 1; };
  b.context().on('request', started);
  b.context().on('requestfinished', answered);
  b.context().on('requestfailed', failed);
  await b.context().route(pulls, route => { held.push(route); });
  try {
    // Once the pulls begun before the route have ended, every pull is held until the end
    const heldRequests = () => new Set(held.map(route => route.request()));
    await expect.poll(() => [...open].filter(request => !heldRequests().has(request as ReturnType<Route['request']>)).length,
      { message: 'a fact pull begun before the hold is still open', timeout: 30000 }).toBe(0);
    holding = true;
    const shared = (page: Page) => page.locator('.wm-window.shared[data-win-kind="terminal"]');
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

async function checkDirectApps(a: Page, b: Page, reconnect = false): Promise<void> {
  await checkLiveCanvas(a, b, reconnect);
  // The Terminal launcher opens the Shared Terminal while new windows open shared
  await launch(a, '#open-local-shell');
  const win = (page: Page) => page.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  // Both have the window open: each is in its group and sees the other as a viewer
  for (const page of [a, b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({ timeout: 60000 });
  await typeCommand(a, win(a).locator('.xterm:visible'), 'echo direct-42');
  await waitForOutputLine(win(b).locator('.cterm-screen'), 'direct-42', { timeout: 30000 });
  await win(a).locator('[data-action="close"]').click();
  for (const page of [a, b]) await win(page).waitFor({ state: 'detached' });
  console.log('Direct preview link and shared update OK terminal');
}

// Game of Life live between two writers: opening the window joins its group, a seat's inputs cross
// as group signals over a peer link's live lane, and its committed inputs survive a reload
async function checkLiveCanvas(a: Page, b: Page, reconnect: boolean): Promise<void> {
  await launch(a, '#open-life');
  const win = (page: Page) => page.locator('.wm-window.shared[data-app-name="life"]').first();
  const life = '.wm-window.shared[data-app-name="life"] .sim-view';
  const view = (page: Page) => page.locator(life).first();
  const alive = (page: Page, n: number) => expect.poll(async () => (await lifeState(page, life).catch(() => ({} as { alive?: number }))).alive, { timeout: 60000 }).toBe(n);
  for (const page of [a, b]) await view(page).waitFor({ timeout: 60000 });
  // Opening the window is joining its group: no button, each sees the other as a viewer
  for (const page of [a, b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({ timeout: 60000 });
  // Opening the window made its opener a player: an open canvas has no players panel
  await holdsSeat(a, life);
  await expect(view(a).locator('.sim-people')).toBeHidden();
  await view(a).locator('[data-sim="pause"]').click();
  for (const page of [a, b]) await page.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.paused === 'true', life, { timeout: 20000 });
  await clearLife(view(a));
  for (const page of [a, b]) await alive(page, 0);
  // The seat's inputs cross as group signals over a peer link's live lane, not as saved steps
  const liveBefore = directTest ? await a.evaluate(() => (window as DesktopFixtureWindow).peerTraffic.live) : 0;
  const surface = view(a).locator('canvas.sim-live');
  await surface.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const box = (await surface.boundingBox())!;
  await a.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  if (directTest) await expect.poll(() => a.evaluate(() => (window as DesktopFixtureWindow).peerTraffic.live), { message: 'the inputs went over a peer link', timeout: 15000 })
    .toBeGreaterThan(liveBefore);
  for (const page of [a, b]) await alive(page, 1);
  if (reconnect) {
    // Commits keep flowing beside the group, and a reload leaves the group and joins it again
    const drawnAt = Number(await view(a).evaluate(v => (v as HTMLElement).dataset.tick));
    await a.waitForFunction(([at, tick]) => Number((document.querySelector(at as string) as HTMLElement | null)?.dataset.sealed) > (tick as number), [life, drawnAt], { timeout: 60000 });
    await b.reload();
    await alive(b, 1);
    for (const page of [a, b]) await win(page).locator('.wm-viewers[data-count="1"]').waitFor({ timeout: 60000 });
  }
  await win(a).locator('[data-action="close"]').evaluate(button => (button as HTMLElement).click());
  for (const page of [a, b]) await win(page).waitFor({ state: 'detached' });
  console.log('Direct Life group, committed inputs and leave OK');
}

async function checkGuiReconciliation(a: Page, b: Page): Promise<void> {
  await a.evaluate(key => (window as DesktopFixtureWindow).fixtureAdmit(key), await b.evaluate(() => (window as DesktopFixtureWindow).fixtureKey));
  await b.waitForFunction(() => (window as DesktopFixtureWindow).fixtureReader());
  // Excalidraw keyed merge: elements by id through the format lens checkpoint.
  const title = 'Excalidraw';
  const win = (page: Page) => page.locator('.wm-window.shared[data-app-name="excalidraw"]').first();
  const local = (page: Page) => page.locator('.wm-window.local').filter({ has: page.locator(`iframe[title="${title}"]`) }).first();
  const frame = async (targetWin: Locator, active = true): Promise<Frame> => {
    const handle = await targetWin.locator(active ? `iframe[title="${title}"]:not([inert])` : `iframe[title="${title}"]`).first().elementHandle();
    return (await handle!.contentFrame())!;
  };
  // The view exposes Excalidraw's own API inside its sandbox as excalidrawAPI.
  const editor = async (targetWin: Locator, active?: boolean): Promise<Frame> => {
    const content = await frame(targetWin, active);
    await content.waitForFunction(() => (globalThis as { excalidrawAPI?: ExcalidrawAPI }).excalidrawAPI?.getSceneElements().some(e => e.id === 'merge'),
      null, { timeout: 45000 });
    return content;
  };
  const scene = async (targetWin: Locator, active?: boolean): Promise<Record<string, { type: string; strokeColor?: string }>> =>
    (await editor(targetWin, active)).evaluate(() =>
      Object.fromEntries((globalThis as { excalidrawAPI?: ExcalidrawAPI }).excalidrawAPI!.getSceneElements().map(e => [e.id, { type: e.type, strokeColor: e.strokeColor }])));
  const stroke = (targetWin: Locator, id: string, value: string, active?: boolean) =>
    expect.poll(async () => (await scene(targetWin, active))[id]?.strokeColor, { timeout: 30000 }).toBe(value);
  const present = (targetWin: Locator, id: string, yes = true) =>
    expect.poll(async () => !!(await scene(targetWin))[id], { timeout: 30000 }).toBe(yes);
  // Pan to empty canvas, choose a tool and drag with the pointer.
  const draw = async (page: Page, tool: string, targetWin = win(page)): Promise<string> => {
    const surface = targetWin.locator(`iframe[title="${title}"]:not([inert])`).first();
    await surface.scrollIntoViewIfNeeded();
    const content = await editor(targetWin);
    const before = await content.evaluate(toolName => {
      const api = (globalThis as { excalidrawAPI?: ExcalidrawAPI }).excalidrawAPI!;
      api.updateScene({ appState: { scrollX: -3000, scrollY: -3000 } });
      api.setActiveTool({ type: toolName });
      return api.getSceneElements().map(e => e.id);
    }, tool);
    const box = (await surface.boundingBox())!;
    const at = (x: number, y: number): [number, number] => [box.x + box.width * x, box.y + box.height * y];
    await page.mouse.move(...at(0.35, 0.35));
    await page.mouse.down();
    await page.mouse.move(...at(0.55, 0.55), { steps: 8 });
    await page.mouse.up();
    const id = await (await content.waitForFunction(([prev, toolName]) =>
      (globalThis as { excalidrawAPI?: ExcalidrawAPI }).excalidrawAPI!.getSceneElements()
        .find(e => e.type === toolName && !(prev as string[]).includes(e.id))?.id, [before, tool], { timeout: 15000 })).jsonValue() as string;
    assert.ok(id, `Native Excalidraw ${tool} drag must add an element`);
    return id;
  };
  // A property edit through the same API Excalidraw's own collaboration uses.
  const restyle = async (targetWin: Locator, id: string, color: string) => (await editor(targetWin)).evaluate(([targetId, strokeColor]) => {
    const api = (globalThis as { excalidrawAPI?: ExcalidrawAPI }).excalidrawAPI!;
    api.updateScene({
      captureUpdate: 'IMMEDIATELY',
      elements: api.getSceneElementsIncludingDeleted().map(e => e.id !== targetId
        ? e
        : { ...e, strokeColor, version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31), updated: Date.now() }),
    });
  }, [id, color]);
  // The history bar stays hidden until History is chosen; its counter still counts the window's points
  const seen = (page: Page, text: string) => win(page).locator('.local-history output').filter({ hasText: text }).waitFor({ state: 'attached' });
  const hold = () => b.evaluate(() => (window as DesktopFixtureWindow).fixtureGuiHold());
  const queued = () => b.waitForFunction(() => (window as DesktopFixtureWindow).fixtureGuiQueued);
  const release = () => b.evaluate(() => (window as DesktopFixtureWindow).fixtureGuiRelease());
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
  const ellipse = await draw(a,'ellipse');
  await seen(a,'2 / 2');
  await release();
  for (const page of [a,b]) {
    await seen(page,'3 / 3');
    await present(win(page),rectangle);
    await present(win(page),ellipse);
  }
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
  await release();
  await win(b).getByRole('button',{name:'Open recovered copy'}).waitFor({timeout:30000});
  await stroke(win(b),'merge','#e03131');
  await win(b).getByRole('button',{name:'Open recovered copy'}).click();
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await stroke(local(b),'merge','#1971c2');
  await b.reload();
  await seen(b,'5 / 5');
  const shelf = b.locator('#app-copies-group');
  await shelf.evaluate(element => { (element as HTMLDetailsElement).open = true; });
  await shelf.locator('[data-resume]').filter({ hasText: 'recovered edit' }).evaluate(button => (button as HTMLElement).click());
  await expect(b.locator('#desktop')).toHaveClass(/layout-focus/);
  await stroke(local(b), 'merge', '#1971c2');
  await present(win(a), ellipse);

  const merge = shelf.locator('button').filter({ hasText: 'Merge into shared' });
  await merge.evaluate(button => (button as HTMLElement).click());
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit conflicts');
  await expect(b.locator('#local-app-status')).toContainText('both changed strokeColor');
  await stroke(win(a), 'merge', '#e03131');
  await stroke(local(b), 'merge', '#1971c2');
  // Resolve the overlap privately, add a separate shape and merge through
  // the ancestor recorded before the reload.
  await restyle(local(b), 'merge', '#e03131');
  await expect(local(b).locator('.local-history output')).toHaveText('2 / 2');
  const diamond = await draw(b, 'diamond', local(b));
  await expect(local(b).locator('.local-history output')).toHaveText('3 / 3');
  await b.locator(`#window-tabs [data-tab-win-id="${await win(b).getAttribute('data-win-id')}"]`).click();
  await expect(win(b)).toBeVisible();
  await expect(shelf.locator('[data-resume]').filter({ hasText: 'recovered edit' })).toContainText('3 points');
  await merge.evaluate(button => (button as HTMLElement).click());
  await seen(a, '6 / 6');
  await expect(b.locator('#local-app-status')).toContainText('Recovered edit merged', { timeout: 30000 });
  for (const page of [a, b]) {
    await seen(page, '6 / 6');
    await stroke(win(page), 'merge', '#e03131');
    await present(win(page), diamond);
    await present(win(page), ellipse);
  }
}

// DESKTOP_ANON: two visitors without accounts on a write-anonymous page
async function checkAnonymous(browser: Browser, worldState: WorldState, contexts: BrowserContext[], logs: string[]): Promise<void> {
  const open = async (name: string, url: string): Promise<Page> => {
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
    await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 }).catch(async (error: unknown) => {
      // What the status bar shows instead: its markup, the VM scope and the session chip
      console.log('Anonymous status', await tab.evaluate(() => JSON.stringify({
        status: document.getElementById('status')?.outerHTML,
        mode: document.documentElement.dataset.osMode,
        chip: document.getElementById('sb-session')?.textContent?.trim(),
      })));
      throw error;
    });
    await tab.waitForFunction(() => document.documentElement.dataset.osMode === 'shared', null, { timeout: 90_000 });
    return tab;
  };
  const a = await open('anon-a', worldState.publicUrl);
  // A stable, readable name from the device key, such as "Calm Otter 3f", shown in the session popover
  const youAre = /you are ([A-Z][a-z]+ [A-Z][a-z]+ [0-9a-f]{2})$/u;
  await expect(a.locator('#session-pop-sub')).toHaveText(youAre, { timeout: 30_000 });
  const nameA = (await a.locator('#session-pop-sub').textContent())!.match(youAre)![1];
  await a.reload();
  await expect(a.locator('#session-pop-sub')).toHaveText(new RegExp(`you are ${nameA}$`, 'u'), { timeout: 60_000 });
  await expect(a.locator('#status a', { hasText: 'Sign in' })).toBeVisible();

  // 1. The primary scene opens a shared terminal that runs the seeded program
  await (await inWelcome(a, '#launch-demo')).click();
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  await a.locator(shell + ' .cterm-screen', { hasText: 'total = 100  # live in memory' }).waitFor({ state: 'attached', timeout: 90_000 });
  await a.locator(shell + ' .cterm-screen', { hasText: '>>>' }).waitFor({ state: 'attached', timeout: 15_000 });
  const winId = (await a.locator(shell).first().getAttribute('data-win-id'))!;

  // A plain arrival in an occupied room keeps Welcome through sync and
  // reload until this visitor chooses to enter. The invitation below skips it.
  const reader = await open('anon-reader', worldState.publicUrl);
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
    const inviteLink = await a.locator('.invite-dialog input').inputValue();
    assert.equal(new URL(inviteLink).hash, '#/window/' + encodeURIComponent(winId));
    assert.equal(new URL(inviteLink).searchParams.has('demo'), false);
    await a.locator('.invite-dialog .invite-qr svg').waitFor();
    return inviteLink;
  }, () => a.locator('.invite-dialog button[value=close]').click());
  const b = await open('anon-b', link);
  await b.locator(`.wm-window.focused[data-win-id="${winId}"]`).waitFor({ timeout: 60_000 });
  await b.waitForFunction(() => !location.hash.includes('/window/'));
  await expect(b.locator('#welcome')).toBeHidden();
  await b.locator(shell + ' .cterm-screen', { hasText: 'total = 100  # live in memory' }).waitFor({ state: 'attached', timeout: 60_000 });
  await expect(b.locator('#session-pop-sub')).toHaveText(youAre, { timeout: 30_000 });
  const nameB = (await b.locator('#session-pop-sub').textContent())!.match(youAre)![1];
  assert.notEqual(nameA, nameB);

  // 3. Both are in the window's group: each sees the other, and B's command reaches A
  for (const tab of [a, b]) await tab.locator(shell + ' .wm-viewers[data-count="1"]').waitFor({ timeout: 60_000 });
  await typeCommand(b, b.locator(shell + ' .xterm:visible'), 'print("anon-b-" + str(6 * 7))');
  await waitForOutputLine(a.locator(shell + ' .cterm-screen'), 'anon-b-42', { timeout: 45_000 });

  // 4. Links: an app opens shared by default, a closed window says so, a replay plays privately
  await b.goto(new URL('/#/app/life', worldState.publicUrl).href);
  await b.locator('.wm-window.shared[data-app-name="life"] .sim-view').first().waitFor({ timeout: 90_000 });
  await a.locator('.wm-window.shared[data-app-name="life"] .sim-view').first().waitFor({ timeout: 60_000 });
  // Anyone may play here: an anonymous visitor takes a seat and steps the shared board
  const lifeB = '.wm-window.shared[data-app-name="life"] .sim-view';
  // Opening the link sat the visitor down (it opened the window): an open canvas has no seat buttons
  await holdsSeat(b, lifeB);
  await b.locator(lifeB + ' [data-sim="pause"]').click();
  for (const tab of [a, b]) await tab.waitForFunction(at => (document.querySelector(at) as HTMLElement | null)?.dataset.paused === 'true', lifeB, { timeout: 30_000 });
  const generation = (await lifeState(b, lifeB)).generation!;
  await b.locator(lifeB + ' [data-sim="step"]').click();
  for (const tab of [a, b]) await lifeGeneration(tab, lifeB, generation + 1);
  await b.goto(new URL('/#/app/pi', worldState.publicUrl).href);
  await b.locator('.wm-window.shared[data-app-name="pi"]').first().waitFor({ timeout: 90_000 });
  // B's Pi reaches A while A's stage holds windows A uses (its shell, and Life, where a writer plays
  // from the moment the board opens): it waits in A's taskbar, with a notice that lasts seconds
  // (stage-arrivals.mjs), and A looks at it from there
  await showWindow(a, await b.locator('.wm-window.shared[data-app-name="pi"]').first().getAttribute('data-win-id'), 'Pi Agent');
  const replay = await open('anon-replay', new URL('/?demo=replay#fifteen=9.13.11', worldState.publicUrl).href);
  const tour = replay.locator('.wm-window.local[data-local-app="fifteen"]');
  await expect(tour.locator('.local-history output')).toHaveText('4 / 4', { timeout: 60_000 });
  assert.equal(await replay.locator('.wm-window.shared[data-local-app="fifteen"]').count(), 0);
  await replay.waitForFunction(() => !new URLSearchParams(location.search).has('demo') && !location.hash.includes('fifteen='));

  // 5. Closing a shared program window ends its process for everyone (B opened Pi, so B may close it)
  const pi = b.locator('.wm-window.shared[data-app-name="pi"]').first();
  const piPid = (await pi.getAttribute('data-pid'))!;
  const piWin = (await pi.getAttribute('data-win-id'))!;
  assert.ok(piPid, 'the Pi window shows a process');
  const piTopic = await b.evaluate(pid => (window as DesktopFixtureWindow).fixtureProcTopic(pid), piPid);
  assert.ok(piTopic, 'the Pi window names the tree its process lives in');
  await pi.locator('[data-action="close"]').evaluate(button => (button as HTMLElement).click());
  await expect(a.locator('.wm-window.shared[data-app-name="pi"]')).toHaveCount(0, { timeout: 60_000 });
  await launch(b, '#open-procs');
  const procs = b.locator('.wm-window[data-win-kind="procs"] .proc-table');
  await procs.waitFor({ timeout: 30_000 });
  await expect(procs.locator('tbody tr', { hasText: piPid })).toHaveCount(0, { timeout: 60_000 });
  // The process itself ended for everyone, and its record stays in the log with its history for
  // forks (desktop-domain.test.mjs): both tabs read it as killed.
  for (const tab of [b, a]) {
    await expect.poll(() => tab.evaluate(([topic, pid]) => (window as DesktopFixtureWindow).fixtureProcRecord(topic, pid), [piTopic, piPid]), { timeout: 60_000 })
      .toMatchObject({ status: 'killed' });
    assert.ok(((await tab.evaluate(([topic, pid]) => (window as DesktopFixtureWindow).fixtureProcRecord(topic, pid), [piTopic, piPid]))!).steps >= 1, 'the ended process keeps its history');
  }
  // A link to a window that was closed explains itself
  await b.goto(new URL('/#/window/' + encodeURIComponent(piWin), worldState.publicUrl).href);
  await b.getByText('That shared window has been closed').first().waitFor({ timeout: 60_000 });
}

// Type `/model <name>` into a Pi window; its header then names that model
async function piModel(page: Page, win: Locator, name: string): Promise<void> {
  await win.locator('.cterm-screen', { hasText: /pi\s+model:/u }).waitFor({ state: 'attached', timeout: 60_000 });
  await win.locator('.xterm:visible').click();
  await page.keyboard.type('/model ' + name, { delay: 10 });
  await page.keyboard.press('Enter');
  await win.locator('.cterm-screen', { hasText: 'model:' + name }).waitFor({ state: 'attached', timeout: 60_000 });
}

async function checkPi(tabA: Page): Promise<void> {
  await tabA.locator('#open-pi:not([disabled])').waitFor({ state: 'attached', timeout: 15_000 });
  await (await inWelcome(tabA, '[data-quick-exp="pi"]')).click();
  const piWin = tabA.locator('.wm-window.shared[data-app-name="pi"]').first();
  await piWin.waitFor({ timeout: 60_000 });
  await piWin.locator('.llm-bar').waitFor({ timeout: 15_000 });
  await piWin.locator('.cterm-screen', { hasText: /pi\s+model:/i }).waitFor({ state: 'attached', timeout: 45_000 });
  await piWin.locator('.xterm-rows > div:last-child', { hasText: 'pi>' }).waitFor({ timeout: 15000 });
  assert.ok(await piWin.locator('.xt-host').evaluate(host => {
    const box = host.getBoundingClientRect();
    const screen = host.querySelector('.xterm-screen')!.getBoundingClientRect();
    return screen.right <= box.right + 1 && screen.bottom <= box.bottom + 1;
  }), 'Pi screen fits within the split pane');
  // The page has no built-in model: point Pi at an OpenAI-compatible endpoint that this test answers.
  // It asks to write the named file, then summarizes the tool result.
  await tabA.route('http://127.0.0.1:11434/v1/chat/completions', async route => {
    const body = route.request().postDataJSON() as { model: string; messages: { role: string; content: string }[] };
    const last = body.messages.at(-1)!;
    const message = last.role === 'tool'
      ? { role: 'assistant', content: `Done: ${String(last.content).split('\n')[0]}` }
      : {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_write',
          type: 'function',
          function: {
            name: 'write',
            arguments: JSON.stringify({ path: '/mnt/shared/pi-e2e.txt', content: 'Created by pi agent\n' }),
          },
        }],
      };
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: {
        id: 'chatcmpl-e2e',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message }],
      },
    });
  });
  // Pi opens on a one-line status and its terminal; the provider settings sit behind the gear
  await expect(piWin.locator('.llm-settings')).toBeHidden();
  await piWin.getByRole('button', { name: 'Pi model settings' }).click();
  await piWin.getByRole('combobox', { name: 'Pi model provider' }).selectOption('endpoint');
  await expect(piWin.locator('.llm-bar .llm-status')).toContainText('via 127.0.0.1:11434');
  await piWin.locator('.xterm:visible').click();
  await tabA.waitForTimeout(150);
  await tabA.keyboard.type('create /mnt/shared/pi-e2e.txt', { delay: 10 });
  await tabA.keyboard.press('Enter');
  await piWin.locator('.cterm-screen', { hasText: /wrote .* bytes to \/mnt\/shared\/pi-e2e\.txt/i }).waitFor({ state: 'attached', timeout: 45_000 });
  await expect(piWin.locator('.llm-bar .llm-status')).toContainText('ready', { timeout: 30_000 });
}
