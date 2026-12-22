import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { collectHostGarbage, launchBrowser, newProfile, throttlePage } from '../../bench/browser.mjs';

// The bench measures its own process as the host's memory (hostArrayBuffersAfterGcMiB): the
// browsers' request bodies must not be kept there. Playwright's server runs in its own process,
// and a profile whose requests no measurement reads does not record them.
const launchOptions = { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined };
const MiB = 1 << 20;

test('the bench keeps no browser request body in its own process; a recording profile still records its requests', { timeout: 120_000 }, async t => {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => { response.setHeader('content-type', 'text/html'); response.end('<!doctype html><p>ok</p>'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = /** @type {import('@playwright/test').Browser & { serverPid: number }} launchBrowser adds the server's pid */ (await launchBrowser({ launchOptions }));
  t.after(() => browser.close());
  // Playwright's server side is another process
  assert.ok(Number.isSafeInteger(browser.serverPid));
  assert.notEqual(browser.serverPid, process.pid);
  const upload = page => page.evaluate(async () => {
    const body = new Uint8Array(8 << 20).fill(1);
    for (let i = 0; i < 4; i++) await fetch(location.href, { method: 'POST', body });
  });

  // 32 MiB uploaded by an open page of a profile that does not record: none of it stays here
  const quiet = await newProfile(browser, { recordRequests: false });
  const page = await quiet.context.newPage();
  await page.goto(url);
  await collectHostGarbage();
  const before = process.memoryUsage().arrayBuffers;
  await upload(page);
  await collectHostGarbage();
  const kept = process.memoryUsage().arrayBuffers - before;
  assert.ok(kept < 4 * MiB, `the bench process kept ${(kept / MiB).toFixed(1)} MiB of request bodies`);
  assert.deepEqual(quiet.requests, []);
  await quiet.context.close();

  // A recording profile records each request (timing, status, sizes)
  const measured = await newProfile(browser);
  const measuredPage = await measured.context.newPage();
  // CPU throttling and profiles go through CDP, over the server connection
  await throttlePage(measuredPage, { cpu: 2 });
  await measuredPage.goto(url);
  await upload(measuredPage);
  // A request is recorded once its response and sizes are read
  const recorded = () => measured.requests.filter(request => request.method === 'POST');
  for (const started = Date.now(); recorded().length < 4 && Date.now() - started < 10_000;) await measuredPage.waitForTimeout(50);
  const posts = recorded();
  assert.equal(posts.length, 4);
  assert.ok(posts.every(request => request.status === 200 && request.failure === null));
  await measured.context.close();

  // Closing the browser stops its server process
  const pid = browser.serverPid;
  await browser.close();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a browser server that cannot launch says why: its own error is in the message', { timeout: 60_000 }, async () => {
  await assert.rejects(launchBrowser({ launchOptions: { executablePath: '/nonexistent/chrome-for-bench-test' } }),
    (/** @type {Error & { code?: string }} */ error) => /The browser server exited \(1\) before it listened/u.test(error.message) && /nonexistent\/chrome-for-bench-test/u.test(error.message));
});
