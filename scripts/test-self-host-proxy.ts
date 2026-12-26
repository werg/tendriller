#!/usr/bin/env node
// The self-hosted service as people reach it: a browser and an agent's socket through Caddy, with the
// Caddyfile `tendril host init` writes. Run `npm run build` first.
//
//   node scripts/test-self-host-proxy.ts --caddy /path/to/caddy
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type Browser } from '@playwright/test';
import { Agent, WebSocket, buildConnector, type WebSocketInit } from 'undici';
import { createAgentHub } from '../contract/hub.ts';
import type { HubTransportConstructor } from '../contract/client-types.d.mts';
import { initHost } from '../tools/cli/lib/host.ts';
import { chooseSeparateAccess } from './first-app-fixture.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';
import { freePort } from './lib/free-port.ts';
import { caller, createPage, launchHost, step, until } from './lib/self-host-process.ts';
import { makeSelfHostRelease } from './lib/self-host-release.ts';

const { values } = parseArgs({ options: { caddy: { type: 'string', default: 'caddy' } } });
const work = ownedTempDir('tendriller-self-host-proxy-');
const directory = join(work, 'host');
const [port, httpPort, httpsPort] = [await freePort(), await freePort(), await freePort()];
const direct = caller(port);
const release = await step('a release', async () => makeSelfHostRelease({ directory: work, commit: '1'.repeat(40) }));
await step('init', () => initHost(directory, {
  origin: 'https://app.example.org',
  pages: 'pages.example.org',
  port,
  release: release.commit,
  artifacts: release.artifacts,
  email: 'owner@example.org',
  password: 'correct horse battery',
}));

const env = { ...process.env, XDG_DATA_HOME: join(work, 'caddy-data'), XDG_CONFIG_HOME: join(work, 'caddy-config') };
mkdirSync(env.XDG_DATA_HOME);
const written = join(directory, 'Caddyfile');
const tested = join(work, 'Caddyfile');
await step('Caddy accepts the file as written', async () => {
  execFileSync(values.caddy, ['validate', '--adapter', 'caddyfile', '--config', written], { env, stdio: 'pipe' });
});
// The same file on free ports, with certificates from Caddy's own authority instead of a public one
writeFileSync(tested, readFileSync(written, 'utf8').replace('{\n', `{\n\tadmin off\n\tlocal_certs\n\tskip_install_trust\n\thttp_port ${httpPort}\n\thttps_port ${httpsPort}\n`));

const host = launchHost(directory);
await step('first start', () => host.ready(release.commit));
let caddyLog = '';
let browser: Browser | undefined;
const caddy = spawn(values.caddy, ['run', '--adapter', 'caddyfile', '--config', tested], { env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const stream of [caddy.stdout, caddy.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { caddyLog += text; });
process.on('exit', () => caddy.kill('SIGKILL'));

try {
  const root = join(env.XDG_DATA_HOME, 'caddy/pki/authorities/local/root.crt');
  await until('Caddy', async () => existsSync(root));
  const ca = readFileSync(root, 'utf8');
  const lookup: LookupFunction = (_host, options, done) => {
    if (options?.all) done(null, [{ address: '127.0.0.1', family: 4 }]);
    else done(null, '127.0.0.1', 4);
  };
  const get = (
    hostname: string,
    path: string,
    { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<{ status: number | undefined; headers: IncomingHttpHeaders; bytes: Buffer }> => new Promise((done, reject) => {
    const asked = request({ host: hostname, port: httpsPort, path, method, ca, lookup, agent: false, headers: { host: hostname, ...headers } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => done({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    asked.on('error', reject).end(body);
  });
  await step('the service answers over TLS, compressed', async () => {
    await until('an answer', () => get('app.example.org', '/api/readiness').then(answer => answer.status === 200, () => false));
    const guide = await get('app.example.org', '/llms.txt', { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(guide.status, 200);
    assert.equal(guide.headers['content-encoding'], 'gzip');
  });
  const made = await createPage(direct);
  const pageHost = new URL(made.page.page_url as string).hostname;

  await step('a certificate for an existing page, and none for any other name', async () => {
    assert.ok((await get(pageHost, '/')).status! < 500);
    await assert.rejects(get('aaaaaaaaaaaa.pages.example.org', '/'));
    await assert.rejects(get('attacker.example', '/'));
    assert.equal((await get('app.example.org', '/_tendril/self-host/certificate?domain=app.example.org')).status, 404, 'visitors cannot ask');
  });
  // Addresses as people use them, on port 443; only the connection goes to the test's port
  const connect = buildConnector({ ca, lookup, allowH2: false });
  const dispatcher = new Agent({ connect: (options, done) => connect({ ...options, port: String(httpsPort) }, done) });
  await step('an agent\'s live connection, and the host closing it', async () => {
    class Socket extends WebSocket {
      constructor(url: string | URL, options?: WebSocketInit | string | string[]) {
        super(url, { ...(Array.isArray(options) || typeof options === 'string' ? { protocols: options } : options), dispatcher });
      }
    }
    const connected = () => {
      const seen: string[] = [];
      const hub = createAgentHub({
        service: 'https://app.example.org',
        token: made.token,
        WebSocket: Socket as unknown as HubTransportConstructor,
        keepAlive: true,
      });
      hub.onStatus(({ state }) => { seen.push(state); });
      hub.connect();
      return { hub, reaches: (state: string, ms = 15_000) => until(`the hub to be ${state}`, async () => seen.includes(state), ms) };
    };
    const first = connected();
    await first.reaches('connected');
    // The host closes the older connection; its owner has to notice (server/src/self-host.ts, relaySocket)
    const second = connected();
    await second.reaches('connected');
    // Within the ten seconds after which the client would give up by itself
    await first.reaches('replaced', 5_000);
    first.hub.close();
    second.hub.close();
  });
  await step('the owner signs in and opens the page in a browser', async () => {
    browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.example.org:443 127.0.0.1:${httpsPort}`], executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on('pageerror', error => problems.push(error.message));
    await page.goto(made.page.open_url as string);
    await page.locator('form[action="/auth/password"] input[name="password"]').fill('correct horse battery');
    await page.locator('form[action="/auth/password"] button[type="submit"]').click();
    await page.waitForURL(address => !address.pathname.startsWith('/auth/'));
    await page.waitForLoadState();
    await chooseSeparateAccess(page);
    await page.waitForURL(address => address.hostname === pageHost);
    assert.ok((await page.locator('body').innerText()).trim().length > 0, 'the page shows something');
    const me = await context.request.get('https://app.example.org/auth/me').then(answer => answer.json() as Promise<{ email?: string }>).catch(() => null);
    if (me) assert.equal(me.email, 'owner@example.org');
    assert.deepEqual(problems, []);
  });
  await dispatcher.close();
  // Last: it uses up this address's sign-ins for a minute
  await step('an address a visitor claims does not count', async () => {
    const statuses: Array<number | undefined> = [];
    // The sign-in limit is 20 a minute for each address; of 41 tries, 21 fall in one minute even if another begins
    for (let turn = 1; turn <= 41 && !statuses.includes(429); turn++) {
      statuses.push((await get('app.example.org', '/auth/password', {
        method: 'POST',
        body: 'password=wrong',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://app.example.org',
          'cf-connecting-ip': `203.0.113.${turn}`,
          'x-forwarded-for': `203.0.113.${turn}`,
        },
      })).status);
    }
    assert.ok(statuses.includes(429), `all counted as one visitor: ${statuses}`);
  });
  assert.equal(await host.stop(), 0);
  console.log('A self-hosted service works behind Caddy.');
} catch (error) {
  if (browser) console.error(await Promise.all(browser.contexts().flatMap(context => context.pages()).map(async page => `${page.url()}\n${(await page.locator('body').innerText().catch(() => '')).slice(0, 800)}`)));
  console.error(host.log().split('\n').slice(-20).join('\n'), caddyLog.split('\n').slice(-12).join('\n'));
  throw error;
} finally {
  await browser?.close();
  caddy.kill('SIGTERM');
}
