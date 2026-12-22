// A desktop guest's HTTP request in a real browser: the owner's tab asks per origin with the
// desktop's own prompt markup, fetches a CORS origin directly, answers an origin that refuses
// CORS with an error receipt (no host relays it), and completes a denial with an error receipt.
// The session is an in-page stand-in: the real gateway (`@chronolog/wasm-os/http`) and the
// kit helper run unchanged against it; Chronolog's reducer checks are covered in Chronolog.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chromium } from '@playwright/test';
import { localhostCertificate, spkiPin } from '../../harness/h2-front.mjs';

const root = new URL('../../../', import.meta.url);
const wasmOs = new URL('node_modules/@chronolog/wasm-os/src/', root);
const peerSession = new URL('node_modules/@chronolog/peer-session/', root);

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closing = server => () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };

test('the owner allows, remembers and denies origins; a non-CORS origin answers with an error, never through the host', { timeout: 90_000 }, async t => {
  const { key, cert } = await localhostCertificate();
  const upstream = [];
  const remote = createHttpsServer({ key, cert }, (request, response) => {
    const host = request.headers.host.split(':')[0];
    upstream.push({ host, path: request.url, method: request.method, origin: request.headers.origin ?? null, cookie: request.headers.cookie ?? null });
    if (host === 'cors.localhost') response.setHeader('Access-Control-Allow-Origin', request.headers.origin ?? '*');
    response.setHeader('Content-Type', 'text/plain');
    response.end(host === 'cors.localhost' ? 'hello from cors' : 'hello from ' + request.url);
  });
  const remotePort = await listen(remote);
  t.after(closing(remote));

  const hostRequests = [];
  const missing = [];
  const markup = /<div id="http-prompt"[\s\S]*?\n {6}<\/div>\n/u.exec(await readFile(new URL('docs/tutorial/templates/desktop/index.html', root), 'utf8'))?.[0];
  assert.ok(markup, 'the desktop ships the internet access prompt');
  const page = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname;
    try {
      if (path.startsWith('/_tendril/')) {
        // The page host carries no program's internet traffic: any request here is a failure.
        hostRequests.push(`${request.method} ${path}`);
        response.writeHead(404); response.end();
        return;
      }
      if (path === '/') {
        response.setHeader('Content-Type', 'text/html');
        response.end(`<!doctype html><meta charset="utf-8"><title>http egress</title>
<script type="importmap">{"imports":{"@chronolog/peer-session/browser":"/peer-session/browser.mjs","@chronolog/wasm-os/http":"/wasm-os/http.mjs"}}</script>
<body>${markup}<script type="module" src="/harness.mjs"></script></body>`);
        return;
      }
      let file = null;
      if (path === '/harness.mjs') file = new URL('scripts/test/browser/fixtures/http-egress-harness.mjs', root);
      else if (path === '/http-egress.mjs') file = new URL('docs/tutorial/shared/helpers/http-egress.mjs', root);
      // Any module of the wasm-os source the gateway imports (http.mjs reaches base64.mjs, which a
      // letters-only pattern refused, leaving the page waiting with no error)
      else if (/^\/wasm-os\/[A-Za-z0-9/_.-]+\.mjs$/u.test(path) && !path.includes('..')) file = new URL(path.slice('/wasm-os/'.length), wasmOs);
      else if (/^\/peer-session\/[A-Za-z0-9/_.-]+\.mjs$/u.test(path) && !path.includes('..')) file = new URL(path.slice('/peer-session/'.length), peerSession);
      if (!file) { missing.push(path); response.writeHead(404); response.end(); return; }
      response.setHeader('Content-Type', 'text/javascript');
      response.end(await readFile(file));
    } catch (error) {
      response.writeHead(500); response.end(String(/** @type {Error | undefined} */ (error)?.message ?? error));
    }
  });
  const pagePort = await listen(page);
  t.after(closing(page));

  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ['--host-resolver-rules=MAP cors.localhost 127.0.0.1, MAP plain.localhost 127.0.0.1', `--ignore-certificate-errors-spki-list=${spkiPin(cert)}`] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: 'session', value: 'member', domain: '127.0.0.1', path: '/' }]);
  const tab = await context.newPage();
  const errors = [];
  tab.on('pageerror', error => errors.push(error.message));
  tab.setDefaultTimeout(15_000);
  await tab.goto(`http://127.0.0.1:${pagePort}/`);
  // A module the page cannot load leaves it short of ready: say which, rather than time out silently
  await tab.waitForFunction(() => window.egress?.ready).catch(error => {
    throw new Error(`the egress page never got ready (${error.message}); not served: ${JSON.stringify(missing)}; page errors: ${JSON.stringify(errors)}`);
  });
  assert.deepEqual(missing, [], 'the page loads every module it imports');

  const cors = `https://cors.localhost:${remotePort}`, plain = `https://plain.localhost:${remotePort}`;
  const prompt = tab.locator('#http-prompt');
  const request = (pid, owner, url, program = 'weather') => tab.evaluate(args => window.egress.wait(args), { pid, owner, url, program });
  const receipt = pid => tab.waitForFunction(id => window.egress.delivered[id], pid).then(handle => handle.jsonValue());

  // Bob's waiting process is not this tab's to release: it is never asked about or fetched.
  await request('bob-1', 'bob', `${cors}/bob`, 'bobs-tool');

  await request('p1', 'alice', `${cors}/data`);
  await prompt.waitFor({ state: 'visible' });
  assert.equal(await prompt.getAttribute('role'), 'alertdialog');
  assert.equal(await prompt.locator('[data-http-program]').textContent(), 'weather');
  assert.equal(await prompt.locator('[data-http-origin]').textContent(), cors);
  await prompt.getByRole('button', { name: 'Allow once' }).click();
  const first = await receipt('p1');
  assert.deepEqual({ status: first.status, via: first.via, approval: first.approval, origin: first.origin, body: atob(first.base64) },
    { status: 200, via: 'direct', approval: 'once', origin: cors, body: 'hello from cors' });
  assert.equal(first.signer, 'alice-device');
  await prompt.waitFor({ state: 'hidden' });

  // The plain origin sends no CORS headers: the browser refuses, and no host relays it. The wait
  // completes with an error instead of leaving the program hanging.
  await request('p2', 'alice', `${plain}/feed`);
  await prompt.waitFor({ state: 'visible' });
  assert.equal(await prompt.locator('[data-http-origin]').textContent(), plain);
  await prompt.getByRole('button', { name: 'Always for this origin' }).click();
  const second = await receipt('p2');
  assert.deepEqual({ status: second.status, via: second.via, approval: second.approval, error: second.error },
    { status: undefined, via: 'direct', approval: 'origin', error: 'network' });

  // A remembered origin is not asked again.
  await request('p3', 'alice', `${plain}/again`);
  const third = await receipt('p3');
  assert.deepEqual({ approval: third.approval, via: third.via, error: third.error }, { approval: 'origin', via: 'direct', error: 'network' });
  assert.equal(await prompt.isVisible(), false);
  assert.deepEqual(await tab.evaluate(() => window.egress.origins.list().map(row => row.origin)), [plain]);

  // Deny completes the wait with an error instead of leaving the program hanging.
  await request('p4', 'alice', `${cors}/secret`);
  await prompt.waitFor({ state: 'visible' });
  await prompt.getByRole('button', { name: 'Deny' }).click();
  const fourth = await receipt('p4');
  assert.deepEqual({ approval: fourth.approval, error: fourth.error, origin: fourth.origin, status: fourth.status }, { approval: 'denied', error: 'denied', origin: cors, status: undefined });

  // Revoking the origin asks again.
  await tab.evaluate(origin => window.egress.origins.revoke(origin), plain);
  await request('p5', 'alice', `${plain}/revoked`);
  await prompt.waitFor({ state: 'visible' });
  await tab.keyboard.press('Escape');
  assert.equal((await receipt('p5')).error, 'denied');

  await tab.evaluate(() => window.egress.gateway.idle());
  assert.deepEqual(await tab.evaluate(() => Object.keys(window.egress.delivered).sort()), ['p1', 'p2', 'p3', 'p4', 'p5']);
  assert.deepEqual(await tab.evaluate(() => window.egress.asked), ['p1', 'p2', 'p4', 'p5']);
  assert.equal(upstream.some(row => row.path === '/bob' || row.path === '/secret'), false, "denied and other members' requests are never sent");
  assert.equal(upstream.some(row => row.cookie), false, 'the browser sends no cookies upstream');
  assert.equal(upstream.filter(row => row.host === 'cors.localhost' && row.path === '/data').every(row => row.origin === `http://127.0.0.1:${pagePort}`), true);
  assert.deepEqual(hostRequests, [], 'no request goes through the page host');
  assert.deepEqual(errors, []);
});
