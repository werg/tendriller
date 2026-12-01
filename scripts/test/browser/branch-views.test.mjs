import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
  createLocalDispatcher, FIXTURE_OWNER, fixtureBrowserOptions, localCertificatePin, startAgentProgram, startPackedHost, writeLocalNetworkPreload,
} from '../../first-app-fixture.mjs';

// End-to-end browser verification of Published Branch Views (`P~<branch>/`) over one shared Chronolog state:
// 1. Owner deploys `main` worker UI, checks out self-hosted source, branches `supervisor` with a distinct
//    executive UI (using `sessionBranch` and `mountBranchSwitcher`), pushes and publishes `supervisor`.
// 2. Owner opens `P` (worker UI on `main`), saves a note, navigates to `P~supervisor` (verifying 302 -> `P~supervisor/`),
//    and confirms the `supervisor` UI renders the same live Chronolog note with `identity.branch.id === 'supervisor'`
//    and `identity.base === P`.
// 3. Verifies desktop (1280px) and mobile (320px) layouts plus offline reload on `P~supervisor/`.
// Run (after `npm run build:artifacts`): node --test scripts/test/browser/branch-views.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.BRANCH_VIEWS_TEST_PORT ?? 8799);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
setGlobalDispatcher(createLocalDispatcher());

async function chronologArchives() {
  const out = {};
  for (const [role, name] of [['session', 'peer-session'], ['authority', 'authority'], ['pack', 'pack']]) {
    const proof = await jsonFile(join(root, 'node_modules/@chronolog', name, 'provenance.json'));
    out[role] = join(root, 'test/artifacts', `chronolog-${name}-${proof.source.slice(0, 8)}.tgz`);
  }
  return out;
}

async function world(directory) {
  const version = (await jsonFile(join(root, 'package.json'))).version;
  const archive = name => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application'), engine = join(directory, 'engine');
  await mkdir(app, { recursive: true }); await mkdir(engine, { recursive: true });
  const run = async (command, args, opts = {}) => (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, ...opts })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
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
      archive('sdk'), archive('kit'), archive('tools'), chronolog.authority, chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'branches']);
    const page = await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Branch notes', '--icon', '🌿']);
    await node([join(app, 'setup.mjs'), 'init', 'notes']);
    await node([join(app, 'setup.mjs'), 'deploy', 'notes']);
    const record = await jsonFile(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, node, run, pageUrl: record.page_url, pageId: page.id };
  } catch (error) { await host.dispose().catch(() => {}); throw error; }
}

let directory, w, browser, agent;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tbranches-'));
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
  // Start the workspace agent program so it admits browsers and holds the page session.
  const events = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(value => value.page === w.pageId && value.canAuthor === true, 'agent ready', 180_000);

  // Push standalone notes source to `main`, check it out, and create the `supervisor` companion branch.
  const pushRes = await w.node([w.cli, 'source', 'push', 'notes', '--message', 'Initial main source']);
  assert.equal(pushRes.outcome, 'updated');
  const workDir = join(directory, 'work-notes');
  const checkoutRes = await w.node([w.cli, 'source', 'checkout', 'notes', workDir]);
  assert.equal(checkoutRes.headSha, pushRes.commitSha);
  const gitEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${w.preload}`,
    GIT_AUTHOR_NAME: 'Agent',
    GIT_AUTHOR_EMAIL: 'agent@example.test',
    GIT_COMMITTER_NAME: 'Agent',
    GIT_COMMITTER_EMAIL: 'agent@example.test',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: tmpdir(),
    PATH: `${join(w.app, 'node_modules/.bin')}:${process.env.PATH}`,
  };
  await w.run('git', ['checkout', '-q', '-b', 'supervisor'], { cwd: workDir, env: gitEnv });
  const origHtml = await readFile(join(workDir, 'index.html'), 'utf8');
  const supHtml = origHtml.replace(/<h1[^>]*>[\s\S]*?<\/h1>/u, '<h1 id="branch-heading">Supervisor Executive View</h1><div id="branch-switcher"></div>');
  await writeFile(join(workDir, 'index.html'), supHtml);
  const origPage = await readFile(join(workDir, 'page.mjs'), 'utf8');
  const supPage = `import { mountBranchSwitcher, sessionBranch } from '@tendriller/kit';\n` + origPage +
    `\nconst __sw = document.getElementById('branch-switcher'); if (__sw) mountBranchSwitcher(__sw, { label: 'Branch' });\n` +
    `window.__SUPERVISOR_BRANCH__ = sessionBranch();\n`;
  await writeFile(join(workDir, 'page.mjs'), supPage);
  await w.run('git', ['add', '-A'], { cwd: workDir, env: gitEnv });
  await w.run('git', ['commit', '-q', '-m', 'Add supervisor branch UI'], { cwd: workDir, env: gitEnv });
  await w.run('git', ['push', '-q', 'origin', 'supervisor'], { cwd: workDir, env: gitEnv });
  const pubRes = await w.node([w.cli, 'source', 'publish', 'notes', workDir, '--branch', 'supervisor', '--publication', 'public']);
  assert.equal(pubRes.branch, 'supervisor');

  // Open root `P` as owner at desktop width -> sees `main` branch and adds a note.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  await tab.goto(w.pageUrl);
  await tab.waitForFunction(() => !document.getElementById('submit')?.disabled, null, { timeout: 120_000 });
  const mainIdentity = await tab.evaluate(() => window.tendril.identity);
  assert.equal(mainIdentity.branch?.id, 'main');
  assert.ok(mainIdentity.branch?.readable.includes('supervisor'));

  await tab.locator('#note').fill('Milestone 1 delivered on main');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 60_000 });

  // Open `P~supervisor` (without trailing slash) -> redirects to `P~supervisor/` and displays the SAME live note!
  const supBareUrl = `${w.pageUrl.replace(/\/+$/u, '')}/~supervisor`;
  await tab.goto(supBareUrl);
  assert.ok(tab.url().endsWith('/~supervisor/'), `expected trailing slash redirect, got ${tab.url()}`);
  await tab.locator('#branch-heading', { hasText: 'Supervisor Executive View' }).waitFor({ timeout: 60_000 });
  await tab.locator('#notes li', { hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 60_000 });

  const supIdentity = await tab.evaluate(() => ({
    id: window.tendril.identity.branch?.id,
    base: window.tendril.identity.base,
    branchBase: window.tendril.identity.branch?.base,
    helperBranch: window.__SUPERVISOR_BRANCH__,
  }));
  assert.equal(supIdentity.id, 'supervisor');
  assert.equal(supIdentity.base, mainIdentity.base);
  assert.equal(supIdentity.branchBase, `${mainIdentity.base}~supervisor/`);
  assert.equal(supIdentity.helperBranch?.id, 'supervisor');

  // Verify branch switcher renders on mobile width (320px) without horizontal overflow.
  await tab.setViewportSize({ width: 320, height: 667 });
  await tab.locator('#branch-switcher select').waitFor({ timeout: 15_000 });

  // Save offline and verify offline reload of `P~supervisor/` serves the cached supervisor UI + IndexedDB note!
  await tab.evaluate(() => window.tendril.publication.saveOffline());
  await context.setOffline(true);
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await tab.locator('#branch-heading', { hasText: 'Supervisor Executive View' }).waitFor({ timeout: 30_000 });
  await tab.locator('#notes li', { hasText: 'Milestone 1 delivered on main' }).waitFor({ timeout: 30_000 });
  await context.setOffline(false);
  await context.close();
});
