// The first-app notes starter on the page log service, in Chromium: the owner opens the page,
// saves a note, reloads and still sees it; a phone-width viewport shows the same notebook; a
// second device joins, converges, and exchanges live signals over the page's signal socket; the
// agent program (`tendril agent run`) joins as its agent account, gets the page key, and a note it
// writes through the attached CLI reaches the owner's tab.
// Run (after npm run build:artifacts): node --test scripts/test/browser/notes-log-smoke.test.ts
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

interface SmokeWorld {
  host: Awaited<ReturnType<typeof startPackedHost>>;
  app: string;
  preload: string;
  cli: string;
  node: (args: string[]) => Promise<Record<string, unknown>>;
  pageUrl: string;
  pageId: string;
}

interface SmokeWindow {
  __smokeSignals?: Array<{ hello?: string }>;
  tendril: {
    signals: {
      subscribe: (opts: { topics: string[] }) => AsyncIterable<{ payload: { hello?: string } }>;
      send: (topic: string, payload: unknown) => Promise<void>;
    };
  };
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
// The workspace is the temporary application's, never a TENDRIL_WORKSPACE the developer's shell (or a
// session hook) exports: every CLI and agent program below inherits this process's environment.
delete process.env.TENDRIL_WORKSPACE;
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function world(directory: string): Promise<SmokeWorld> {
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
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'notes-smoke']);
    const page = (await node([join(app, 'setup.ts'), 'new', 'notes', '--template', 'notes', '--name', 'Smoke notes', '--icon', '📝'])) as { id: string };
    await node([join(app, 'setup.ts'), 'init', 'notes', '--browser-first']);
    await node([join(app, 'setup.ts'), 'deploy', 'notes']);
    const record = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, node, pageUrl: record.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

let directory: string | undefined;
let w: SmokeWorld | undefined;
let browser: Browser | undefined;
let agent: ReturnType<typeof startAgentProgram> | undefined;

test.before(async () => {
  directory = ownedTempDir('tnotes-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tnotes-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

const state = (tab: Page) => tab.evaluate(() => ({
  status: document.getElementById('connection-status')?.textContent ?? '',
  ready: document.getElementById('connection-status')?.dataset.ready ?? '',
  count: document.getElementById('count')?.textContent ?? '',
  notes: [...document.querySelectorAll('#notes li')].map(li => (li.textContent ?? '').trim().slice(0, 60)),
  timeline: performance.getEntries().filter(e => e.name.startsWith('tendril:'))
    .map(entry => entry as PerformanceMark)
    .map(e => `${e.name.slice(8)}${(e.detail as { error?: string } | null)?.error ? ' ! ' + (e.detail as { error: string }).error : ''}`)
    .slice(-25),
}));

test('the notes starter runs on the page log: save, reload, phone width', { timeout: 600_000 }, async () => {
  if (!browser || !w) throw Error('test setup incomplete');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const logs: string[] = [];
  context.on('weberror', error => logs.push(`weberror: ${error.error()?.stack ?? error.error()}`));
  context.on('console', message => { if (['error', 'warning'].includes(message.type())) logs.push(`${message.type()}: ${message.text()}`); });
  context.on('requestfailed', request => logs.push(`requestfailed: ${request.url()} ${request.failure()?.errorText}`));
  context.on('response', response => { if (response.status() >= 400) logs.push(`http ${response.status()}: ${response.url()}`); });
  const signalTraffic = { polls: 0, logCalls: 0 };
  context.on('request', request => {
    if (request.url().includes('/_tendril/log/')) signalTraffic.logCalls += 1;
    // Signals travel over the page's signal socket only: no relay or read request, ever
    if (/\/_tendril\/log\/relaySignalFrame$/u.test(new URL(request.url()).pathname)) signalTraffic.polls += 1;
  });
  const tab = await context.newPage();
  try {
    await tab.goto(w.pageUrl);
    await chooseSeparateAccess(tab);
    await tab.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 120_000 });
    await tab.locator('#note').fill('Saved on the log');
    await tab.locator('#submit').click();
    await tab.locator('#notes li', { hasText: 'Saved on the log' }).waitFor({ timeout: 60_000 });
    await tab.reload();
    await tab.locator('#notes li', { hasText: 'Saved on the log' }).waitFor({ timeout: 60_000 });
    // The owner's device stated the app's commands and queries for hosted MCP
    const stated = (await tab.evaluate(() =>
      fetch(new URL('_tendril/log/definition', location.href), { credentials: 'same-origin' }).then(r => r.json()))) as {
      definition?: { commands?: Record<string, unknown> };
    };
    assert.ok(Object.keys(stated.definition?.commands ?? {}).length > 0, JSON.stringify(stated));
    await tab.setViewportSize({ width: 390, height: 844 });
    await tab.locator('#notes li', { hasText: 'Saved on the log' }).waitFor({ timeout: 30_000 });

    // A second device of the same account joins with the host's sign-in attestation, gets the
    // page key from the first device, reads its note, and its own write reaches the first device
    const other = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await other.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    other.on('weberror', error => logs.push(`other weberror: ${error.error()?.stack ?? error.error()}`));
    const second = await other.newPage();
    try {
      await second.goto(w.pageUrl);
      await chooseSeparateAccess(second);
      await second.locator('#notes li', { hasText: 'Saved on the log' }).waitFor({ timeout: 90_000 });
      await second.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 60_000 });
      await second.locator('#note').fill('From the second device');
      await second.locator('#submit').click();
      await tab.locator('#notes li', { hasText: 'From the second device' }).waitFor({ timeout: 90_000 });

      // A device that has nothing yet draws the notes from the picture the owner's device published
      // beside a checkpoint (after 15 s of quiet), before its own log is open
      await new Promise<void>(resolve => setTimeout(resolve, 25_000));
      const fresh = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      try {
        await fresh.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
        // On 0 ms localhost the live log can open before the cold IndexedDB picture check settles;
        // delay post-boot log reads briefly so the published picture from `boot` draws first as on a real line.
        await fresh.route(/\/_tendril\/log\/(?:getContent|pullAfter)(?:\?|$)/u, async route => {
          await new Promise<void>(resolve => setTimeout(resolve, 250));
          await route.continue();
        });
        const third = await fresh.newPage();
        await third.goto(w.pageUrl);
        await chooseSeparateAccess(third);
        await third.locator('#notes li', { hasText: 'Saved on the log' }).waitFor({ timeout: 90_000 });
        const drawn = await third.evaluate(() => performance.getEntriesByName('tendril:picture:drawn').map(entry => (entry as PerformanceMark).detail as { by: string }));
        assert.equal(drawn[0]?.by, 'page', JSON.stringify(await state(third)));
      } finally {
        await fresh.close();
      }

      // Live signals between the two devices, relayed (sealed) by the page's log service
      await tab.evaluate(() => {
        const win = window as unknown as SmokeWindow;
        win.__smokeSignals = [];
        void (async () => {
          for await (const s of win.tendril.signals.subscribe({ topics: ['smoke'] })) win.__smokeSignals?.push(s.payload);
        })();
      });
      await new Promise<void>(resolve => setTimeout(resolve, 1_500));
      await second.evaluate(() => (window as unknown as SmokeWindow).tendril.signals.send('smoke', { hello: 'from the second device' }));
      await tab.waitForFunction(() => (window as unknown as SmokeWindow).__smokeSignals?.some(p => p?.hello === 'from the second device'), null, { timeout: 30_000 });
      // Pushed over the page's hibernating signal socket: the first device never read by plain request
      assert.ok(signalTraffic.logCalls > 0, "the Worker's log calls are visible here");
      assert.equal(signalTraffic.polls, 0);
    } catch (error) {
      console.error('second device:', JSON.stringify(await state(second).catch(e => String(e)), null, 1));
      throw error;
    }
  } catch (error) {
    console.error(JSON.stringify(await state(tab).catch(e => String(e)), null, 1));
    console.error(logs.slice(-60).join('\n'));
    throw error;
  }
});

test('the agent program joins the page log as its agent account and its note reaches the owner', { timeout: 600_000 }, async () => {
  if (!browser || !w) throw Error('test setup incomplete');
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  const events: AgentLine[] = [];
  try {
    await tab.goto(w.pageUrl);
    await chooseSeparateAccess(tab);
    await tab.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 120_000 });
    agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
    // Joined attested as its agent account; the owner's device delivers it the page key
    await agent.waitFor(value => value.page === w?.pageId && value.canAuthor === true, 'agent keyed', 180_000);
    const written = (await w.node([
      w.cli, 'data', 'run', 'putNote', JSON.stringify({ noteId: 'agent-1', text: 'From the agent program' }),
      '--page', 'notes', '--operation-id', 'agent-note-1',
    ])) as { materialized?: { outcome?: string } };
    assert.equal(written.materialized?.outcome, 'accepted', JSON.stringify(written));
    await tab.locator('#notes li', { hasText: 'From the agent program' }).waitFor({ timeout: 90_000 });
    // Deploying again, now that the page has a log: the release is a fact on the log, published
    // through the running agent program, and the host serves it
    const deployed = (await w.node([join(w.app, 'setup.ts'), 'deploy', 'notes'])) as { treeRoot?: string; bootstrap?: unknown };
    assert.match(deployed.treeRoot ?? '', /^(?:cas|tree):sha256-[0-9a-f]{64}$/u, JSON.stringify(deployed));
    assert.equal(deployed.bootstrap, undefined, 'published on the log, not as a bootstrap release');
    // The page may already be reloading into the new release itself (runtime/src/updates.ts)
    await tab.reload().catch(error => {
      if (!/ERR_ABORTED|frame was detached|Not attached to an active page/u.test(String(error instanceof Error ? error.message : error))) throw error;
    });
    await tab.waitForLoadState('load');
    await tab.locator('#notes li', { hasText: 'From the agent program' }).waitFor({ timeout: 90_000 });
  } catch (error) {
    console.error(JSON.stringify(await state(tab).catch(e => String(e)), null, 1));
    console.error(events.slice(-40).map(e => JSON.stringify(e)).join('\n'));
    console.error(agent?.stderr?.());
    throw error;
  } finally {
    await context.close();
  }
});
