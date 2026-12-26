// Real-Chromium Playwright E2E for the isolated `preview-<id>` E2EE live tunnel bridge:
// - Strict SPKI certificate pinning (no `--ignore-certificate-errors`) trusting both page and preview Service Workers
// - Isolated `https://preview-<24hex>.localhost:<port>` origin with active SW controller and zero cookies
// - E2EE HTTP GET, POST JSON echo, multi-chunk asset streaming, bidirectional + server-pushed `/hmr` WebSocket
// - Intra-preview navigation updating `.tp-url`
// - Runtime/console error capture (`console.error` + `unhandledrejection`) -> `Errors (N)` drawer ->
//   `Send to @dev-pilot` -> Split Chat Drawer -> real `tendril hub inbox --handle dev-pilot` delivery!
import { test as base, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { createAgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_HOST_RULES, LOCAL_WORKER_PORT } from '../../scripts/e2e-network.mjs';
import { localCertificatePin } from '../../scripts/first-app-fixture.mjs';
import { claim, OWNER, SERVICE, signInFixture } from './local-helpers';

const test = base.extend({
  launchOptions: [async ({ launchOptions }, use) => {
    const certificatePin = await localCertificatePin(LOCAL_WORKER_PORT);
    await use({
      ...launchOptions,
      args: [
        ...(launchOptions.args ?? []).filter(a => !a.startsWith('--host-resolver-rules=')),
        `--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}, MAP *.localhost 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${certificatePin}`,
      ],
    });
  }, { scope: 'worker' }],
});

test('isolated preview-<id> tunnel bridge: active SW, zero cookies, HMR push, console error capture, and Send to @agent inbox delivery', async ({ context }) => {
  test.setTimeout(240_000);
  const ws = await createAgentWorkspace('e2e-tunnel-bridge-');
  const ids: string[] = [];

  const bigChunk = 'TUNNEL_BRIDGE_CHUNK_'.repeat(3000); // ~60 KiB multi-chunk stream
  const sockets = new Set<import('ws').WebSocket>();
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
    if (req.url === '/checkout') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
        <h1>Checkout</h1>
        <button id="btn-console-err" type="button">Trigger console error</button>
        <button id="btn-reject-err" type="button">Trigger rejected promise</button>
        <script>
          document.getElementById('btn-console-err').addEventListener('click', () => {
            console.error('Checkout total mismatch: expected 42');
          });
          document.getElementById('btn-reject-err').addEventListener('click', () => {
            Promise.reject(new Error('Preview API timeout 504'));
          });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Local Dev App</title></head><body>
      <h1>Local preview check</h1>
      <a id="go-checkout" href="/checkout">Go to checkout</a>
      <div id="post-out">pending</div>
      <div id="bundle-out">pending</div>
      <div id="ws-out">pending</div>
      <div id="hmr-push">waiting</div>
      <script>
        fetch('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hello: 'bridge-e2e' }) })
          .then(r => r.json()).then(d => { document.getElementById('post-out').textContent = d.echoed; });
        fetch('/bundle.js').then(r => r.text()).then(t => { document.getElementById('bundle-out').textContent = String(t.length); });
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(proto + '//' + location.host + '/hmr');
        ws.onopen = () => ws.send('vite:hmr-ping');
        ws.onmessage = ev => {
          const msg = String(ev.data);
          if (msg.startsWith('hmr-update:')) document.getElementById('hmr-push').textContent = msg;
          else document.getElementById('ws-out').textContent = msg;
        };
      </script>
    </body></html>`);
  });
  const wss = new WebSocketServer({ server: localApp, path: '/hmr' });
  wss.on('connection', sock => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('message', data => sock.send('hmr-pong:' + String(data)));
  });

  let tunnel: ReturnType<typeof spawn> | undefined;
  try {
    localApp.listen(0, '127.0.0.1');
    await once(localApp, 'listening');
    const address = localApp.address();
    if (!address || typeof address === 'string') throw Error('Fixture port unavailable');

    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws.app, stdio: 'pipe' });
    git('init', '-b', 'main');
    git('-c', 'user.name=Bridge fixture', '-c', 'user.email=bridge@example.test', 'commit', '--allow-empty', '-m', 'Initial commit');
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `tbr-${Date.now().toString(36)}`);
    const created = await ws.tendril('hub', 'init', '--handle', 'bridge-e2e', '--name', 'Bridge E2E Hub', '--no-auto-agent', '--timeout', '90');
    ids.push(created.id);
    const pageUrl = await ws.patchPageUrl(created.id);
    await ws.tendril('page', 'publish', created.slug, '--timeout', '90');

    await signInFixture(context);
    await claim(context, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === created.id && e.canAuthor === true, 'hub agent can author', 90_000);

    // Join a named agent session so `dev-pilot` is a live handle on the hub.
    await ws.tendril('hub', 'join', '--handle', 'dev-pilot', '--goal', 'Debug preview errors', '--no-auto-agent');

    let stdout = '';
    let stderr = '';
    tunnel = spawn(
      process.execPath,
      ['--import', ws.preload, ws.cli, 'tunnel', 'start', created.slug, '--port', String(address.port), '--handle', 'dev-pilot', '--title', 'Vite Dev App', '--no-auto-agent'],
      { cwd: ws.app, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    tunnel.stdout?.on('data', chunk => { stdout += String(chunk); });
    tunnel.stderr?.on('data', chunk => { stderr += String(chunk); });
    await expect.poll(() => {
      if (stdout.includes('"tunnel":"started"')) return 'started';
      if (tunnel?.exitCode !== null) return `exit=${tunnel.exitCode} ${stderr || stdout}`;
      return stderr;
    }, { timeout: 20_000 }).toBe('started');

    const page = await context.newPage();
    await page.goto(pageUrl + '#/tools/live-preview', { waitUntil: 'domcontentloaded' });

    const bridgeSelector = 'iframe[title="Live E2EE tunneled preview"]';
    await expect(page.locator(bridgeSelector)).toHaveAttribute('src', /^https:\/\/preview-[a-f0-9]{24}\.localhost:\d+\/_tendril\/tunnel-bridge\.html#/, { timeout: 60_000 });
    const appFrame = page.frameLocator(bridgeSelector).frameLocator('iframe[title="Tunneled local application"]');

    // 1. Verify HTTP GET, POST JSON echo, multi-chunk bundle fetch, and bidirectional HMR WebSocket.
    await expect(appFrame.getByRole('heading', { name: 'Local preview check' })).toBeVisible({ timeout: 60_000 });
    await expect(appFrame.locator('#post-out')).toHaveText('bridge-e2e', { timeout: 30_000 });
    await expect(appFrame.locator('#bundle-out')).toHaveText(String(bigChunk.length), { timeout: 30_000 });
    await expect(appFrame.locator('#ws-out')).toHaveText('hmr-pong:vite:hmr-ping', { timeout: 30_000 });

    // 2. Push an unsolicited HMR update from the loopback dev server over the open tunneled WebSocket.
    expect(sockets.size).toBeGreaterThan(0);
    for (const sock of sockets) {
      if (sock.readyState === 1) sock.send('hmr-update:module-v2');
    }
    await expect(appFrame.locator('#hmr-push')).toHaveText('hmr-update:module-v2', { timeout: 15_000 });

    // 3. Verify real Service Worker control, isolated preview origin, and zero cookie leakage.
    const isolation = await appFrame.locator('body').evaluate(() => ({
      origin: location.origin,
      cookies: document.cookie,
      swControlled: Boolean(navigator.serviceWorker?.controller),
    }));
    expect(isolation.origin).toMatch(/^https:\/\/preview-[a-f0-9]{24}\.localhost:\d+$/);
    expect(isolation.origin).not.toBe(new URL(pageUrl).origin);
    expect(isolation.cookies).toBe('');
    expect(isolation.swControlled).toBe(true);

    // 4. Navigate inside the tunneled app -> URL bar updates to `/checkout`.
    await appFrame.locator('#go-checkout').click();
    await expect(appFrame.getByRole('heading', { name: 'Checkout' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.tp-url')).toHaveValue('/checkout', { timeout: 15_000 });

    // 5. Trigger console.error + unhandledrejection inside the isolated preview ->
    //    verify Errors (2) drawer -> click "Send to @dev-pilot" -> Split Chat Drawer + CLI inbox receipt!
    await appFrame.locator('#btn-console-err').click();
    await appFrame.locator('#btn-reject-err').click();
    const errToggle = page.locator('.tp-bar button', { hasText: 'Errors (2)' });
    await expect(errToggle).toBeVisible({ timeout: 15_000 });
    await errToggle.click();
    await expect(page.locator('.tp-errors')).toBeVisible();
    await expect(page.locator('.tp-errors')).toContainText('Checkout total mismatch: expected 42');
    await expect(page.locator('.tp-errors')).toContainText('Preview API timeout 504');

    const sendBtn = page.locator('.tp-errors button', { hasText: 'Send to @dev-pilot' });
    await expect(sendBtn).toBeVisible();
    await sendBtn.click();

    const chatDrawer = page.locator('.tool-workspace[data-split="true"] .tool-chat-drawer');
    await expect(chatDrawer).toBeVisible({ timeout: 15_000 });
    await expect(chatDrawer).toContainText('@dev-pilot', { timeout: 15_000 });
    await expect(chatDrawer).toContainText('Checkout total mismatch: expected 42', { timeout: 15_000 });

    // Verify the error report arrives in `dev-pilot`'s real CLI inbox over encrypted Chronolog state!
    await expect.poll(async () => {
      const inbox = await ws.tendril('hub', 'inbox', '--handle', 'dev-pilot', '--no-auto-agent');
      return JSON.stringify(inbox);
    }, { timeout: 30_000, intervals: [500, 1000] }).toContain('Checkout total mismatch: expected 42');
  } finally {
    if (tunnel && tunnel.exitCode === null) {
      tunnel.kill('SIGTERM');
      const exited = await Promise.race([
        once(tunnel, 'exit').then(() => true).catch(() => true),
        new Promise<boolean>(r => setTimeout(() => r(false), 5_000)),
      ]);
      if (!exited && tunnel.exitCode === null) {
        tunnel.kill('SIGKILL');
        await once(tunnel, 'exit').catch(() => {});
      }
    }
    for (const sock of wss.clients) sock.terminate();
    wss.close();
    localApp.closeAllConnections?.();
    localApp.close();
    await ws.cleanup(ids);
  }
});
