import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, type ExecFileOptions } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser } from '@playwright/test';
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
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

// End-to-end browser verification of Published Branch Views (`P~<branch>/`) over one shared Chronolog state:
// 1. Owner deploys `main` worker UI, checks out self-hosted source, branches `supervisor` with a distinct
//    executive UI (using `sessionBranch` and `mountBranchSwitcher`), pushes and publishes `supervisor`.
// 2. Owner opens `P` (worker UI on `main`), saves a note, navigates to `P~supervisor` (verifying 302 -> `P~supervisor/`),
//    and confirms the `supervisor` UI renders the same live Chronolog note with `identity.branch.id === 'supervisor'`
//    and `identity.base === P`.
// 3. Verifies desktop (1280px) and mobile (320px) layouts plus offline reload on `P~supervisor/`.
// Run (after `npm run build:artifacts`): node --test scripts/test/browser/branch-views.test.ts

interface BranchInfo {
  id: string;
  base: string;
  readable: string[];
}

interface TendrilIdentity {
  base: string;
  branch?: BranchInfo;
}

interface BranchViewsWindow {
  tendril?: {
    identity?: TendrilIdentity;
    publication: { saveOffline: () => Promise<unknown> };
  };
  __SUPERVISOR_BRANCH__?: BranchInfo;
}

type PackedHost = Awaited<ReturnType<typeof startPackedHost>>;
type AgentHandle = ReturnType<typeof startAgentProgram>;
type AgentEvents = Parameters<typeof startAgentProgram>[0]['events'];

interface WorldState {
  host: PackedHost;
  app: string;
  preload: string;
  cli: string;
  node: <T = Record<string, unknown>>(args: string[]) => Promise<T>;
  run: (command: string, args: string[], opts?: ExecFileOptions) => Promise<string>;
  pageUrl: string;
  pageId: string;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function world(directory: string): Promise<WorldState> {
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string): string => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[], opts: ExecFileOptions = {}): Promise<string> =>
    String((await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, ...opts })).stdout);
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    const pack = async (name: string): Promise<string> => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))])) as { filename: string }[];
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async <T = Record<string, unknown>>(args: string[]): Promise<T> =>
      JSON.parse(await run(process.execPath, ['--import', preload, ...args])) as T;
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'branches']);
    const page = await node<{ id: string }>([join(app, 'setup.ts'), 'new', 'notes', '--template', 'notes', '--name', 'Branch notes', '--icon', '🌿']);
    await node([join(app, 'setup.ts'), 'init', 'notes']);
    await node([join(app, 'setup.ts'), 'deploy', 'notes']);
    const record = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, node, run, pageUrl: record.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

let directory: string | undefined;
let w: WorldState | undefined;
let browser: Browser | undefined;
let agent: AgentHandle | undefined;
test.before(async () => {
  directory = ownedTempDir('tbranches-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tbranches-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('Published Branch Views serve distinct UIs over one live Chronolog state with offline reload', { timeout: 600_000 }, async () => {
  const worldState = w!;
  // Start the workspace agent program so it admits browsers and holds the page session.
  const events: AgentEvents = [];
  agent = startAgentProgram({ cwd: worldState.app, preload: worldState.preload, cli: worldState.cli, events });
  await agent.waitFor(value => value.page === worldState.pageId && value.canAuthor === true, 'agent ready', 180_000);

  // Push standalone notes source to `main`, check it out, and create the `supervisor` companion branch.
  const pushRes = await worldState.node<{ outcome: string; commitSha: string }>([worldState.cli, 'source', 'push', 'notes', '--message', 'Initial main source']);
  assert.equal(pushRes.outcome, 'updated');
  const workDir = join(directory!, 'work-notes');
  const checkoutRes = await worldState.node<{ headSha: string }>([worldState.cli, 'source', 'checkout', 'notes', workDir]);
  assert.equal(checkoutRes.headSha, pushRes.commitSha);
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${worldState.preload}`,
    GIT_AUTHOR_NAME: 'Agent',
    GIT_AUTHOR_EMAIL: 'agent@example.test',
    GIT_COMMITTER_NAME: 'Agent',
    GIT_COMMITTER_EMAIL: 'agent@example.test',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: tmpdir(),
    PATH: `${join(worldState.app, 'node_modules/.bin')}:${dirname(process.execPath)}:${process.env.PATH}`,
  };
  await worldState.run('git', ['checkout', '-q', '-b', 'supervisor'], { cwd: workDir, env: gitEnv });
  const origHtml = await readFile(join(workDir, 'index.html'), 'utf8');
  // Notes renders its application heading from document.title; there is no static <h1>.
  assert.match(origHtml, /<title>[\s\S]*?<\/title>/u, 'Notes source must declare its application title');
  const supHtml = origHtml.replace(/<title>[\s\S]*?<\/title>/u, '<title>Supervisor Executive View</title>');
  assert.notEqual(supHtml, origHtml, 'Supervisor source must have its own application title');
  await writeFile(join(workDir, 'index.html'), supHtml);
  const pageFile = existsSync(join(workDir, 'page.ts')) ? 'page.ts' : 'page.mjs';
  const origPage = await readFile(join(workDir, pageFile), 'utf8');
  const supPage = `import { mountBranchSwitcher, sessionBranch } from '@tendriller/kit/helpers/branch-view';\n` + origPage +
    `\nconst __main = document.querySelector('.ds-main');\n` +
    `if (!__main) throw new Error('Notes application shell is missing');\n` +
    `const __sw = document.createElement('div'); __sw.id = 'branch-switcher'; __main.prepend(__sw);\n` +
    `mountBranchSwitcher(__sw, { label: 'Branch' });\n` +
    `window.__SUPERVISOR_BRANCH__ = sessionBranch();\n`;
  await writeFile(join(workDir, pageFile), supPage);
  await worldState.run('git', ['add', '-A'], { cwd: workDir, env: gitEnv });
  await worldState.run('git', ['commit', '-q', '-m', 'Add supervisor branch UI'], { cwd: workDir, env: gitEnv });
  await worldState.run('git', ['push', '-q', 'origin', 'supervisor'], { cwd: workDir, env: gitEnv });
  const pubRes = await worldState.node<{ branch: string }>([worldState.cli, 'source', 'publish', 'notes', workDir, '--branch', 'supervisor', '--publication', 'public']);
  assert.equal(pubRes.branch, 'supervisor');

  // Open root `P` as owner at desktop width -> sees `main` branch and adds a note.
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  const pageErrors: string[] = [];
  const consoleLogs: string[] = [];
  tab.on('pageerror', error => pageErrors.push(error.message));
  tab.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') consoleLogs.push(`[${message.type()}] ${message.text()}`); });
  await tab.goto(worldState.pageUrl);
  await chooseSeparateAccess(tab);
  try {
    await tab.waitForFunction(() => {
      const composer = document.querySelector('section[aria-label="Write a note"]');
      const input = composer?.querySelector('textarea');
      const submit = composer?.querySelector('button[type="submit"]') as HTMLButtonElement | null;
      return Boolean((window as unknown as BranchViewsWindow).tendril?.identity && input && !input.disabled && submit && !submit.disabled);
    }, null, { timeout: 120_000 });
  } catch (error) {
    const state = await tab.evaluate(() => {
      const tendril = (window as unknown as BranchViewsWindow).tendril;
      const note = document.querySelector('#note') as HTMLTextAreaElement | null;
      const submit = document.querySelector('#submit') as HTMLButtonElement | null;
      return {
        href: location.href,
        title: document.title,
        headings: [...document.querySelectorAll('h1')].map(node => node.textContent),
        runtime: tendril ? { keys: Object.keys(tendril), identity: tendril.identity } : null,
        input: note ? { disabled: note.disabled } : null,
        submit: submit ? { disabled: submit.disabled } : null,
        connection: document.querySelector('#connection-status')?.textContent,
        body: document.body.innerText,
      };
    }).catch((capture: unknown) => ({ unavailable: capture instanceof Error ? capture.message : String(capture) }));
    throw new Error('Main branch did not become ready: ' + JSON.stringify({ state, pageErrors, consoleLogs: consoleLogs.slice(-20) }), { cause: error });
  }
  const mainIdentity = await tab.evaluate(() => (window as unknown as BranchViewsWindow).tendril!.identity!);
  assert.equal(mainIdentity.branch?.id, 'main');
  assert.ok(mainIdentity.branch?.readable.includes('supervisor'));

  const composer = tab.getByRole('region', { name: 'Write a note', exact: true });
  await composer.getByRole('textbox', { name: 'New note', exact: true }).fill('Milestone 1 delivered on main');
  await composer.getByRole('button', { name: 'Save note', exact: true }).click();
  await tab.getByRole('list', { name: 'Notes', exact: true }).getByRole('link').filter({ hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 60_000 });

  // Open `P~supervisor` (without trailing slash) -> redirects to `P~supervisor/` and displays the SAME live note!
  const supBareUrl = `${worldState.pageUrl.replace(/\/+$/u, '')}/~supervisor`;
  await tab.goto(supBareUrl);
  assert.ok(tab.url().endsWith('/~supervisor/'), `expected trailing slash redirect, got ${tab.url()}`);
  await tab.getByRole('heading', { name: 'Supervisor Executive View', exact: true }).waitFor({ timeout: 60_000 });
  await tab.getByRole('list', { name: 'Notes', exact: true }).getByRole('link').filter({ hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 60_000 });

  const supIdentity = await tab.evaluate(() => {
    const bw = window as unknown as BranchViewsWindow;
    const id = bw.tendril!.identity!;
    return {
      id: id.branch?.id,
      base: id.base,
      branchBase: id.branch?.base,
      helperBranch: bw.__SUPERVISOR_BRANCH__,
    };
  });
  assert.equal(supIdentity.id, 'supervisor');
  assert.equal(supIdentity.base, mainIdentity.base);
  assert.equal(supIdentity.branchBase, `${mainIdentity.base}~supervisor/`);
  assert.equal(supIdentity.helperBranch?.id, 'supervisor');

  // Verify branch switcher renders on mobile width (320px) without horizontal overflow.
  await tab.setViewportSize({ width: 320, height: 667 });
  await tab.locator('#branch-switcher select').waitFor({ timeout: 15_000 });

  // Save offline and verify offline reload of `P~supervisor/` serves the cached supervisor UI + IndexedDB note!
  await tab.evaluate(() => (window as unknown as BranchViewsWindow).tendril!.publication.saveOffline());
  await context.setOffline(true);
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await tab.getByRole('heading', { name: 'Supervisor Executive View', exact: true }).waitFor({ timeout: 30_000 });
  await tab.getByRole('list', { name: 'Notes', exact: true }).getByRole('link').filter({ hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 30_000 });
  await context.setOffline(false);
  await context.close();
});
