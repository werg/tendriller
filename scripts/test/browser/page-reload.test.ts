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
import type { Browser, Page } from '@playwright/test';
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
import type { AgentLine } from '../../first-app-fixture.ts';
import { freePort } from '../../lib/free-port.ts';
import { chronologArchives as resolveChronologArchives } from '../../lib/chronolog-archives.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';

// Reloads with the runtime's Worker prestart (runtime/src/prestart.ts): the packed host under
// Miniflare serves the downloaded first-app notes starter, published browser-first, with the
// injected runtime starting the page Worker from the document. Every reload must adopt that
// Worker and show the page's current state (`history: current`, caught up with the page log),
// with the agent program running beside it, instead of leaving the tab "Offline". A second tab of
// the same profile reloads too, so tabs sharing the profile's Worker keep working across reloads.
// Run (after npm run build:artifacts): node --test scripts/test/browser/page-reload.test.ts

interface ReloadWorld {
  host: Awaited<ReturnType<typeof startPackedHost>>;
  app: string;
  preload: string;
  cli: string;
  pageUrl: string;
  pageId: string;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
const RELOADS = 6;
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function world(directory: string): Promise<ReloadWorld> {
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string) => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[]): Promise<string> =>
    (await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    const source = await fetch(`${host.service}/downloads/tendriller-first-app.tgz`);
    assert.equal(source.status, 200);
    await writeFile(join(directory, 'first-app.tgz'), new Uint8Array(await source.arrayBuffer()));
    await run('tar', ['-xzf', join(directory, 'first-app.tgz'), '-C', app]);
    const pack = async (name: string): Promise<string> => {
      const result = JSON.parse(await run('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', directory, dirname(require.resolve(`${name}/package.json`))])) as Array<{ filename: string }>;
      return join(directory, result[0].filename);
    };
    const chronolog = await chronologArchives();
    await run('npm', [
      'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline',
      archive('sdk'), archive('kit'), archive('tools'), chronolog.pack, chronolog.session,
      await pack('esbuild'), await pack(`@esbuild/${process.platform}-${process.arch}`),
    ]);
    const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
    const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
    const node = async (args: string[]) => JSON.parse(await run(process.execPath, ['--import', preload, ...args])) as Record<string, unknown>;
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'reloads']);
    const page = (await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Reload notes', '--icon', '🔁'])) as { id: string };
    await node([join(app, 'setup.mjs'), 'init', 'notes', '--browser-first']);
    await node([join(app, 'setup.mjs'), 'deploy', 'notes']);
    const record = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, pageUrl: record.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

// This document's session timeline (the tab's and its Worker's entries) and the history the
// page last rendered into its diagnostics, as of now.
const tabState = (page: Page) => page.evaluate(() => {
  const entries = performance.getEntries().filter(entry => entry.name.startsWith('tendril:'))
    .map(found => found as PerformanceMark)
    .map(entry => ({
      name: entry.name.slice('tendril:'.length),
      at: Math.round(entry.startTime),
      ms: Math.round(entry.duration),
      error: (entry.detail as { error?: string } | null)?.error ?? null,
    }));
  const statusEl = document.getElementById('connection-status');
  const status = statusEl?.textContent ?? '';
  const countEl = document.getElementById('count');
  const count = countEl?.textContent ?? '';
  return { entries, status, count };
});

// The page shows a current snapshot (history `current`: caught up with the page log, never "Offline").
const currentWithRound = (): boolean => {
  const countEl = document.getElementById('count');
  return countEl?.dataset?.current === 'true' && /^[0-9a-f]{12}$/.test(countEl?.dataset?.snapshot ?? '');
};

let directory: string | undefined;
let w: ReloadWorld | undefined;
let browser: Browser | undefined;
let agent: ReturnType<typeof startAgentProgram> | undefined;

test.before(async () => {
  directory = ownedTempDir('treload-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'treload-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('every reload adopts the pre-started Worker and resumes sync: history current', { timeout: 900_000 }, async () => {
  if (!browser || !w) throw Error('test setup incomplete');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const errors: string[] = [];
  context.on('weberror', error => errors.push(String(error.error()?.message ?? error.error())));
  const tab = await context.newPage();
  await tab.goto(w.pageUrl);
  await chooseSeparateAccess(tab);
  await tab.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 120_000 });
  await tab.locator('#note').fill('Before the reloads');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'Before the reloads' }).waitFor({ timeout: 60_000 });

  // The browser created the page log; the agent program joins it as its agent account.
  const events: AgentLine[] = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(value => value.page === w?.pageId && value.canAuthor === true, 'agent admitted', 180_000);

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
  }
  await tab.locator('#notes li', { hasText: 'Before the reloads' }).waitFor({ timeout: 30_000 });
  assert.deepEqual(errors, []);
  await context.close();
});
