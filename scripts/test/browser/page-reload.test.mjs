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
  chooseSeparateAccess, createLocalDispatcher, FIXTURE_OWNER, fixtureBrowserOptions, localCertificatePin, startAgentProgram, startPackedHost, writeLocalNetworkPreload,
} from '../../first-app-fixture.mjs';

// Reloads with the runtime's Worker prestart (runtime/src/prestart.ts): the packed host under
// Miniflare serves the downloaded first-app notes starter, published browser-first, with the
// injected runtime starting the page Worker from the document. Every reload must adopt that
// Worker and reach a converged host round (`history: current`), with a tab of the profile
// connected to the agent program as a peer, instead of leaving participation paused and the tab
// "Offline" (chaos membership seed 31 on 51eba63b: beside a sibling tab, the reloaded tab is a
// network follower and its aborted first round read as an unreachable host). A second tab of the
// same profile reloads too, so a reload also hands the network role between sibling tabs.
// Run (after npm run build:artifacts): node --test scripts/test/browser/page-reload.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = Number(process.env.RELOAD_TEST_PORT ?? 8798);
const RELOADS = 6;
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
  const run = async (command, args) => (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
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
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', archive('sdk'), archive('kit'), archive('tools'), chronolog.authority, chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`)]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async args => JSON.parse(await run(process.execPath, ['--import', preload, ...args]));
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'reloads']);
    const page = await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Reload notes', '--icon', '🔁']);
    await node([join(app, 'setup.mjs'), 'init', 'notes', '--browser-first']);
    await node([join(app, 'setup.mjs'), 'deploy', 'notes']);
    const record = await jsonFile(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, pageUrl: record.page_url, pageId: page.id };
  } catch (error) { await host.dispose().catch(() => {}); throw error; }
}

// This document's session timeline (the tab's and its Worker's entries) and the history the
// page last rendered into its diagnostics, as of now.
const tabState = page => page.evaluate(() => {
  const entries = performance.getEntries().filter(entry => entry.name.startsWith('tendril:'))
    .map(entry => ({ name: entry.name.slice('tendril:'.length), at: Math.round(entry.startTime), ms: Math.round(entry.duration), error: entry.detail?.error ?? null }));
  const statusEl = document.getElementById('connection-status');
  const status = statusEl?.textContent ?? '';
  const peers = Number(statusEl?.dataset?.peers ?? 0);
  const countEl = document.getElementById('count');
  const count = countEl?.textContent ?? '';
  return { entries, status, peers, count };
});

// The page shows a current snapshot (history `current`, never "Offline") and the timeline shows a
// host round that completed in this document (the network leader's, or a follower's own).
const currentWithRound = () => {
  const rounds = performance.getEntries().filter(entry => /^tendril:(participation|history):host-sync$/.test(entry.name) && !entry.detail?.error);
  const countEl = document.getElementById('count');
  return rounds.length > 0 && countEl?.dataset?.current === 'true' && /^[0-9a-f]{12}$/.test(countEl?.dataset?.snapshot ?? '');
};

let directory, w, browser, agent;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'treload-'));
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });
test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'treload-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('every reload adopts the pre-started Worker and resumes sync: history current, peers connected', { timeout: 900_000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const errors = [];
  context.on('weberror', error => errors.push(String(error.error()?.message ?? error.error())));
  const tab = await context.newPage();
  await tab.goto(w.pageUrl);
  await chooseSeparateAccess(tab);
  await tab.waitForFunction(() => document.getElementById('submit')?.disabled === false, null, { timeout: 120_000 });
  await tab.locator('#note').fill('Before the reloads');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'Before the reloads' }).waitFor({ timeout: 60_000 });

  // The browser created the page data; the agent program joins as a peer.
  const events = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(value => value.page === w.pageId && value.canAuthor === true, 'agent admitted', 180_000);

  // Alone, then beside a sibling tab of the same profile: the reloaded tab is then the network
  // follower or the leader, and either way reaches `current` (a follower by its own host round).
  const tabs = [tab];
  for (let n = 0; n < RELOADS; n++) {
    if (n === RELOADS / 2) {
      const sibling = await context.newPage();
      await sibling.goto(w.pageUrl);
      await sibling.waitForFunction(currentWithRound, null, { timeout: 60_000 });
      tabs.push(sibling);
    }
    const page = tabs[n % tabs.length];
    await page.reload();
    const settled = await page.waitForFunction(currentWithRound, null, { timeout: 60_000 }).then(() => true, () => false);
    const state = await tabState(page);
    assert.ok(settled, `reload ${n + 1}: history current after a host round\n${state.count}\n${state.status}\n${state.entries.map(entry => `${entry.at} ${entry.name}${entry.ms ? ` ${entry.ms}ms` : ''}${entry.error ? ` ${entry.error}` : ''}`).join('\n')}`);
    assert.equal(state.entries.filter(entry => entry.name === 'runtime:worker-adopted').length, 1, `reload ${n + 1}: the page adopted the pre-started Worker`);
    const peered = async () => (await Promise.all(tabs.map(tabState))).some(item => item.peers > 0);
    const deadline = Date.now() + 30_000;
    while (!await peered() && Date.now() < deadline) await page.waitForTimeout(500);
    assert.ok(await peered(), `reload ${n + 1}: a tab of the profile is connected to the agent program`);
  }
  assert.deepEqual(errors, []);
  await context.close();
});
