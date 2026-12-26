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
import type { Browser } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import {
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

// End-to-end browser verification of two-layer encrypted private publications on the page log:
// 1. Initializes a private `notes` page (its app domain is encrypted under the page's key group).
// 2. Publishes `main` as a two-layer encrypted release (`tendril page publish notes`):
//    the public release holds only the generic boot shell, generic Worker (zero domain.mjs/SQL) and
//    preloaded shared runtime chunks; the bespoke HTML/JS/CSS are the default group's private content,
//    named by a release in the group's encrypted releases topic (`@tendriller/core/private-publication`).
// 3. Verifies raw HTTP responses from the host (`index.html`, `worker.mjs`, `configuration.json`,
//    `_tendril/log/page`) contain ZERO app headings, ZERO SQL table definitions and ZERO confidential
//    branch names.
// 4. Opens the page in real Chromium as the owner: the generic shell unlocks, decrypts inside the Worker,
//    hydrates the encrypted `Shared notes` UI with zero rewrite of `notes/page.mjs`, saves a live note,
//    switches to an encrypted confidential branch (`#~secret-ops`) over the SAME live note, and
//    verifies offline and reload persistence.

interface PrivatePubWorld {
  host: Awaited<ReturnType<typeof startPackedHost>>;
  app: string;
  preload: string;
  cli: string;
  node: (args: string[]) => Promise<Record<string, unknown>>;
  run: (command: string, args: string[], opts?: Record<string, unknown>) => Promise<string>;
  pageUrl: string;
  pageId: string;
}

interface PrivatePubWindow {
  __TENDRIL_PRIVATE__?: {
    branch?: string;
    group?: string;
    treeRoot?: string;
    available?: Array<{ branch: string }>;
  };
  tendril: {
    publication: {
      saveOffline: () => Promise<unknown>;
    };
  };
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

// The pinned Chronolog archives (scripts/lib/chronolog-archives.ts)
const chronologArchives = async () => resolveChronologArchives(root);

async function world(directory: string): Promise<PrivatePubWorld> {
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const archive = (name: string) => join(root, 'dist', `tendriller-${name}-${version}.tgz`);
  const app = join(directory, 'application');
  const engine = join(directory, 'engine');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  const run = async (command: string, args: string[], opts: Record<string, unknown> = {}): Promise<string> =>
    String((await execute(command, args, { cwd: app, timeout: 300_000, maxBuffer: 64 * 1024 * 1024, ...opts })).stdout);
  await run('tar', ['-xzf', archive('engine'), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  try {
    // This fixture qualifies page boot after the owner has selected its access
    // model; the first-run choice itself has separate browser coverage.
    const choice = await fetch(host.service + '/dashboard/access', {
      method: 'POST',
      redirect: 'manual',
      headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}`, Origin: host.service, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ choice: 'separate', next: '/dashboard/pages' }),
    });
    assert.ok([302, 303].includes(choice.status), 'fixture owner chose separate page access');
    await choice.body?.cancel();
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
    await node([cli, 'workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'privpub']);
    const page = (await node([join(app, 'setup.mjs'), 'new', 'notes', '--template', 'notes', '--name', 'Secret Notes', '--icon', '🔐'])) as { id: string };
    await node([join(app, 'setup.mjs'), 'init', 'notes']);
    const record = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', page.id, 'page.json'));
    return { host, app, preload, cli, node, run, pageUrl: record.page_url, pageId: page.id };
  } catch (error) {
    await host.dispose().catch(() => {});
    throw error;
  }
}

let directory: string | undefined;
let w: PrivatePubWorld | undefined;
let browser: Browser | undefined;
let agent: ReturnType<typeof startAgentProgram> | undefined;

test.before(async () => {
  directory = ownedTempDir('tprivpub-');
  w = await world(directory);
  browser = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
}, { timeout: 600_000 });

test.after(async () => {
  await agent?.stop().catch(() => {});
  await browser?.close().catch(() => {});
  await w?.host.dispose().catch(() => {});
  if (directory?.startsWith(join(tmpdir(), 'tprivpub-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

test('A private page keeps its app HTML/JS/reducers blind to the host and runs in Chromium', { timeout: 600_000 }, async () => {
  if (!browser || !w || !directory) throw Error('test setup incomplete');
  const events: AgentLine[] = [];
  agent = startAgentProgram({ cwd: w.app, preload: w.preload, cli: w.cli, events });
  await agent.waitFor(value => value.page === w?.pageId && value.canAuthor === true, 'agent ready', 180_000);

  // Publish `main` as a two-layer encrypted release via `tendril page publish`.
  const mainPub = (await w.node([w.cli, 'page', 'publish', 'notes'])) as { encrypted: boolean; branch: string; group: string };
  assert.equal(mainPub.encrypted, true);
  assert.equal(mainPub.branch, 'main');
  assert.equal(mainPub.group, 'default');

  // Push source (auto-seeded on first publish, so `unchanged` or `updated` are both valid) and publish
  // a confidential encrypted branch `secret-ops` (never named in public data).
  const pushRes = (await w.node([w.cli, 'source', 'push', 'notes', '--message', 'Initial notes'])) as { outcome: string };
  assert.ok(['updated', 'unchanged'].includes(pushRes.outcome), `unexpected push outcome: ${pushRes.outcome}`);
  const workDir = join(directory, 'work-notes');
  await w.node([w.cli, 'source', 'checkout', 'notes', workDir]);
  const gitEnv = {
    ...process.env,
    NODE_OPTIONS: `--import ${w.preload}`,
    GIT_AUTHOR_NAME: 'Agent',
    GIT_AUTHOR_EMAIL: 'agent@example.test',
    GIT_COMMITTER_NAME: 'Agent',
    GIT_COMMITTER_EMAIL: 'agent@example.test',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'),
    PATH: `${join(w.app, 'node_modules/.bin')}:${dirname(process.execPath)}:${process.env.PATH}`,
  };
  await w.run('git', ['checkout', '-q', '-b', 'secret-ops'], { cwd: workDir, env: gitEnv });
  const origHtml = await readFile(join(workDir, 'index.html'), 'utf8');
  const branchHtml = origHtml.replace('<title>Shared notes</title>', '<title>Confidential Ops Deck</title>');
  assert.notEqual(branchHtml, origHtml, 'the branch fixture must actually change the current template');
  await writeFile(join(workDir, 'index.html'), branchHtml);
  await w.run('git', ['add', '-A'], { cwd: workDir, env: gitEnv });
  await w.run('git', ['commit', '-q', '-m', 'Add secret-ops confidential branch'], { cwd: workDir, env: gitEnv });
  await w.run('git', ['push', '-q', 'origin', 'secret-ops'], { cwd: workDir, env: gitEnv });
  const branchPub = (await w.node([w.cli, 'source', 'publish', 'notes', workDir, '--branch', 'secret-ops', '--publication', 'encrypted'])) as {
    encrypted: boolean;
    branch: string;
    treeRoot?: string;
  };
  assert.equal(branchPub.encrypted, true);
  assert.equal(branchPub.branch, 'secret-ops');

  // Open in real Chromium as the owner: capture raw host HTTP responses AND watch the generic shell
  // decrypt inside the Worker and mount the full `Shared notes` UI!
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  const tab = await context.newPage();
  const pageErrors: string[] = [];
  const consoleLogs: string[] = [];
  const navigations: string[] = [];
  tab.on('framenavigated', frame => { if (frame === tab.mainFrame()) navigations.push(frame.url()); });
  const confidentialHeading = async (phase: string) => {
    try {
      await tab.getByRole('heading', { name: 'Confidential Ops Deck', exact: true }).waitFor({ timeout: 60_000 });
    } catch (error) {
      const state = await tab.evaluate(() => {
        const priv = (window as unknown as PrivatePubWindow).__TENDRIL_PRIVATE__;
        return {
          href: location.href,
          hash: location.hash,
          title: document.title,
          headings: [...document.querySelectorAll('h1')].map(node => node.textContent),
          private: { branch: priv?.branch, treeRoot: priv?.treeRoot, available: priv?.available },
          body: document.body.innerText,
        };
      }).catch(err => ({ unavailable: err instanceof Error ? err.message : String(err) }));
      throw new Error(
        'Confidential branch did not become ready: '
          + JSON.stringify({ phase, expectedTreeRoot: branchPub.treeRoot, state, navigations: navigations.slice(-10), pageErrors, consoleLogs }),
        { cause: error },
      );
    }
  };
  tab.on('pageerror', err => pageErrors.push(err.message));
  tab.on('console', msg => { if (msg.type() === 'error' || msg.type() === 'warning') consoleLogs.push(`[${msg.type()}] ${msg.text()}`); });

  const docResponse = await tab.goto(w.pageUrl);
  assert.equal(docResponse?.status(), 200);
  const rawHtml = await docResponse.text();
  assert.ok(rawHtml.includes('shell.mjs'), 'public HTML should load generic shell.mjs');
  assert.equal(rawHtml.includes('Shared notes'), false, 'public HTML must not contain bespoke app heading');
  assert.equal(rawHtml.includes('Confidential Ops Deck'), false, 'public HTML must not contain confidential branch heading');
  assert.equal(rawHtml.includes('secret-ops'), false, 'public HTML must not reveal confidential branch name');

  const baseMatch = /<base href="([^"]+)">/u.exec(rawHtml);
  assert.ok(baseMatch, 'expected injected <base href>');
  const pubBase = new URL(baseMatch[1], tab.url()).href;
  const hostInspect = await tab.evaluate(async base => {
    const [wResp, cResp, sResp] = await Promise.all([
      fetch(new URL('worker.mjs', base), { credentials: 'same-origin' }),
      fetch(new URL('configuration.json', base), { credentials: 'same-origin' }),
      fetch(new URL('shell.mjs', base), { credentials: 'same-origin' }),
    ]);
    return {
      workerStatus: wResp.status,
      workerText: await wResp.text(),
      cfgStatus: cResp.status,
      cfg: (await cResp.json()) as { privateApp?: boolean; params?: unknown },
      shellStatus: sResp.status,
      shellText: await sResp.text(),
    };
  }, pubBase);
  assert.equal(hostInspect.workerStatus, 200);
  assert.equal(hostInspect.workerText.includes('CREATE TABLE IF NOT EXISTS notes'), false, 'public worker.mjs must not contain app SQL schema');
  assert.equal(hostInspect.workerText.includes('putNote'), false, 'public worker.mjs must not contain app command names');
  assert.equal(hostInspect.shellStatus, 200);
  assert.equal(hostInspect.shellText.includes('Shared notes'), false, 'public shell.mjs must not leak app UI');
  assert.equal(hostInspect.cfgStatus, 200);
  assert.equal(hostInspect.cfg.privateApp, true);
  assert.equal(hostInspect.cfg.params, undefined);
  // What the host says about the page log names no private path, branch or heading.
  const logText = await tab.evaluate(async base => {
    const resp = await fetch(new URL('_tendril/log/page', base), { credentials: 'same-origin', cache: 'no-store' });
    return { status: resp.status, text: await resp.text() };
  }, w.pageUrl.endsWith('/') ? w.pageUrl : w.pageUrl + '/');
  assert.equal(logText.status, 200);
  assert.match((JSON.parse(logText.text) as { logId: string }).logId, /^[0-9a-f]+$/u, 'the private page has its log');
  for (const leak of ['secret-ops', 'app.html', 'tendriller-build.json', 'tendril-release.json', 'Confidential Ops Deck', 'Shared notes']) {
    assert.equal(logText.text.includes(leak), false, `the page log summary leaks ${leak}`);
  }

  try {
    await tab.locator('h1', { hasText: 'Shared notes' }).waitFor({ timeout: 90_000 });
  } catch (err) {
    const bodyText = await tab.evaluate(() => document.body.innerText).catch(() => '');
    throw new Error(`Timed out waiting for decrypted Shared notes UI. body=${JSON.stringify(bodyText)} pageErrors=${JSON.stringify(pageErrors)} console=${JSON.stringify(consoleLogs)}`, { cause: err });
  }
  await tab.waitForFunction(() => Boolean(document.getElementById('submit') && !(document.getElementById('submit') as HTMLButtonElement).disabled), null, { timeout: 120_000 });

  // Author a note through the encrypted app domain.
  await tab.locator('#note').fill('Zero-leak encrypted note #1');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'Zero-leak encrypted note #1' }).waitFor({ timeout: 60_000 });

  // Switch to the confidential encrypted branch `#~secret-ops` (fragment never hits the server!).
  await tab.goto(`${w.pageUrl}#~secret-ops`);
  await confidentialHeading('same-document branch selection');
  await tab.locator('#notes li', { hasText: 'Zero-leak encrypted note #1' }).waitFor({ timeout: 60_000 });

  const privMeta = await tab.evaluate(() => {
    const priv = (window as unknown as PrivatePubWindow).__TENDRIL_PRIVATE__;
    return {
      branch: priv?.branch,
      group: priv?.group,
      available: priv?.available?.map(b => b.branch).sort(),
    };
  });
  assert.equal(privMeta.branch, 'secret-ops');
  assert.equal(privMeta.group, 'default');
  assert.deepEqual(privMeta.available, ['main', 'secret-ops']);

  // Save the public shell offline: an offline reload decrypts the private release from the content cache.
  await tab.evaluate(() => (window as unknown as PrivatePubWindow).tendril.publication.saveOffline());
  await context.setOffline(true);
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await confidentialHeading('offline branch reload');
  await tab.locator('#notes li', { hasText: 'Zero-leak encrypted note #1' }).waitFor({ timeout: 60_000 });
  await tab.waitForFunction(() => Boolean(document.getElementById('submit') && !(document.getElementById('submit') as HTMLButtonElement).disabled), null, { timeout: 60_000 });
  await tab.locator('#note').fill('Usable offline after authenticated reload');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'Usable offline after authenticated reload' }).waitFor({ timeout: 60_000 });
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await tab.locator('#notes li', { hasText: 'Usable offline after authenticated reload' }).waitFor({ timeout: 60_000 });
  await context.setOffline(false);

  assert.deepEqual(pageErrors, [], `unexpected browser page errors: ${pageErrors.join('; ')}`);

  await context.close();
});
