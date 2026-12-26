import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { LOCAL_WORKER_HOST_RULES } from '../../scripts/e2e-network.mjs';
import { createAgentWorkspace } from './agent-workspace';
import { claim, OWNER, SERVICE, signInFixture } from './local-helpers';

const execute = promisify(execFile);

test('a clean Project Hub starter approves one launch in the selected checkout and displays failures', async ({ browser }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-hub-launch-');
  const ids: string[] = [];
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.app, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('-c', 'user.name=Hub fixture', '-c', 'user.email=hub@example.test', 'commit', '--allow-empty', '-m', 'Initial checkout');
    const selected = join(ws.dir, 'selected checkout');
    git('worktree', 'add', '-b', 'review/selected', selected);
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `hub-${Date.now().toString(36)}`);
    const created = await ws.tendril('hub', 'init', '--handle', 'project-hub-test', '--name', 'Launch verification', '--no-auto-agent', '--timeout', '90');
    ids.push(created.id);
    const config = JSON.parse(await readFile(join(ws.app, '.tendriller', 'hub.json'), 'utf8'));
    expect(config.repos[0].path).toBe('.');
    const reopened = await ws.tendril('hub', 'init', '--repo', selected, '--no-auto-agent');
    expect(reopened).toMatchObject({ resumed: true, id: created.id });
    const pageUrl = await ws.patchPageUrl(created.id);
    // The local Worker fixture serves pages on a non-default HTTPS port.
    await ws.tendril('page', 'publish', created.slug, '--timeout', '90');
    await signInFixture(context);
    await claim(context, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === created.id && e.canAuthor === true, 'hub CLI can author', 90_000);

    const bin = join(ws.dir, 'fixture-bin');
    const launches = join(ws.dir, 'launches');
    await mkdir(bin);
    await writeFile(join(bin, 'codex'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.cwd()) + '\\n');
execFileSync(process.execPath, ${JSON.stringify(['--import', ws.preload, ws.cli, 'hub', 'join', '--no-auto-agent'])}, { stdio: 'inherit' });
`, { mode: 0o700 });
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\nprocess.exit(37);\n`, { mode: 0o700 });
    const run = async () => {
      const { stdout } = await execute(process.execPath, ['--import', ws.preload, ws.cli, 'hub', 'runner', '--once'], {
        cwd: ws.app, timeout: 90_000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
      });
      return JSON.parse(stdout);
    };
    const { machine } = await run();
    const page = await context.newPage();
    await page.goto(pageUrl);
    await expect(page.getByRole('heading', { name: 'Active coding agents' })).toBeVisible({ timeout: 25_000 });
    await expect(page.getByRole('button', { name: 'Copy tendril hub join --handle my-task' })).toBeVisible();
    const launchRequests = page.locator('#launch-requests');
    const hostAction = async (id: string) => {
      const { view } = await ws.tendril('hub', 'show', '--no-auto-agent');
      return view.hostActions.find(action => action.id === id);
    };
    const request = async (target: string, handle: string, harness = 'codex') => {
      const proposal = await ws.tendril('hub', 'review', target, '--handle', handle, '--harness', harness, '--machine', machine, '--no-auto-agent');
      expect(proposal.awaitingHumanApproval).toBe(true);
      expect((await hostAction(proposal.actionId)).status).toBe('awaiting_approval');
      await page.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 25_000 });
      await expect.poll(async () => (await hostAction(proposal.actionId))?.status, { timeout: 15_000 }).toBe('queued');
      return proposal.actionId;
    };

    const approved = await request('review/selected', 'selected-review');
    await expect(launchRequests).toContainText('Queued');
    await Promise.all([run(), run()]);
    await expect(launchRequests).toContainText('Session connected', { timeout: 20_000 });
    const result = await hostAction(approved);
    expect(result.result.sessionId).toBeTruthy();
    expect(result.result.branch).toBe('review/selected');
    expect((await readFile(launches, 'utf8')).trim().split('\n').map(line => JSON.parse(line))).toEqual([await realpath(selected)]);

    const crashed = await request('review/selected', 'crashed-review', 'claude-code');
    await run();
    await expect.poll(async () => (await hostAction(crashed))?.result.code).toBe('exited_before_check_in');
    await expect(launchRequests).toContainText('Coding harness exited before checking in (exit 37).');

    const unavailable = await request('no-such-branch', 'missing-review');
    await run();
    await expect.poll(async () => (await hostAction(unavailable))?.result.code).toBe('worktree_unavailable');
    await expect(launchRequests).toContainText('Select a branch checked out on this runner');
    expect((await readFile(launches, 'utf8')).trim().split('\n')).toHaveLength(1);
  } finally {
    await context.close();
    await ws.cleanup(ids);
  }
});

test('the default preview bridge opens a local app in two isolated browser tabs', async ({ playwright }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-hub-preview-');
  const ids: string[] = [];
  const browser = await playwright.chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    // Wrangler's local certificate must also be accepted by the preview Service Worker.
    args: ['--ignore-certificate-errors', `--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}`],
  });
  const context = await browser.newContext();
  const bigChunk = 'TUNNEL_V2_STREAM_CHUNK_'.repeat(2200); // ~50 KiB multi-chunk v2 stream
  const localApp = createServer(async (req, res) => {
    if (req.url === '/api/echo' && req.method === 'POST') {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(Buffer.from(chunk));
      const parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echoed: parsed.hello, ok: true }));
      return;
    }
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(bigChunk);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.url === '/next'
      ? '<h1>Second local page</h1>'
      : `<h1>Local preview check</h1><a href="/next">Next page</a>
         <div id="post-out">pending</div><div id="bundle-out">pending</div><div id="ws-out">pending</div>
         <script>
           fetch('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'tunnel-e2e' }) })
             .then(r => r.json()).then(d => { document.getElementById('post-out').textContent = d.echoed; });
           fetch('/bundle.js').then(r => r.text()).then(t => { document.getElementById('bundle-out').textContent = String(t.length); });
           const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
           const ws = new WebSocket(proto + '//' + location.host + '/hmr');
           ws.onopen = () => ws.send('vite:hmr-ping');
           ws.onmessage = ev => { document.getElementById('ws-out').textContent = String(ev.data); };
         </script>`);
  });
  const wss = new WebSocketServer({ server: localApp, path: '/hmr' });
  wss.on('connection', ws => {
    ws.on('message', data => ws.send('hmr-pong:' + String(data)));
  });
  let tunnel: ReturnType<typeof spawn> | undefined;
  try {
    localApp.listen(0, '127.0.0.1');
    await once(localApp, 'listening');
    const address = localApp.address();
    if (!address || typeof address === 'string') throw Error('Fixture port unavailable');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.app, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('-c', 'user.name=Hub fixture', '-c', 'user.email=hub@example.test', 'commit', '--allow-empty', '-m', 'Initial checkout');
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `prev-${Date.now().toString(36)}`);
    const created = await ws.tendril('hub', 'init', '--handle', 'preview-verification', '--name', 'Preview verification', '--no-auto-agent', '--timeout', '90');
    ids.push(created.id);
    const pageUrl = await ws.patchPageUrl(created.id);
    await ws.tendril('page', 'publish', created.slug, '--timeout', '90');
    await signInFixture(context);
    await claim(context, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === created.id && e.canAuthor === true, 'hub CLI can author', 90_000);

    let stdout = '';
    let stderr = '';
    tunnel = spawn(process.execPath, ['--import', ws.preload, ws.cli, 'tunnel', 'start', created.slug, '--port', String(address.port), '--no-auto-agent'], {
      cwd: ws.app, stdio: ['ignore', 'pipe', 'pipe'],
    });
    tunnel.stdout?.on('data', chunk => { stdout += String(chunk); });
    tunnel.stderr?.on('data', chunk => { stderr += String(chunk); });
    await expect.poll(() => stdout.includes('"tunnel":"started"') ? 'started' : stderr, { timeout: 20_000 }).toBe('started');
    const previewSelector = 'iframe[title="Live E2EE tunneled preview"]';
    const app = (page: Page) => page.frameLocator(previewSelector).frameLocator('iframe[title="Tunneled local application"]');
    const first = await context.newPage();
    await first.goto(pageUrl + '#/tools/live-preview', { waitUntil: 'domcontentloaded' });
    try {
      await expect(app(first).getByRole('heading', { name: 'Local preview check' })).toBeVisible({ timeout: 45_000 });
    } catch (error) {
      const body = await app(first).locator('body').textContent({ timeout: 2000 }).catch(() => null);
      const bridge = await first.frameLocator(previewSelector).locator('#status').textContent({ timeout: 2000 }).catch(() => null);
      throw new Error(`The preview did not open. Bridge: ${bridge || 'unavailable'}. App: ${body || 'unavailable'}.`, { cause: error });
    }

    const second = await context.newPage();
    await second.goto(pageUrl + '#/tools/live-preview', { waitUntil: 'domcontentloaded' });
    await expect(app(second).getByRole('heading', { name: 'Local preview check' })).toBeVisible({ timeout: 45_000 });
    const origin = async (page: Page) => new URL((await page.locator(previewSelector).getAttribute('src'))!).origin;
    expect(await origin(first)).not.toBe(await origin(second));
    await app(first).getByRole('link', { name: 'Next page' }).click();
    await expect(app(first).getByRole('heading', { name: 'Second local page' })).toBeVisible();
    await expect(app(second).getByRole('heading', { name: 'Local preview check' })).toBeVisible();
    // Verify POST JSON, 50 KiB multi-chunk v2 stream, and tunneled WebSocket/HMR in real Chromium!
    await expect(app(second).locator('#post-out')).toHaveText('tunnel-e2e', { timeout: 25_000 });
    await expect(app(second).locator('#bundle-out')).toHaveText(String(bigChunk.length), { timeout: 25_000 });
    await expect(app(second).locator('#ws-out')).toHaveText('hmr-pong:vite:hmr-ping', { timeout: 25_000 });

    // Publish a live Markdown plan on this real Project Hub and verify desktop + phone (390px) rendering.
    const planFile = join(ws.dir, 'e2e-plan.md');
    await writeFile(planFile, '# Tunnel Verification Plan\n\n- Streaming v2 chunks verified\n- Tunneled WebSocket HMR verified\n');
    await ws.tendril('hub', 'plan', 'publish', planFile, '--slug', 'tunnel-plan', '--title', 'Tunnel Verification Plan');
    await first.goto(pageUrl + '#/plans/tunnel-plan', { waitUntil: 'domcontentloaded' });
    await expect(first.locator('body')).toContainText('Tunnel Verification Plan', { timeout: 30_000 });
    await first.setViewportSize({ width: 390, height: 844 });
    const hubOverflow = await first.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(hubOverflow).toBeLessThanOrEqual(4);
  } finally {
    if (tunnel && tunnel.exitCode === null && tunnel.signalCode === null) {
      const exited = once(tunnel, 'exit');
      tunnel.kill('SIGTERM');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    for (const c of wss.clients) c.terminate();
    wss.close();
    localApp.close();
    await browser.close();
    await ws.cleanup(ids);
  }
});
